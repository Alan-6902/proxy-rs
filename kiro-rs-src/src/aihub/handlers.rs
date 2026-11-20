//! 对外端点：三种协议转发给 AIHub，映射模型名、轮换 Key 并记录请求状态。
//!
//! - `POST /v1/messages`（Anthropic）、`POST /v1/messages/count_tokens`（本地估算）
//! - `POST /v1/chat/completions`（OpenAI）
//! - `POST /v1/responses`（OpenAI Responses）
//! - `GET /v1/models`

use std::sync::Arc;
use std::time::{Duration, Instant};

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

use super::catalog::{ModelTest, ModelTestInfo, Protocol, Usage, reported_context_window, valid_custom_model_id};
use super::images;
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
// 兼容 Responses 要求的最小输出上限，同时限制测试费用和响应大小。
const MODEL_TEST_MAX_OUTPUT_TOKENS: u32 = 16;
const MODEL_TEST_PROMPT: &str = "Reply OK.";
const MODEL_TEST_TIMEOUT: Duration = Duration::from_secs(30);
const MODEL_TEST_RESPONSE_LIMIT: usize = 64 * 1024;

#[derive(Clone)]
pub struct AihubState {
    pub api_key: String,
    pub provider: Arc<AihubProvider>,
}

impl Protocol {
    fn path(self) -> &'static str {
        match self {
            Protocol::Anthropic => "/v1/messages",
            Protocol::Chat => "/v1/chat/completions",
            Protocol::Responses => "/v1/responses",
        }
    }

    /// 读取模型测试响应附带的用量。
    pub fn usage(self, v: &Value) -> Option<Usage> {
        let int = |v: &Value| v.as_i64().unwrap_or_default().max(0);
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
    stream: bool,
}

fn prepare(provider: &AihubProvider, protocol: Protocol, raw: &Bytes) -> Result<Prepared, Failure> {
    let mut value: Value = serde_json::from_slice(raw)
        .map_err(|e| Failure::Client { status: 400, message: format!("请求体不是合法 JSON: {e}") })?;
    let requested = value["model"].as_str().filter(|m| !m.trim().is_empty())
        .ok_or_else(|| Failure::Client { status: 400, message: "请求体缺少 model".into() })?;
    let upstream_model = provider.resolve_model(requested);
    if images::applies_to(&upstream_model) {
        let dropped = images::cap_images_per_turn(protocol, &mut value);
        if dropped > 0 {
            tracing::info!("AIHub 上游 {upstream_model} 单轮最多收 {} 张图片，已把较早的 {dropped} 张换成文字占位",
                images::MAX_IMAGES_PER_TURN);
        }
    }
    value["model"] = Value::String(upstream_model);
    let stream = value["stream"].as_bool().unwrap_or(false);
    let body = serde_json::to_vec(&value).map(Bytes::from)
        .map_err(|e| Failure::Client { status: 400, message: e.to_string() })?;
    Ok(Prepared { body, stream })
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

/// 用指定的上游模型 ID 直接发一次短请求。测试不替换模型名，也不轮流尝试不同的 Key。
pub async fn test_model(provider: &Arc<AihubProvider>, model: &str, protocol: Protocol) -> ModelTest {
    let start = Instant::now();
    let result = tokio::time::timeout(MODEL_TEST_TIMEOUT, request_model_test(provider, model, protocol)).await;
    let (info, error) = match result {
        Ok(Ok(info)) => (Some(info), None),
        Ok(Err(error)) => (None, Some(error)),
        Err(_) => (None, Some("等待 AIHub 测试响应超时，可稍后重试".into())),
    };
    ModelTest {
        protocol,
        tested_ms: crate::kiro::account_store::now_ms(),
        elapsed_ms: start.elapsed().as_millis() as u64,
        info,
        error,
    }
}

async fn request_model_test(
    provider: &Arc<AihubProvider>,
    model: &str,
    protocol: Protocol,
) -> Result<ModelTestInfo, String> {
    let key = provider.candidates().map_err(test_failure)?.into_iter().next()
        .ok_or_else(|| "没有可用的 AIHub Key".to_owned())?;
    let messages = json!([{ "role": "user", "content": MODEL_TEST_PROMPT }]);
    let request = match protocol {
        Protocol::Chat | Protocol::Anthropic => json!({
            "model": model, "messages": messages, "max_tokens": MODEL_TEST_MAX_OUTPUT_TOKENS, "stream": false,
        }),
        Protocol::Responses => json!({
            "model": model, "input": MODEL_TEST_PROMPT, "max_output_tokens": MODEL_TEST_MAX_OUTPUT_TOKENS, "stream": false,
        }),
    };
    let request = Bytes::from(request.to_string());
    let mut response = send(provider, protocol, &key, &HeaderMap::new(), &request).await.map_err(test_failure)?;
    let status = response.status();
    let mut raw = BytesMut::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "读取 AIHub 测试响应失败")? {
        if chunk.len() > MODEL_TEST_RESPONSE_LIMIT - raw.len() {
            return Err("AIHub 测试响应过大".into());
        }
        raw.extend_from_slice(&chunk);
    }
    let value: Value = serde_json::from_slice(&raw).unwrap_or(Value::Null);
    if !status.is_success() || is_business_error(&value) || protocol.is_error_event(&value) {
        return Err(test_failure(classify(status.as_u16(), &value, "", None)));
    }
    let content = match protocol {
        Protocol::Chat => &value["choices"],
        Protocol::Anthropic => &value["content"],
        Protocol::Responses => &value["output"],
    };
    if !content.is_array() || (protocol == Protocol::Responses
        && matches!(value["status"].as_str(), Some("failed" | "cancelled" | "queued" | "in_progress")))
    {
        return Err("AIHub 未返回预期的文本结果，请核对测试协议".into());
    }
    let usage = protocol.usage(&value);
    let key_id = key.id;
    // 测试返回前写入 Key 的成功计数，测试详情单独展示上游返回的用量。
    let provider = provider.clone();
    match tokio::task::spawn_blocking(move || provider.store().record(key_id, true, None)).await {
        Ok(Ok(())) => {}
        Ok(Err(e)) => tracing::error!("AIHub Key #{key_id} 的测试状态写入失败: {e}"),
        Err(e) => tracing::error!("AIHub Key #{key_id} 的测试状态写入任务失败: {e}"),
    }
    Ok(ModelTestInfo {
        returned_model: value["model"].as_str()
            .filter(|id| valid_custom_model_id(id) && !id.contains(&key.secret)).map(str::to_owned),
        context_window: reported_context_window(&value),
        usage,
    })
}

/// 上游响应有可能附带凭据或请求内容，测试只落盘分类后的提示。
fn test_failure(failure: Failure) -> String {
    match failure {
        Failure::Client { .. } => "AIHub 拒绝了测试请求，请核对模型 ID、协议和 Key 对该模型的权限",
        Failure::KeyInvalid(_) => "AIHub 拒绝了当前 Key，请检查 Key 是否有效并有访问权限",
        Failure::RateLimited { .. } => "AIHub 限流或当前 Key 无权使用该模型，可稍后重试",
        Failure::Budget(_) => "当前 Key 已超出 AIHub 预算",
        Failure::Credits(_) => "当前 Key 的 AIHub 积分不足",
        Failure::Upstream(_) => "AIHub 未能完成测试请求，可稍后重试",
        Failure::Network(_) => "连接 AIHub 失败，可稍后重试",
        Failure::NoKeys { .. } => "没有可用的 AIHub Key，请检查 Key 的启用状态、限额和冷却状态",
    }.into()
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
        return stream_attempt(provider, protocol, key, response).await;
    }
    let raw = match response.bytes().await {
        Ok(b) => b,
        Err(e) => return Attempt::Failed(Failure::Upstream(format!("读取 AIHub 响应失败: {e}"))),
    };
    let value: Value = serde_json::from_slice(&raw).unwrap_or(Value::Null);
    if !(200..300).contains(&status) || is_business_error(&value) {
        return Attempt::Failed(classify(status, &value, &String::from_utf8_lossy(&raw), retry));
    }
    provider.record(key.id, true, None);
    let mut out = Response::new(Body::from(raw));
    *out.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::OK);
    out.headers_mut().insert(header::CONTENT_TYPE, header::HeaderValue::from_static(JSON_CONTENT_TYPE));
    Attempt::Done(out)
}

/// SSE 解析：按行切分，取出完整事件的 data JSON
#[derive(Default)]
struct SseTap {
    buffer: BytesMut,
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
        self.errored |= events.iter().any(|event| protocol.is_error_event(event));
    }
}

/// 流结束、出错或下游断开时更新一次请求状态。
struct StreamOutcome {
    provider: Arc<AihubProvider>,
    key_id: i64,
    tap: SseTap,
    done: bool,
}

impl StreamOutcome {
    fn finish(&mut self) {
        if !std::mem::replace(&mut self.done, true) {
            self.provider.record(self.key_id, !self.tap.errored, None);
        }
    }
}

impl Drop for StreamOutcome {
    fn drop(&mut self) {
        self.finish();
    }
}

async fn stream_attempt(
    provider: &Arc<AihubProvider>,
    protocol: Protocol,
    key: &Arc<AihubKey>,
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
    let outcome = StreamOutcome { provider: provider.clone(), key_id: key.id, tap, done: false };
    let head = futures::stream::once(async move { Ok::<Bytes, std::io::Error>(prefix.freeze()) });
    let rest = futures::stream::unfold((upstream, outcome), move |(mut upstream, mut outcome)| async move {
        if outcome.done {
            return None;
        }
        match upstream.next().await {
            Some(Ok(chunk)) => {
                let events = outcome.tap.feed(&chunk);
                outcome.tap.observe(protocol, &events);
                Some((Ok(chunk), (upstream, outcome)))
            }
            Some(Err(e)) => {
                tracing::warn!("AIHub 流中断: {e}");
                outcome.tap.errored = true;
                outcome.finish();
                Some((Err(std::io::Error::other(e)), (upstream, outcome)))
            }
            None => {
                outcome.finish();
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
    fn sse_tap_tracks_errors_across_chunks() {
        let mut tap = SseTap::default();
        let first = tap.feed(b"data: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":42}}\n\ndata: {\"type\":\"err");
        tap.observe(Protocol::Anthropic, &first);
        assert!(!tap.errored);
        let last = tap.feed(b"or\",\"error\":{\"type\":\"api_error\"}}\n\n");
        tap.observe(Protocol::Anthropic, &last);
        assert!(tap.errored);

        let mut chat = SseTap::default();
        let events = chat.feed(b"data: {\"error\":true,\"code\":\"COST_ERROR\",\"message\":\"x\"}\n\ndata: [DONE]\n\n");
        assert_eq!(events.len(), 1);
        assert!(Protocol::Chat.is_error_event(&events[0]));
        assert!(!Protocol::Chat.is_error_event(&json!({"choices":[]})));
    }

    #[test]
    fn prepare_caps_images_per_turn_only_for_fermi_kiro_upstreams() {
        use super::super::{AihubStore, DEFAULT_DB_FILE_NAME, Upstream, vault::MemoryVault};
        let directory = std::env::temp_dir().join(format!("aihub-prepare-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let store = Arc::new(AihubStore::open_or_create(&directory.join(DEFAULT_DB_FILE_NAME), Arc::new(MemoryVault::default())).unwrap());
        let upstreams = vec![Upstream { label: "test".into(), base_url: "http://127.0.0.1:1".into() }];
        let provider = AihubProvider::with_upstreams(store, upstreams).unwrap();
        let image = json!({"type":"image","source":{"type":"base64","media_type":"image/png","data":"AAAA"}});
        let images_sent = |model: &str| {
            let raw = Bytes::from(serde_json::to_vec(&json!({"model": model,
                "messages":[{"role":"user","content":vec![image.clone(); images::MAX_IMAGES_PER_TURN + 1]}]})).unwrap());
            let body: Value = serde_json::from_slice(&prepare(&provider, Protocol::Anthropic, &raw).unwrap().body).unwrap();
            body["messages"][0]["content"].as_array().unwrap().iter().filter(|b| b["type"] == "image").count()
        };
        assert_eq!(images_sent("fermi-kiro-claude-opus-5-5"), images::MAX_IMAGES_PER_TURN);
        assert_eq!(images_sent("qwen-plus"), images::MAX_IMAGES_PER_TURN + 1);
        let trash = std::path::PathBuf::from(std::env::var_os("HOME").unwrap()).join(".Trash");
        std::fs::create_dir_all(&trash).unwrap();
        std::fs::rename(&directory, trash.join(directory.file_name().unwrap())).unwrap();
    }
}
