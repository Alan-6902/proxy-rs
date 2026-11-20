//! `/v1` 的 Anthropic 兼容端点

use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;

use axum::{
    Json,
    body::Body,
    extract::State,
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use bytes::Bytes;
use futures::{FutureExt, StreamExt, future::BoxFuture, stream};
use serde_json::Value;
use tokio::time::{Instant, interval, timeout_at};

use super::models;
use super::provider::{AgError, AntigravityProvider};
use super::signatures::SignatureContext;
use super::stream::{EmptyDump, SseDecoder, StreamState, aggregate};
use super::converter;
use crate::anthropic::stream::SseEvent;
use crate::anthropic::types::{
    CountTokensRequest, CountTokensResponse, ErrorResponse, MessagesRequest, Model,
};
use crate::common::websearch_relay::WebSearchRelay;
use crate::token;

const PING_INTERVAL_SECS: u64 = 25;
// 首次输出上限：等待响应头加上游第一块数据（思考也算）。本地心跳不算上游进展。
const FIRST_OUTPUT_TIMEOUT_SECS: u64 = 300;
// 上游开始输出后，连续这么久没有新数据就判定卡住（思考流同样会顺延）。
const UPSTREAM_IDLE_TIMEOUT_SECS: u64 = 90;
// 每个请求第一次静默满空闲上限时，再宽限这么久：思考结束后上游常整包缓冲大工具调用，
// 期间完全不发数据。宽限只给一次，真卡住时最多多等这么久。
const UPSTREAM_IDLE_GRACE_SECS: u64 = 180;
const GENERATION_TIMEOUT_SECS: u64 = 600;
const GENERATION_TIMEOUT_ERROR: &str = "上游生成等待超时，已终止本次请求";
const UPSTREAM_IDLE_ERROR: &str = "上游长时间无输出，已终止本次请求";
const MODEL_OWNER: &str = "antigravity";
const MODEL_CREATED_AT: i64 = 1_770_652_800;

#[derive(Clone)]
pub struct AgState {
    pub api_key: String,
    pub provider: Arc<AntigravityProvider>,
    /// Claude Code 的 WebSearch 子请求转给本机 kiro-rs 真搜；None 时服务端工具照旧被剥掉
    pub websearch: Option<Arc<WebSearchRelay>>,
}


#[derive(serde::Serialize)]
struct AgModelResponse {
    #[serde(flatten)]
    model: Model,
    /// Magpie 从厂商模型列表读取的真实档位集合。
    supported_reasoning_levels: Vec<models::ReasoningEffort>,
    max_output_tokens: i32,
}

fn error_response(status: StatusCode, message: impl Into<String>) -> Response {
    let kind = match status {
        StatusCode::BAD_REQUEST => "invalid_request_error",
        StatusCode::TOO_MANY_REQUESTS => "rate_limit_error",
        StatusCode::SERVICE_UNAVAILABLE => "overloaded_error",
        _ => "api_error",
    };
    (status, Json(ErrorResponse::new(kind, message))).into_response()
}

impl IntoResponse for AgError {
    fn into_response(self) -> Response {
        error_response(self.status, self.message)
    }
}

/// GET /v1/models：每款模型只公布一个 ID，能力与已选实际路由档位一致。
pub async fn get_models(State(state): State<AgState>) -> Response {
    let entries = match state.provider.published_models() {
        Ok(entries) => entries,
        Err(e) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };
    let data: Vec<_> = entries.into_iter().map(|entry| {
        let max_tokens = entry.variants.iter()
            .map(|variant| models::max_output_tokens(&variant.upstream_model_id))
            .min().expect("公布的模型至少包含一个实际路由档位");
        AgModelResponse {
            supported_reasoning_levels: entry.reasoning_efforts,
            max_output_tokens: max_tokens,
            model: Model {
                max_tokens,
                max_completion_tokens: max_tokens,
                id: entry.id,
                object: "model".to_string(),
                created: MODEL_CREATED_AT,
                owned_by: MODEL_OWNER.to_string(),
                display_name: entry.display_name,
                model_type: "chat".to_string(),
                context_window: entry.context_window,
                context_length: entry.context_window,
            },
        }
    }).collect();
    Json(serde_json::json!({ "object": "list", "data": data })).into_response()
}

/// POST /v1/messages/count_tokens
pub async fn count_tokens(Json(payload): Json<CountTokensRequest>) -> impl IntoResponse {
    let total = token::count_all_tokens(payload.model, payload.system, payload.messages, payload.tools);
    Json(CountTokensResponse { input_tokens: (total as i32).max(1) })
}

/// 在协议校验与转换前换成真实模型，确保规格、推理与签名走同一目标；
/// 当上游暂未对账号开放 Claude 5.5 Max 时自动落到对应的 High 档位。
fn resolve_request_model(provider: &AntigravityProvider, req: &mut MessagesRequest) -> anyhow::Result<()> {
    req.model = provider.resolve_published_model(&req.model,
        req.output_config.as_ref().map(|config| config.effort.as_str()))?;
    let effort_max = req
        .output_config
        .as_ref()
        .is_some_and(|c| matches!(c.effort.trim().to_ascii_lowercase().as_str(), "xhigh" | "max"));
    let candidate = models::map_model_with_effort(
        &req.model,
        effort_max.then_some(models::THINKING_LEVEL_EXTRA_HIGH),
    );
    if models::fallback_tier_model(&candidate).is_some() {
        req.model = provider.resolve_upstream_model(&candidate)?;
    }
    Ok(())
}

/// POST /v1/messages
pub async fn post_messages(State(state): State<AgState>, Json(raw): Json<Value>) -> Response {
    // WebSearch 子请求：上游不执行服务端工具，交给 kiro-rs 真搜；失败则按普通请求继续
    if let Some(relay) = state.websearch.as_ref().filter(|_| WebSearchRelay::is_web_search_request(&raw))
        && let Some(response) = relay.forward(&raw).await
    {
        return response;
    }
    let mut req: MessagesRequest = match serde_json::from_value(raw.clone()) {
        Ok(r) => r,
        Err(e) => return error_response(StatusCode::BAD_REQUEST, format!("请求体无效: {e}")),
    };
    let requested_model = req.model.clone();
    if let Err(e) = resolve_request_model(&state.provider, &mut req) {
        return error_response(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
    }
    tracing::info!(
        "[AG] model: {}, stream: {}, messages: {}, max_tokens: {}",
        requested_model,
        req.stream,
        req.messages.len(),
        req.max_tokens
    );
    if let Err(message) = converter::validate_thinking(&req, &raw) {
        return error_response(StatusCode::BAD_REQUEST, message);
    }
    let converted = converter::convert(&req, &raw);
    let started = Instant::now();
    let first_deadline = started + Duration::from_secs(FIRST_OUTPUT_TIMEOUT_SECS);
    let total_deadline = started + Duration::from_secs(GENERATION_TIMEOUT_SECS);
    // 对客户端回显请求型号；日志同时记录实际送往上游的型号与配置。
    let st = StreamState::new(requested_model.clone());
    tracing::info!(
        request_id = st.request_id(), requested_model = %requested_model,
        upstream_model = %converted.model,
        generation_config = %converted.envelope["request"]["generationConfig"],
        "Antigravity 生成配置"
    );
    let stream_response_requested = req.stream;
    let shared = Arc::new((converted, req, raw));
    let (upstream, signature_context, account_id) = match timeout_at(first_deadline, state.provider.stream_generate(
        &shared.0.envelope, &shared.0.model, shared.0.session_key.as_deref(), &shared.1, &shared.2, &[],
    )).await {
        Ok(Ok(r)) => r,
        Ok(Err(e)) => {
            st.log_outcome(Some("上游请求失败"));
            return e.into_response();
        }
        Err(_) => {
            st.log_outcome(Some(GENERATION_TIMEOUT_ERROR));
            return error_response(StatusCode::GATEWAY_TIMEOUT, GENERATION_TIMEOUT_ERROR);
        }
    };
    tracing::info!(request_id = st.request_id(), elapsed_ms = started.elapsed().as_millis() as u64,
        "Antigravity 上游响应头已到达");
    log_upstream_shape(&upstream, st.request_id());
    let empty_dump = state.provider.empty_dump_dir().map(|dir| EmptyDump::new(dir, Arc::new(shared.2.clone())));
    let st = st.with_signature_context(signature_context).with_empty_dump(empty_dump);
    let request_id = st.request_id().to_string();
    let provider = state.provider.clone();
    let shared_for_cont = shared.clone();
    let cont_request_id = request_id.clone();
    let continuation: Continuation = Box::new(move || {
        let provider = provider.clone();
        let shared = shared_for_cont.clone();
        let request_id = cont_request_id.clone();
        async move {
            let (converted, req, raw) = &*shared;
            let envelope = converter::continuation_envelope(&converted.envelope);
            match provider.stream_generate(&envelope, &converted.model, converted.session_key.as_deref(), req, raw, &[]).await {
                Ok((resp, _, _)) => {
                    log_upstream_shape(&resp, &request_id);
                    Some(upstream_body(resp.bytes_stream()))
                },
                Err(e) => {
                    tracing::warn!("Antigravity 续跑请求失败: {}", e.message);
                    None
                }
            }
        }.boxed()
    });
    let provider = state.provider.clone();
    // 本请求出过空流的号：同一请求在同一账号上空流往往必现，重试优先换号
    let empty_accounts = Arc::new(parking_lot::Mutex::new(vec![account_id]));
    let empty_retry: EmptyRetry = Box::new(move || {
        let provider = provider.clone();
        let shared = shared.clone();
        let request_id = request_id.clone();
        let empty_accounts = empty_accounts.clone();
        async move {
            let (converted, req, raw) = &*shared;
            let avoid = empty_accounts.lock().clone();
            match provider.stream_generate(&converted.envelope, &converted.model, converted.session_key.as_deref(), req, raw, &avoid).await {
                Ok((resp, sig_ctx, account_id)) => {
                    log_upstream_shape(&resp, &request_id);
                    empty_accounts.lock().push(account_id);
                    Some((upstream_body(resp.bytes_stream()), sig_ctx))
                }
                Err(e) => {
                    tracing::warn!(request_id, "Antigravity 空响应重试请求失败: {}", e.message);
                    None
                }
            }
        }.boxed()
    });
    let limits = Limits {
        first: first_deadline,
        total: total_deadline,
        idle: Duration::from_secs(UPSTREAM_IDLE_TIMEOUT_SECS),
        grace: Duration::from_secs(UPSTREAM_IDLE_GRACE_SECS),
    };
    let events = generation_events_with_retry(
        upstream_body(upstream.bytes_stream()),
        st,
        limits,
        Some(continuation),
        Some(empty_retry),
    );
    if stream_response_requested {
        stream_response(events)
    } else {
        non_stream_response(events).await
    }
}

fn log_upstream_shape(response: &reqwest::Response, request_id: &str) {
    let content_type = match response.headers().get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok()).and_then(|v| v.split(';').next()).map(str::trim) {
        Some("text/event-stream") => "text/event-stream",
        Some("application/json") => "application/json",
        Some("text/html") => "text/html",
        None => "missing",
        _ => "other",
    };
    tracing::info!(request_id, status = response.status().as_u16(), content_type,
        content_length = ?response.content_length(), "Antigravity 上游响应格式");
}

fn sse_bytes(events: Vec<SseEvent>) -> stream::Iter<std::vec::IntoIter<Result<Bytes, Infallible>>> {
    let bytes: Vec<Result<Bytes, Infallible>> =
        events.into_iter().map(|e| Ok(Bytes::from(e.to_sse_string()))).collect();
    stream::iter(bytes)
}

type GenerationEvents = futures::stream::BoxStream<'static, Result<Vec<SseEvent>, &'static str>>;
type UpstreamBody = futures::stream::BoxStream<'static, Result<Bytes, ()>>;
/// 只思考、不出正文时发起的续跑请求；拿不到上游响应时返回 None
type Continuation = Box<dyn FnMut() -> BoxFuture<'static, Option<UpstreamBody>> + Send>;
/// 上游 200 后未产出任何内容块就结束时重发原始请求，优先换到本请求还没出过空流的账号
type EmptyRetry = Box<dyn FnMut() -> BoxFuture<'static, Option<(UpstreamBody, Option<SignatureContext>)>> + Send>;

const CONTINUATION_ERROR: &str = "上游续跑请求失败，本次生成没有正文或工具调用";
const MAX_THINKING_CONTINUATIONS: usize = 3;
const MAX_EMPTY_RETRIES: usize = 2;

fn upstream_body<S, E>(body: S) -> UpstreamBody
where
    S: futures::Stream<Item = Result<Bytes, E>> + Send + 'static,
{
    body.map(|r| r.map_err(|_| ())).boxed()
}

#[derive(Clone, Copy)]
struct Limits {
    first: Instant,
    total: Instant,
    idle: Duration,
    grace: Duration,
}

struct Generation {
    body: UpstreamBody,
    st: StreamState,
    decoder: SseDecoder,
    ping: tokio::time::Interval,
    /// 上游下一次必须送来数据的时间；None 表示还没有任何输出
    idle_deadline: Option<Instant>,
    grace_used: bool,
    continuation: Option<Continuation>,
    continuations_used: usize,
    empty_retry: Option<EmptyRetry>,
    empty_retries_used: usize,
    completed: bool,
}

impl Drop for Generation {
    fn drop(&mut self) {
        if !self.completed {
            self.decoder.log_shape(self.st.request_id(), self.continuations_used + self.empty_retries_used);
            self.st.log_outcome(Some("下游停止消费，生成已取消"));
        }
    }
}

/// 两种响应模式共用解码、截止时间与错误判断；终止时立即释放上游流。
///
/// 截止规则：上游第一次输出（含思考）之前受首次截止约束；之后改为空闲截止，
/// 上游每来一块数据就顺延 `idle`。第一次静默满 `idle` 时再宽限一次 `grace`。
/// 本地发出的 ping 不算上游进展。全部不超过总上限。
///
/// 上游正常结束但只有思考时，用 `continuation` 在同一条消息后面最多续跑三次。
#[cfg(test)]
fn generation_events(
    body: UpstreamBody,
    st: StreamState,
    limits: Limits,
    continuation: Option<Continuation>,
) -> GenerationEvents {
    generation_events_with_retry(body, st, limits, continuation, None)
}

fn generation_events_with_retry(
    body: UpstreamBody,
    st: StreamState,
    limits: Limits,
    continuation: Option<Continuation>,
    empty_retry: Option<EmptyRetry>,
) -> GenerationEvents {
    let g = Generation {
        body,
        st,
        decoder: SseDecoder::default(),
        ping: interval(Duration::from_secs(PING_INTERVAL_SECS)),
        idle_deadline: None,
        grace_used: false,
        continuation,
        continuations_used: 0,
        empty_retry,
        empty_retries_used: 0,
        completed: false,
    };
    stream::unfold(Some(g), move |state| async move {
        let mut g = state?;
        let (deadline, timeout_error) = match g.idle_deadline {
            None => (limits.first.min(limits.total), GENERATION_TIMEOUT_ERROR),
            Some(at) if at < limits.total => (at, UPSTREAM_IDLE_ERROR),
            Some(_) => (limits.total, GENERATION_TIMEOUT_ERROR),
        };
        let had_content = g.st.has_content();
        let mut ended = false;
        let mut result = tokio::select! {
            biased;
            _ = tokio::time::sleep_until(deadline) => {
                if timeout_error == UPSTREAM_IDLE_ERROR && !g.grace_used {
                    g.grace_used = true;
                    g.idle_deadline = Some(Instant::now() + limits.grace);
                    tracing::info!(request_id = g.st.request_id(), elapsed_ms = elapsed_ms(limits.first),
                        grace_secs = limits.grace.as_secs(), "Antigravity 上游静默，宽限一次");
                    Ok(Vec::new())
                } else {
                    Err(timeout_error)
                }
            }
            chunk = g.body.next() => {
                match chunk {
                    Some(Ok(bytes)) => {
                        if g.idle_deadline.is_none() {
                            tracing::info!(request_id = g.st.request_id(),
                                elapsed_ms = elapsed_ms(limits.first), "Antigravity 上游开始输出");
                        }
                        g.idle_deadline = Some(Instant::now() + limits.idle);
                        let st = &mut g.st;
                        g.decoder.feed(&bytes).and_then(|chunks| {
                            let events = chunks.iter().flat_map(|v| st.process(v)).collect();
                            if st.has_upstream_error() { Err("上游返回生成错误") } else { Ok(events) }
                        })
                    }
                    Some(Err(_)) => Err("读取上游响应失败，生成已中断"),
                    None => {
                        ended = true;
                        g.decoder.finish().map(|last| last.map(|v| g.st.process(&v)).unwrap_or_default())
                    }
                }
            }
            _ = g.ping.tick() => Ok(vec![SseEvent::new("ping", serde_json::json!({ "type": "ping" }))]),
        };
        if ended || result.is_err() {
            g.decoder.log_shape(g.st.request_id(), g.continuations_used + g.empty_retries_used);
        }
        let mut finished = false;
        if ended
            && let Ok(events) = result.as_mut() {
                match retry_empty_stream(&mut g, limits).await {
                    Ok(true) => {}
                    Ok(false) => match continue_thinking_only(&mut g, limits).await {
                        Ok(true) => {}
                        Ok(false) => {
                            finished = true;
                            match g.st.finish() {
                                Ok(tail) => events.extend(tail),
                                Err(e) => result = Err(e),
                            }
                        }
                        Err(e) => result = Err(e),
                    },
                    Err(e) => result = Err(e),
                }
            }
        if !had_content && g.st.has_content() {
            tracing::info!(request_id = g.st.request_id(), elapsed_ms = elapsed_ms(limits.first),
                "Antigravity 首次有效内容");
        }
        if finished || result.is_err() {
            g.completed = true;
            g.st.log_outcome(result.as_ref().err().copied());
            Some((result, None))
        } else {
            Some((result, Some(g)))
        }
    }).boxed()
}

/// 上游 200 后未产出任何内容块就结束时重试（优先换号），避免空流直接报 502。
async fn retry_empty_stream(g: &mut Generation, limits: Limits) -> Result<bool, &'static str> {
    if !g.st.should_retry_empty() || g.empty_retries_used >= MAX_EMPTY_RETRIES {
        return Ok(false);
    }
    let Some(retry) = g.empty_retry.as_mut() else {
        return Ok(false);
    };
    if Instant::now() >= limits.total {
        return Err(GENERATION_TIMEOUT_ERROR);
    }
    let next_attempt = g.empty_retries_used + 1;
    tracing::warn!(
        request_id = g.st.request_id(),
        attempt = next_attempt,
        max_attempts = MAX_EMPTY_RETRIES,
        elapsed_ms = elapsed_ms(limits.first),
        frames = %g.st.empty_outline(),
        "Antigravity 上游返回空流，重试（优先换号）"
    );
    g.empty_retries_used = next_attempt;
    match timeout_at(limits.total, retry()).await {
        Ok(Some((body, sig_ctx))) => {
            g.body = body;
            g.decoder = SseDecoder::default();
            g.st.reset_for_empty_retry(sig_ctx);
            g.grace_used = false;
            g.idle_deadline = Some(Instant::now() + limits.idle);
            Ok(true)
        }
        Ok(None) => Ok(false),
        Err(_) => Err(GENERATION_TIMEOUT_ERROR),
    }
}

/// 上游只思考就结束时换上续跑流。返回 true 表示已换上，继续读；false 表示照常收尾。
async fn continue_thinking_only(g: &mut Generation, limits: Limits) -> Result<bool, &'static str> {
    if !g.st.thinking_only() || g.continuations_used >= MAX_THINKING_CONTINUATIONS {
        return Ok(false);
    }
    let Some(next) = g.continuation.as_mut() else {
        return Ok(false);
    };
    if Instant::now() >= limits.total {
        return Err(GENERATION_TIMEOUT_ERROR);
    }
    let next_attempt = g.continuations_used + 1;
    tracing::info!(
        request_id = g.st.request_id(),
        thinking_tokens = g.st.thinking_tokens(),
        attempt = next_attempt,
        max_attempts = MAX_THINKING_CONTINUATIONS,
        elapsed_ms = elapsed_ms(limits.first),
        "Antigravity 只有思考没有正文，自动续跑"
    );
    g.continuations_used = next_attempt;
    match timeout_at(limits.total, next()).await {
        Ok(Some(body)) => {
            g.body = body;
            g.decoder = SseDecoder::default();
            g.st.begin_continuation();
            g.idle_deadline = Some(Instant::now() + limits.idle);
            Ok(true)
        }
        Ok(None) => Err(CONTINUATION_ERROR),
        Err(_) => Err(GENERATION_TIMEOUT_ERROR),
    }
}

/// 从请求开始算起的耗时（首次截止 = 开始 + FIRST_OUTPUT_TIMEOUT_SECS）
fn elapsed_ms(first_deadline: Instant) -> u64 {
    (Instant::now() - (first_deadline - Duration::from_secs(FIRST_OUTPUT_TIMEOUT_SECS))).as_millis() as u64
}

fn stream_response(events: GenerationEvents) -> Response {
    let events = events.map(|result| {
        sse_bytes(match result {
            Ok(events) => events,
            Err(message) => vec![SseEvent::new("error", serde_json::json!({
                "type": "error", "error": { "type": "api_error", "message": message }
            }))],
        })
    }).flatten();
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/event-stream")
        .header(header::CACHE_CONTROL, "no-cache")
        .header(header::CONNECTION, "keep-alive")
        .body(Body::from_stream(events))
        .unwrap()
}

async fn non_stream_response(mut batches: GenerationEvents) -> Response {
    let mut events = Vec::new();
    while let Some(batch) = batches.next().await {
        match batch {
            Ok(batch) => events.extend(batch.into_iter().filter(|e| e.event != "ping")),
            Err(message) => return error_response(StatusCode::BAD_GATEWAY, message),
        }
    }
    Json(aggregate(&events)).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const IDLE: Duration = Duration::from_secs(UPSTREAM_IDLE_TIMEOUT_SECS);
    const THINKING: &[u8] = b"data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"hmm\",\"thought\":true}]}}]}\n";
    const ANSWER: &[u8] = b"data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"done\"}]},\"finishReason\":\"STOP\"}]}\n";

    /// 测试用截止配置；宽限为 0 时第一次静默只多等一瞬
    fn limits(first: Duration, total: Duration, idle: Duration, grace: Duration) -> Limits {
        let now = Instant::now();
        Limits { first: now + first, total: now + total, idle, grace }
    }

    fn run_gen<S, E>(body: S, model: &str, limits: Limits) -> GenerationEvents
    where
        S: futures::Stream<Item = Result<Bytes, E>> + Send + 'static,
    {
        generation_events(upstream_body(body), StreamState::new(model), limits, None)
    }

    fn events(data: &'static [u8]) -> GenerationEvents {
        run_gen(stream::iter(vec![Ok::<_, ()>(Bytes::from_static(data))]), "gemini-4-argon-high",
            limits(Duration::from_secs(5), Duration::from_secs(10), IDLE, Duration::ZERO))
    }

    async fn first_error(mut batches: GenerationEvents) -> &'static str {
        loop {
            match batches.next().await.unwrap() {
                Ok(_) => continue,
                Err(e) => break e,
            }
        }
    }

    /// 每隔 `gap` 送一块思考，共 `count` 块；之后送正文或保持静默
    fn thinking_then(gap: Duration, count: usize, answer: bool)
        -> futures::stream::BoxStream<'static, Result<Bytes, ()>> {
        let chunks = stream::unfold(0usize, move |i| async move {
            if i >= count { return None; }
            tokio::time::sleep(gap).await;
            Some((Ok(Bytes::from_static(THINKING)), i + 1))
        });
        if answer {
            chunks.chain(stream::iter(vec![Ok(Bytes::from_static(ANSWER))])).boxed()
        } else {
            chunks.chain(stream::pending()).boxed()
        }
    }

    #[tokio::test]
    async fn thinking_counts_as_progress_past_first_deadline() {
        // 思考持续到首次截止之后才出正文：不应被首次截止掐断
        let batches = run_gen(thinking_then(Duration::from_millis(40), 8, true), "gemini-4-argon-high",
            limits(Duration::from_millis(100), Duration::from_secs(5), Duration::from_millis(200), Duration::ZERO));
        assert_eq!(non_stream_response(batches).await.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn upstream_silence_after_output_hits_idle_timeout() {
        // 上游开始思考后中途卡住：按空闲截止断开，不等到首次或总上限
        let now = Instant::now();
        let mut batches = run_gen(thinking_then(Duration::ZERO, 1, false), "gemini-4-argon-high",
            limits(Duration::from_secs(5), Duration::from_secs(5), Duration::from_millis(100), Duration::ZERO));
        let error = loop {
            match batches.next().await.unwrap() {
                Ok(_) => continue,
                Err(e) => break e,
            }
        };
        assert_eq!(error, UPSTREAM_IDLE_ERROR);
        assert!(now.elapsed() < Duration::from_secs(2));
        assert!(batches.next().await.is_none());
    }

    #[tokio::test]
    async fn first_silence_gets_one_grace_then_idle_timeout() {
        // 第一次静默满空闲上限后再宽限一次：宽限内恢复输出就正常完成
        let body = stream::iter(vec![Ok::<_, ()>(Bytes::from_static(THINKING))])
            .chain(stream::once(async {
                tokio::time::sleep(Duration::from_millis(250)).await;
                Ok(Bytes::from_static(ANSWER))
            }));
        let batches = run_gen(body, "gemini-4-argon-high",
            limits(Duration::from_secs(5), Duration::from_secs(5), Duration::from_millis(100), Duration::from_millis(400)));
        assert_eq!(non_stream_response(batches).await.status(), StatusCode::OK);

        // 宽限只有一次：宽限后再静默就断开，总耗时约 idle + grace
        let now = Instant::now();
        let batches = run_gen(thinking_then(Duration::ZERO, 1, false), "gemini-4-argon-high",
            limits(Duration::from_secs(5), Duration::from_secs(5), Duration::from_millis(100), Duration::from_millis(200)));
        assert_eq!(first_error(batches).await, UPSTREAM_IDLE_ERROR);
        let elapsed = now.elapsed();
        assert!(elapsed >= Duration::from_millis(300) && elapsed < Duration::from_secs(2), "{elapsed:?}");
    }

    const THINK_STOP: &[u8] = b"data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"hmm\",\"thought\":true}]},\"finishReason\":\"STOP\"}]}\n";

    fn with_continuation(first: &'static [u8], next: Option<&'static [u8]>, calls: Arc<std::sync::atomic::AtomicUsize>)
        -> GenerationEvents {
        let continuation: Continuation = Box::new(move || {
            calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            async move {
                next.map(|data| upstream_body(stream::iter(vec![Ok::<_, ()>(Bytes::from_static(data))])))
            }.boxed()
        });
        generation_events(upstream_body(stream::iter(vec![Ok::<_, ()>(Bytes::from_static(first))])),
            StreamState::new("gemini-4-argon-high"),
            limits(Duration::from_secs(5), Duration::from_secs(10), IDLE, Duration::ZERO), Some(continuation))
    }

    #[tokio::test]
    async fn thinking_only_stop_continues_with_bounded_attempts_in_same_message() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        // 续跑出正文：同一条消息里先思考后正文，只有一个 message_start / message_stop
        let calls = Arc::new(AtomicUsize::new(0));
        let response = stream_response(with_continuation(THINK_STOP, Some(ANSWER), calls.clone()));
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
        let text = String::from_utf8(bytes.to_vec()).unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(text.matches("event: message_start").count(), 1);
        assert_eq!(text.matches("event: message_stop").count(), 1);
        assert!(text.contains("\"text\":\"done\""));
        assert!(!text.contains("event: error"));

        // 连续只出思考：达到上限后按空回复失败，不伪造 message_stop。
        let calls = Arc::new(AtomicUsize::new(0));
        let response = stream_response(with_continuation(THINK_STOP, Some(THINK_STOP), calls.clone()));
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
        let text = String::from_utf8(bytes.to_vec()).unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), MAX_THINKING_CONTINUATIONS);
        assert_eq!(text.matches("event: message_start").count(), 1);
        assert!(text.contains("event: error"));
        assert!(!text.contains("event: message_stop"));

        // 续跑请求本身失败：报续跑失败
        let calls = Arc::new(AtomicUsize::new(0));
        assert_eq!(first_error(with_continuation(THINK_STOP, None, calls)).await, CONTINUATION_ERROR);
    }

    #[tokio::test]
    async fn repeated_thinking_recovers_without_duplicate_message_events() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        for stream_mode in [false, true] {
            let calls = Arc::new(AtomicUsize::new(0));
            let count = calls.clone();
            let continuation: Continuation = Box::new(move || {
                let attempt = count.fetch_add(1, Ordering::SeqCst) + 1;
                async move {
                    let data = if attempt < MAX_THINKING_CONTINUATIONS { THINK_STOP } else { ANSWER };
                    Some(upstream_body(stream::iter(vec![Ok::<_, ()>(Bytes::from_static(data))])))
                }.boxed()
            });
            let events = generation_events(
                upstream_body(stream::iter(vec![Ok::<_, ()>(Bytes::from_static(THINK_STOP))])),
                StreamState::new("gemini-4-argon-high"),
                limits(Duration::from_secs(5), Duration::from_secs(10), IDLE, Duration::ZERO),
                Some(continuation),
            );
            let response = if stream_mode { stream_response(events) } else { non_stream_response(events).await };
            assert_eq!(response.status(), StatusCode::OK);
            let bytes = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
            let text = String::from_utf8(bytes.to_vec()).unwrap();
            assert_eq!(calls.load(Ordering::SeqCst), MAX_THINKING_CONTINUATIONS);
            assert!(text.contains("\"text\":\"done\""));
            if stream_mode {
                assert_eq!(text.matches("event: message_start").count(), 1);
                assert_eq!(text.matches("event: message_stop").count(), 1);
                assert!(!text.contains("event: error"));
            }
        }
    }

    #[tokio::test]
    async fn continuation_wait_obeys_total_deadline_and_client_cancellation() {
        for cancel in [false, true] {
            let (started_tx, started_rx) = tokio::sync::oneshot::channel();
            let (dropped_tx, dropped_rx) = tokio::sync::oneshot::channel::<()>();
            let mut signals = Some((started_tx, dropped_tx));
            let continuation: Continuation = Box::new(move || {
                let (started_tx, dropped_tx) = signals.take().unwrap();
                async move {
                    let _ = started_tx.send(());
                    let _drop_on_cancel = dropped_tx;
                    futures::future::pending::<Option<UpstreamBody>>().await
                }.boxed()
            });
            let total = if cancel { Duration::from_secs(10) } else { Duration::from_millis(100) };
            let events = generation_events(
                upstream_body(stream::iter(vec![Ok::<_, ()>(Bytes::from_static(THINK_STOP))])),
                StreamState::new("gemini-4-argon-high"),
                limits(Duration::from_secs(5), total, IDLE, Duration::ZERO),
                Some(continuation),
            );
            let task = tokio::spawn(first_error(events));
            tokio::time::timeout(Duration::from_secs(2), started_rx).await.unwrap().unwrap();
            if cancel {
                task.abort();
                assert!(task.await.unwrap_err().is_cancelled());
            } else {
                assert_eq!(tokio::time::timeout(Duration::from_secs(2), task).await.unwrap().unwrap(), GENERATION_TIMEOUT_ERROR);
            }
            // 取消消费或截止后，挂起的上游续跑 future 都必须被释放。
            assert!(tokio::time::timeout(Duration::from_secs(2), dropped_rx).await.unwrap().is_err());
        }
    }

    #[tokio::test]
    async fn max_tokens_and_normal_answers_do_not_continue() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        const THINK_MAX: &[u8] = b"data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"hmm\",\"thought\":true}]},\"finishReason\":\"MAX_TOKENS\"}]}\n";
        const BLOCKED: &[u8] = b"data: {\"promptFeedback\":{\"blockReason\":\"SAFETY\"}}\n";
        // THINKING 没有 finishReason：截断后不能再次发起上游请求。
        for (data, ok) in [(THINK_MAX, false), (THINKING, false), (BLOCKED, false), (ANSWER, true)] {
            let calls = Arc::new(AtomicUsize::new(0));
            let status = non_stream_response(with_continuation(data, Some(ANSWER), calls.clone())).await.status();
            assert_eq!(calls.load(Ordering::SeqCst), 0);
            assert_eq!(status.is_success(), ok);
        }
    }

    #[tokio::test]
    async fn published_and_synthetic_models_resolve_before_conversion_and_preserve_requested_model() {
        let directory = std::env::temp_dir().join(format!("ag-resolve-handler-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let store = Arc::new(super::super::store::AgStore::open_or_create(&directory.join("test.sqlite3")).unwrap());
        let provider = Arc::new(AntigravityProvider::new(
            store.clone(), None, crate::model::config::TlsBackend::Rustls,
            super::super::client::OAuthClient::for_tests(),
        ).unwrap());
        let ordinary = json!({"model": models::CLAUDE_OPUS_5_5_HIGH, "max_tokens": 10, "messages": []});
        let mut req: MessagesRequest = serde_json::from_value(ordinary).unwrap();
        resolve_request_model(&provider, &mut req).unwrap();
        assert_eq!(req.model, models::CLAUDE_OPUS_5_5_HIGH);
        let opus_max = json!({"model": models::CLAUDE_OPUS_5_5_MAX, "max_tokens": 1024, "output_config": {"effort": "max"}, "messages": []});
        let mut max_req: MessagesRequest = serde_json::from_value(opus_max.clone()).unwrap();
        let requested_model = max_req.model.clone();
        resolve_request_model(&provider, &mut max_req).unwrap();
        assert_eq!(max_req.model, models::CLAUDE_OPUS_5_5_HIGH);
        assert!(converter::validate_thinking(&max_req, &opus_max).is_ok());
        assert_eq!(converter::convert(&max_req, &opus_max).model, models::CLAUDE_OPUS_5_5_HIGH);
        let response = non_stream_response(generation_events(
            upstream_body(stream::iter(vec![Ok::<_, ()>(Bytes::from_static(ANSWER))])),
            StreamState::new(requested_model),
            limits(Duration::from_secs(5), Duration::from_secs(10), IDLE, Duration::ZERO), None,
        )).await;
        let body = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
        let body: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["model"], models::CLAUDE_OPUS_5_5_MAX);
        drop(provider);
        drop(store);
        std::fs::rename(&directory, std::path::PathBuf::from(std::env::var_os("HOME").unwrap()).join(".Trash").join(directory.file_name().unwrap())).unwrap();
    }

    #[tokio::test]
    async fn model_list_efforts_match_hydrogen_routes() {
        let directory = std::env::temp_dir().join(format!("ag-model-efforts-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let store = Arc::new(super::super::store::AgStore::open_or_create(&directory.join("test.sqlite3")).unwrap());
        let id = store.upsert(&super::super::store::NewAccount {
            email: "model-efforts@test.invalid", name: None, refresh_token: "test-refresh",
            access_token: "test-access", expires_at_ms: i64::MAX, project_id: Some("test-project"), tier: None,
        }).unwrap();
        store.update_quota(id, &json!({"models": [
            {"id": "gemini-4-hydrogen-low", "displayName": "Gemini 4 Hydrogen (Low)", "maxTokens": 1_000_000},
            {"id": "gemini-4-hydrogen-medium", "displayName": "Gemini 4 Hydrogen (Medium)", "maxTokens": 1_000_000},
            {"id": "gemini-4-hydrogen-high", "displayName": "Gemini 4 Hydrogen (High)", "maxTokens": 1_000_000},
            {"id": "gemini-4-hydrogen-xhigh", "displayName": "Gemini 4 Hydrogen (XHigh)", "maxTokens": 1_000_000}
        ]})).unwrap();
        let provider = Arc::new(AntigravityProvider::new(store.clone(), None,
            crate::model::config::TlsBackend::Rustls, super::super::client::OAuthClient::for_tests()).unwrap());
        let selected = vec!["gemini-4-hydrogen-low".into(), "gemini-4-hydrogen-high".into(), "gemini-4-hydrogen-xhigh".into()];
        provider.save_model_selection(&selected).unwrap();
        let response = get_models(State(AgState { api_key: "test".into(), provider: provider.clone(), websearch: None })).await;
        assert_eq!(response.status(), StatusCode::OK);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
        let body: Value = serde_json::from_slice(&body).unwrap();
        let entries = body["data"].as_array().unwrap();
        assert_eq!(entries.len(), 1);
        let hydrogen = entries.iter().find(|entry| entry["id"] == "gemini-4-hydrogen").unwrap();
        assert_eq!(hydrogen["display_name"], "Gemini 4 Hydrogen");
        assert_eq!(hydrogen["supported_reasoning_levels"], json!(["low", "high", "xhigh"]));
        assert!(hydrogen["max_output_tokens"].as_i64().unwrap() > 0);
        for (effort, target, level) in [
            ("low", "gemini-4-hydrogen-low", models::THINKING_LEVEL_LOW),
            ("high", "gemini-4-hydrogen-high", models::THINKING_LEVEL_HIGH),
            ("xhigh", "gemini-4-hydrogen-xhigh", models::THINKING_LEVEL_EXTRA_HIGH),
            ("max", "gemini-4-hydrogen-xhigh", models::THINKING_LEVEL_EXTRA_HIGH),
            ("medium", "gemini-4-hydrogen-high", models::THINKING_LEVEL_HIGH),
        ] {
            let raw = json!({"model": "gemini-4-hydrogen", "max_tokens": 8192,
                "thinking": {"type": "adaptive"}, "output_config": {"effort": effort},
                "messages": [{"role": "user", "content": "go"}]});
            let mut req: MessagesRequest = serde_json::from_value(raw.clone()).unwrap();
            resolve_request_model(&provider, &mut req).unwrap();
            assert!(converter::validate_thinking(&req, &raw).is_ok());
            let converted = converter::convert(&req, &raw);
            assert_eq!(converted.model, target);
            assert_eq!(converted.envelope["request"]["generationConfig"]["thinkingConfig"]["thinkingLevel"], level);
        }
        drop(provider);
        drop(store);
        std::fs::rename(&directory, std::path::PathBuf::from(std::env::var_os("HOME").unwrap())
            .join(".Trash").join(directory.file_name().unwrap())).unwrap();
    }

    #[tokio::test]
    async fn endless_thinking_is_capped_by_total_deadline() {
        // 思考一直不停：空闲截止不断顺延，但仍受总上限约束
        let now = Instant::now();
        let batches = run_gen(thinking_then(Duration::from_millis(30), usize::MAX, false), "gemini-4-argon-high",
            limits(Duration::from_millis(100), Duration::from_millis(300), Duration::from_millis(200), Duration::ZERO));
        assert_eq!(first_error(batches).await, GENERATION_TIMEOUT_ERROR);
        assert!(now.elapsed() < Duration::from_secs(2));
    }

    #[tokio::test]
    async fn empty_max_tokens_fails_in_both_response_modes() {
        const EMPTY: &[u8] = b"data: {\"candidates\":[{\"finishReason\":\"MAX_TOKENS\"}]}\n";
        let response = non_stream_response(events(EMPTY)).await;
        assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
        let response = stream_response(events(EMPTY));
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
        let text = String::from_utf8(bytes.to_vec()).unwrap();
        assert!(text.contains("event: error"));
        assert!(!text.contains("event: message_stop"));
        assert!(!text.contains("\"stop_reason\":\"max_tokens\""));
    }

    #[tokio::test]
    async fn pending_upstream_and_expired_total_deadline_terminate() {
        for has_content in [false, true] {
            let mut st = StreamState::new("gemini-3.8-flash-high");
            if has_content {
                st.process(&json!({"candidates":[{"content":{"parts":[{"text":"hello"}]}}]}));
            }
            let first = if has_content { Duration::from_secs(60) } else { Duration::ZERO };
            let mut batches = generation_events(upstream_body(stream::pending::<Result<Bytes, ()>>()), st,
                limits(first, Duration::ZERO, IDLE, Duration::ZERO), None);
            assert_eq!(batches.next().await.unwrap().unwrap_err(), GENERATION_TIMEOUT_ERROR);
            assert!(batches.next().await.is_none());
        }
    }

    #[tokio::test]
    async fn read_failure_and_malformed_payload_fail_without_normal_finish() {
        let batches = run_gen(stream::iter(vec![Err::<Bytes, _>(())]), "claude-sonnet-4-6",
            limits(Duration::from_secs(5), Duration::from_secs(10), IDLE, Duration::ZERO));
        assert_eq!(non_stream_response(batches).await.status(), StatusCode::BAD_GATEWAY);
        assert_eq!(non_stream_response(events(b"data: {broken}\n")).await.status(), StatusCode::BAD_GATEWAY);
    }

    #[tokio::test]
    async fn empty_stream_retries_in_both_response_modes() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        const EMPTY_FRAME: &[u8] = b"data: {\"usageMetadata\":{\"promptTokenCount\":42}}\n";

        for stream_mode in [false, true] {
            let calls = Arc::new(AtomicUsize::new(0));
            let count = calls.clone();
            let empty_retry: EmptyRetry = Box::new(move || {
                let attempt = count.fetch_add(1, Ordering::SeqCst) + 1;
                async move {
                    let data = if attempt < MAX_EMPTY_RETRIES { EMPTY_FRAME } else { ANSWER };
                    Some((upstream_body(stream::iter(vec![Ok::<_, ()>(Bytes::from_static(data))])), None))
                }.boxed()
            });
            let events = generation_events_with_retry(
                upstream_body(stream::iter(vec![Ok::<_, ()>(Bytes::from_static(EMPTY_FRAME))])),
                StreamState::new("gemini-4-hydrogen"),
                limits(Duration::from_secs(5), Duration::from_secs(10), IDLE, Duration::ZERO),
                None,
                Some(empty_retry),
            );
            let response = if stream_mode { stream_response(events) } else { non_stream_response(events).await };
            assert_eq!(response.status(), StatusCode::OK);
            let bytes = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
            let text = String::from_utf8(bytes.to_vec()).unwrap();
            assert_eq!(calls.load(Ordering::SeqCst), MAX_EMPTY_RETRIES);
            assert!(text.contains("\"text\":\"done\""));
            if stream_mode {
                assert_eq!(text.matches("event: message_start").count(), 1);
                assert_eq!(text.matches("event: message_stop").count(), 1);
                assert!(!text.contains("event: error"));
            }
        }
    }

    #[tokio::test]
    async fn blocked_and_max_tokens_and_exhausted_empty_do_not_loop() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        const EMPTY_FRAME: &[u8] = b"data: {\"usageMetadata\":{\"promptTokenCount\":42}}\n";
        const BLOCKED: &[u8] = b"data: {\"promptFeedback\":{\"blockReason\":\"SAFETY\"}}\n";
        const MAX_TOKENS_EMPTY: &[u8] = b"data: {\"candidates\":[{\"finishReason\":\"MAX_TOKENS\"}]}\n";

        for (first, expected_calls) in [(BLOCKED, 0), (MAX_TOKENS_EMPTY, 0), (EMPTY_FRAME, MAX_EMPTY_RETRIES)] {
            let calls = Arc::new(AtomicUsize::new(0));
            let count = calls.clone();
            let empty_retry: EmptyRetry = Box::new(move || {
                count.fetch_add(1, Ordering::SeqCst);
                async move {
                    Some((upstream_body(stream::iter(vec![Ok::<_, ()>(Bytes::from_static(EMPTY_FRAME))])), None))
                }.boxed()
            });
            let events = generation_events_with_retry(
                upstream_body(stream::iter(vec![Ok::<_, ()>(Bytes::from_static(first))])),
                StreamState::new("gemini-4-hydrogen"),
                limits(Duration::from_secs(5), Duration::from_secs(10), IDLE, Duration::ZERO),
                None,
                Some(empty_retry),
            );
            assert_eq!(non_stream_response(events).await.status(), StatusCode::BAD_GATEWAY);
            assert_eq!(calls.load(Ordering::SeqCst), expected_calls);
        }
    }
}
