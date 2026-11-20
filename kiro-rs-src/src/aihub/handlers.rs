//! 对外端点：三种协议原样转发给 AIHub，只换模型名、换 Key，并从响应里取 usage 记账
//!
//! - `POST /v1/messages`（Anthropic）、`POST /v1/messages/count_tokens`（本地估算）
//! - `POST /v1/chat/completions`（OpenAI）
//! - `POST /v1/responses`（OpenAI Responses）
//! - `GET /v1/models`

use std::sync::Arc;

use axum::{
    Json,
    body::Body,
    extract::State,
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use bytes::{Bytes, BytesMut};
use futures::{StreamExt, stream::BoxStream};
use serde_json::{Value, json};

use super::catalog::Usage;
use super::provider::{AihubProvider, Failure, classify, is_business_error};
use super::store::AihubKey;
use crate::anthropic::types::{CountTokensRequest, CountTokensResponse, ErrorResponse};
use crate::token;

const MODEL_OWNER: &str = "aihub";
const MODEL_CREATED_AT: i64 = 1_770_652_800;
/// 同一请求最多换几次 Key
const MAX_KEY_ATTEMPTS: usize = 5;
/// 流式响应先看第一个事件判断是不是业务错误；超过这个长度还没读完第一个事件就直接放行
const PEEK_LIMIT_BYTES: usize = 64 * 1024;
const DEFAULT_ANTHROPIC_VERSION: &str = "2023-06-01";
/// 原样转给上游的 Anthropic 请求头
const ANTHROPIC_FORWARD_HEADERS: [&str; 2] = ["anthropic-version", "anthropic-beta"];
const SSE_CONTENT_TYPE: &str = "text/event-stream";
const JSON_CONTENT_TYPE: &str = "application/json";

#[derive(Clone)]
pub struct AihubState {
    pub api_key: String,
    pub provider: Arc<AihubProvider>,
}

/// 客户端用的协议：决定上游路径、鉴权头、usage 字段和错误格式
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Protocol {
    Anthropic,
    Chat,
    Responses,
}

impl Protocol {
    fn path(self) -> &'static str {
        match self {
            Protocol::Anthropic => "/v1/messages",
            Protocol::Chat => "/v1/chat/completions",
            Protocol::Responses => "/v1/responses",
        }
    }

    /// 从一个 JSON 响应体或 SSE 事件里取 usage
    pub fn usage(self, v: &Value) -> Option<Usage> {
        let int = |v: &Value| v.as_i64().unwrap_or(0);
        match self {
            Protocol::Anthropic => {
                let u = [&v["usage"], &v["message"]["usage"]].into_iter().find(|u| u.is_object())?;
                Some(Usage {
                    input: int(&u["input_tokens"]),
                    output: int(&u["output_tokens"]),
                    cache_read: int(&u["cache_read_input_tokens"]),
                    cache_write: int(&u["cache_creation_input_tokens"]),
                })
            }
            Protocol::Chat => {
                let u = v["usage"].as_object().map(|_| &v["usage"])?;
                let cached = int(&u["prompt_tokens_details"]["cached_tokens"]).max(int(&u["prompt_cache_hit_tokens"]));
                Some(Usage {
                    input: (int(&u["prompt_tokens"]) - cached).max(0),
                    output: int(&u["completion_tokens"]),
                    cache_read: cached,
                    cache_write: 0,
                })
            }
            Protocol::Responses => {
                let u = [&v["usage"], &v["response"]["usage"]].into_iter().find(|u| u.is_object())?;
                let cached = int(&u["input_tokens_details"]["cached_tokens"]);
                Some(Usage {
                    input: (int(&u["input_tokens"]) - cached).max(0),
                    output: int(&u["output_tokens"]),
                    cache_read: cached,
                    cache_write: 0,
                })
            }
        }
    }

    /// SSE 事件是否是错误
    fn is_error_event(self, v: &Value) -> bool {
        match self {
            Protocol::Anthropic => v["type"] == "error",
            Protocol::Chat => !v["error"].is_null() && v["error"] != Value::Bool(false),
            Protocol::Responses => v["type"] == "error" || v["type"] == "response.failed",
        }
    }

    pub fn error_response(self, failure: &Failure) -> Response {
        let status = StatusCode::from_u16(failure.status()).unwrap_or(StatusCode::BAD_GATEWAY);
        let message = format!("[AIHub] {}", failure.message());
        let mut response = match self {
            Protocol::Anthropic => {
                let kind = match failure.status() {
                    400 => "invalid_request_error",
                    404 => "not_found_error",
                    429 => "rate_limit_error",
                    503 => "overloaded_error",
                    _ => "api_error",
                };
                (status, Json(ErrorResponse::new(kind, message))).into_response()
            }
            Protocol::Chat | Protocol::Responses => {
                let kind = if failure.status() == 400 { "invalid_request_error" } else { "api_error" };
                (status, Json(json!({ "error": { "message": message, "type": kind, "code": failure.status() } }))).into_response()
            }
        };
        if let Some(secs) = failure.retry_after_secs()
            && let Ok(value) = header::HeaderValue::from_str(&secs.to_string())
        {
            response.headers_mut().insert(header::RETRY_AFTER, value);
        }
        response
    }
}

/// GET /v1/models
pub async fn get_models(State(state): State<AihubState>) -> Response {
    let data: Vec<Value> = state.provider.public_models().into_iter().map(|m| {
        let mut item = json!({
            "id": m.id, "display_name": m.id, "object": "model", "created": MODEL_CREATED_AT,
            "owned_by": MODEL_OWNER, "type": "chat", "upstream": m.upstream,
        });
        if let Some(window) = m.context_window {
            item["context_window"] = json!(window);
            item["context_length"] = json!(window);
        }
        item
    }).collect();
    Json(json!({ "object": "list", "data": data })).into_response()
}

/// POST /v1/messages/count_tokens：AIHub 没有这个接口，本地估算
pub async fn count_tokens(Json(payload): Json<CountTokensRequest>) -> impl IntoResponse {
    let total = token::count_all_tokens(payload.model, payload.system, payload.messages, payload.tools);
    Json(CountTokensResponse { input_tokens: (total as i32).max(1) })
}

pub async fn post_messages(State(state): State<AihubState>, headers: HeaderMap, body: Bytes) -> Response {
    forward(state, Protocol::Anthropic, headers, body).await
}

pub async fn post_chat_completions(State(state): State<AihubState>, headers: HeaderMap, body: Bytes) -> Response {
    forward(state, Protocol::Chat, headers, body).await
}

pub async fn post_responses(State(state): State<AihubState>, headers: HeaderMap, body: Bytes) -> Response {
    forward(state, Protocol::Responses, headers, body).await
}

/// 准备好的上游请求体
struct Prepared {
    body: Bytes,
    upstream_model: String,
    stream: bool,
}

fn prepare(provider: &AihubProvider, protocol: Protocol, raw: &Bytes) -> Result<Prepared, Failure> {
    let mut value: Value = serde_json::from_slice(raw)
        .map_err(|e| Failure::Client { status: 400, message: format!("请求体不是合法 JSON: {e}") })?;
    let requested = value["model"].as_str().filter(|m| !m.trim().is_empty())
        .ok_or_else(|| Failure::Client { status: 400, message: "请求体缺少 model".into() })?;
    let upstream_model = provider.resolve_model(requested);
    value["model"] = Value::String(upstream_model.clone());
    let stream = value["stream"].as_bool().unwrap_or(false);
    // 流式对话默认不带 usage，要显式打开才能记账
    if protocol == Protocol::Chat && stream {
        value["stream_options"]["include_usage"] = Value::Bool(true);
    }
    let body = serde_json::to_vec(&value).map(Bytes::from)
        .map_err(|e| Failure::Client { status: 400, message: e.to_string() })?;
    Ok(Prepared { body, upstream_model, stream })
}

fn build_request(
    provider: &AihubProvider,
    protocol: Protocol,
    base_url: &str,
    key: &AihubKey,
    client_headers: &HeaderMap,
    body: Bytes,
) -> reqwest::RequestBuilder {
    let mut request = provider.client().post(format!("{base_url}{}", protocol.path()))
        .header(header::CONTENT_TYPE, JSON_CONTENT_TYPE)
        .body(body);
    match protocol {
        Protocol::Anthropic => {
            request = request.header("x-api-key", &key.secret);
            for name in ANTHROPIC_FORWARD_HEADERS {
                if let Some(value) = client_headers.get(name) {
                    request = request.header(name, value);
                }
            }
            if !client_headers.contains_key(ANTHROPIC_FORWARD_HEADERS[0]) {
                request = request.header(ANTHROPIC_FORWARD_HEADERS[0], DEFAULT_ANTHROPIC_VERSION);
            }
        }
        Protocol::Chat | Protocol::Responses => request = request.bearer_auth(&key.secret),
    }
    request
}

fn retry_after(headers: &reqwest::header::HeaderMap) -> Option<u64> {
    headers.get(reqwest::header::RETRY_AFTER)?.to_str().ok()?.trim().parse().ok()
}

/// 先按序试上游（内网→外网），连不上才换下一个地址
async fn send(
    provider: &AihubProvider,
    protocol: Protocol,
    key: &AihubKey,
    headers: &HeaderMap,
    body: &Bytes,
) -> Result<reqwest::Response, Failure> {
    let mut errors = Vec::new();
    for index in provider.upstream_order() {
        let upstream = &provider.upstreams()[index];
        match build_request(provider, protocol, &upstream.base_url, key, headers, body.clone()).send().await {
            Ok(response) => {
                provider.mark_upstream_up(index);
                return Ok(response);
            }
            Err(e) if e.is_connect() || (e.is_timeout() && !e.is_body()) => {
                tracing::warn!("AIHub {}（{}）连不上，换下一个地址: {e}", upstream.label, upstream.base_url);
                provider.mark_upstream_down(index);
                errors.push(format!("{}: {e}", upstream.label));
            }
            Err(e) => return Err(Failure::Upstream(format!("请求 AIHub 失败: {e}"))),
        }
    }
    Err(Failure::Network(format!("连不上 AIHub（{}）", errors.join("；"))))
}

/// 一次尝试的结果：要么可以回给客户端，要么是失败
enum Attempt {
    Done(Response),
    Failed(Failure),
}

async fn attempt(
    provider: &Arc<AihubProvider>,
    protocol: Protocol,
    key: &Arc<AihubKey>,
    headers: &HeaderMap,
    prepared: &Prepared,
) -> Attempt {
    let response = match send(provider, protocol, key, headers, &prepared.body).await {
        Ok(r) => r,
        Err(f) => return Attempt::Failed(f),
    };
    let status = response.status().as_u16();
    let retry = retry_after(response.headers());
    let is_sse = response.headers().get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok()).is_some_and(|v| v.starts_with(SSE_CONTENT_TYPE));
    if (200..300).contains(&status) && is_sse {
        return stream_attempt(provider, protocol, key, prepared, response).await;
    }
    let raw = match response.bytes().await {
        Ok(b) => b,
        Err(e) => return Attempt::Failed(Failure::Upstream(format!("读取 AIHub 响应失败: {e}"))),
    };
    let value: Value = serde_json::from_slice(&raw).unwrap_or(Value::Null);
    if !(200..300).contains(&status) || is_business_error(&value) {
        return Attempt::Failed(classify(status, &value, &String::from_utf8_lossy(&raw), retry));
    }
    let usage = protocol.usage(&value).unwrap_or_default();
    provider.settle(key.id, &prepared.upstream_model, usage, true);
    let mut out = Response::new(Body::from(raw));
    *out.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::OK);
    out.headers_mut().insert(header::CONTENT_TYPE, header::HeaderValue::from_static(JSON_CONTENT_TYPE));
    Attempt::Done(out)
}

/// SSE 解析：按行切分，取出完整事件的 data JSON
#[derive(Default)]
struct SseTap {
    buffer: BytesMut,
    usage: Usage,
    errored: bool,
}

impl SseTap {
    /// 喂入一段字节，返回本段里完整事件的 data JSON
    fn feed(&mut self, chunk: &[u8]) -> Vec<Value> {
        self.buffer.extend_from_slice(chunk);
        let mut events = Vec::new();
        while let Some(pos) = self.buffer.iter().position(|&b| b == b'\n') {
            let line = self.buffer.split_to(pos + 1);
            let line = String::from_utf8_lossy(&line);
            let Some(data) = line.trim_end().strip_prefix("data:") else { continue };
            let data = data.trim();
            if data.is_empty() || data == "[DONE]" {
                continue;
            }
            if let Ok(value) = serde_json::from_str::<Value>(data) {
                events.push(value);
            }
        }
        events
    }

    fn observe(&mut self, protocol: Protocol, events: &[Value]) {
        for event in events {
            if let Some(u) = protocol.usage(event) {
                self.usage.merge_max(u);
            }
            if protocol.is_error_event(event) {
                self.errored = true;
            }
        }
    }
}

/// 流结束（正常、出错或客户端断开）时记一次账；断开也按已产生的 usage 记
struct Settle {
    provider: Arc<AihubProvider>,
    key_id: i64,
    model: String,
    tap: SseTap,
    done: bool,
}

impl Settle {
    fn finish(&mut self) {
        if !std::mem::replace(&mut self.done, true) {
            self.provider.settle(self.key_id, &self.model, self.tap.usage, !self.tap.errored);
        }
    }
}

impl Drop for Settle {
    fn drop(&mut self) {
        self.finish();
    }
}

async fn stream_attempt(
    provider: &Arc<AihubProvider>,
    protocol: Protocol,
    key: &Arc<AihubKey>,
    prepared: &Prepared,
    response: reqwest::Response,
) -> Attempt {
    let mut upstream: BoxStream<'static, reqwest::Result<Bytes>> = response.bytes_stream().boxed();
    let mut tap = SseTap::default();
    let mut prefix = BytesMut::new();
    let mut first_events = Vec::new();
    // 读到第一个事件为止：AIHub 对话接口的业务错误以 HTTP 200 + 首个 data 事件的形式返回
    while first_events.is_empty() && prefix.len() < PEEK_LIMIT_BYTES {
        match upstream.next().await {
            Some(Ok(chunk)) => {
                first_events.extend(tap.feed(&chunk));
                prefix.extend_from_slice(&chunk);
            }
            Some(Err(e)) => return Attempt::Failed(Failure::Upstream(format!("读取 AIHub 流失败: {e}"))),
            None => break,
        }
    }
    if let Some(first) = first_events.first()
        && protocol.is_error_event(first)
    {
        return Attempt::Failed(classify(200, first, &first.to_string(), None));
    }
    if first_events.is_empty() && prefix.is_empty() {
        return Attempt::Failed(Failure::Upstream("AIHub 返回了空的流".into()));
    }
    tap.observe(protocol, &first_events);
    let settle = Settle { provider: provider.clone(), key_id: key.id, model: prepared.upstream_model.clone(), tap, done: false };
    let head = futures::stream::once(async move { Ok::<Bytes, std::io::Error>(prefix.freeze()) });
    let rest = futures::stream::unfold((upstream, settle), move |(mut upstream, mut settle)| async move {
        if settle.done {
            return None;
        }
        match upstream.next().await {
            Some(Ok(chunk)) => {
                let events = settle.tap.feed(&chunk);
                settle.tap.observe(protocol, &events);
                Some((Ok(chunk), (upstream, settle)))
            }
            Some(Err(e)) => {
                tracing::warn!("AIHub 流中断: {e}");
                settle.tap.errored = true;
                settle.finish();
                Some((Err(std::io::Error::other(e)), (upstream, settle)))
            }
            None => {
                settle.finish();
                None
            }
        }
    });
    let mut out = Response::new(Body::from_stream(head.chain(rest)));
    let headers = out.headers_mut();
    headers.insert(header::CONTENT_TYPE, header::HeaderValue::from_static(SSE_CONTENT_TYPE));
    headers.insert(header::CACHE_CONTROL, header::HeaderValue::from_static("no-cache"));
    Attempt::Done(out)
}

async fn forward(state: AihubState, protocol: Protocol, headers: HeaderMap, raw: Bytes) -> Response {
    let provider = state.provider;
    let prepared = match prepare(&provider, protocol, &raw) {
        Ok(p) => p,
        Err(f) => return protocol.error_response(&f),
    };
    let keys = match provider.candidates() {
        Ok(k) => k,
        Err(f) => return protocol.error_response(&f),
    };
    let mut last = None;
    for key in keys.iter().take(MAX_KEY_ATTEMPTS) {
        match attempt(&provider, protocol, key, &headers, &prepared).await {
            Attempt::Done(response) => return response,
            Attempt::Failed(failure) => {
                provider.penalize(key.id, &failure);
                if !failure.try_next_key() {
                    return protocol.error_response(&failure);
                }
                tracing::info!("AIHub Key #{} 失败，换下一个 Key 重试（stream={}）", key.id, prepared.stream);
                last = Some(failure);
            }
        }
    }
    protocol.error_response(&last.unwrap_or(Failure::NoKeys { message: "没有可用的 AIHub Key".into(), retry_after_secs: None }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_usage_for_each_protocol() {
        let a = Protocol::Anthropic.usage(&json!({"type":"message_start","message":{"usage":{"input_tokens":10,"cache_read_input_tokens":5,"cache_creation_input_tokens":2,"output_tokens":1}}})).unwrap();
        assert_eq!(a, Usage { input: 10, output: 1, cache_read: 5, cache_write: 2 });
        let c = Protocol::Chat.usage(&json!({"usage":{"prompt_tokens":100,"completion_tokens":7,"prompt_tokens_details":{"cached_tokens":40}}})).unwrap();
        assert_eq!(c, Usage { input: 60, output: 7, cache_read: 40, cache_write: 0 });
        assert!(Protocol::Chat.usage(&json!({"usage":null,"choices":[]})).is_none());
        let r = Protocol::Responses.usage(&json!({"type":"response.completed","response":{"usage":{"input_tokens":30,"output_tokens":3,"input_tokens_details":{"cached_tokens":10}}}})).unwrap();
        assert_eq!(r, Usage { input: 20, output: 3, cache_read: 10, cache_write: 0 });
    }

    #[test]
    fn sse_tap_merges_anthropic_usage_and_spots_errors() {
        let mut tap = SseTap::default();
        let part1 = b"event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":12,\"output_tokens\":1}}}\n\nevent: content_block_delta\ndata: {\"type\":\"content_bl";
        let events = tap.feed(part1);
        tap.observe(Protocol::Anthropic, &events);
        let events = tap.feed(b"ock_delta\"}\n\nevent: message_delta\ndata: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":42}}\n\n");
        tap.observe(Protocol::Anthropic, &events);
        assert_eq!(tap.usage, Usage { input: 12, output: 42, cache_read: 0, cache_write: 0 });
        assert!(!tap.errored);

        let mut chat = SseTap::default();
        let events = chat.feed(b"data: {\"error\":true,\"code\":\"COST_ERROR\",\"message\":\"x\"}\n\ndata: [DONE]\n\n");
        assert_eq!(events.len(), 1);
        assert!(Protocol::Chat.is_error_event(&events[0]));
        assert!(!Protocol::Chat.is_error_event(&json!({"choices":[]})));
    }
}
