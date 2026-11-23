//! Antigravity SSE（Gemini 响应块）→ Anthropic SSE 事件
//!
//! 上游每行 `data: {"response": {candidates, usageMetadata}}`。非流式请求同样走流式上游，
//! 由 [`aggregate`] 把事件折叠成一条完整消息，保证两条路径的映射完全一致。

use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{Value, json};

use super::signatures;
use crate::anthropic::stream::SseEvent;

const FINISH_MAX_TOKENS: &str = "MAX_TOKENS";
const STOP_END_TURN: &str = "end_turn";
const STOP_MAX_TOKENS: &str = "max_tokens";
const STOP_TOOL_USE: &str = "tool_use";
const FINISH_STOP: &str = "STOP";
const EMPTY_RESPONSE_ERROR: &str = "上游结束时没有正文或工具调用，本次生成失败";
const INVALID_STREAM_ERROR: &str = "上游 SSE 数据无法解析";
const DATA_PREFIX: &str = "data:";
const DONE_MARKER: &str = "[DONE]";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BlockKind {
    None,
    Thinking,
    Text,
    Tool,
}

/// 按行切分上游 SSE 字节流，取出每个 `data:` 的 JSON
#[derive(Default)]
pub struct SseDecoder {
    buf: Vec<u8>,
    bytes: usize,
    data_lines: usize,
    json_frames: usize,
    non_data_lines: usize,
    logged: bool,
}

impl SseDecoder {
    fn decode_line(&mut self, line: &[u8]) -> Result<Option<Value>, &'static str> {
        let text = std::str::from_utf8(line).map_err(|_| INVALID_STREAM_ERROR)?.trim();
        if text.starts_with(DATA_PREFIX) {
            self.data_lines += 1;
        } else if !text.is_empty() && !text.starts_with(':') {
            // SSE 的 event/id/retry 和未知字段允许忽略；只统计，不记录内容。
            self.non_data_lines += 1;
        }
        let value = parse_line(line)?;
        self.json_frames += usize::from(value.is_some());
        Ok(value)
    }

    pub fn log_shape(&mut self, request_id: &str, attempt: usize) {
        if std::mem::replace(&mut self.logged, true) {
            return;
        }
        tracing::info!(request_id, attempt, response_bytes = self.bytes,
            data_lines = self.data_lines, json_frames = self.json_frames,
            non_data_lines = self.non_data_lines, pending_bytes = self.buf.len(),
            "Antigravity 上游流形状");
    }
    pub fn feed(&mut self, chunk: &[u8]) -> Result<Vec<Value>, &'static str> {
        self.bytes += chunk.len();
        self.buf.extend_from_slice(chunk);
        let mut out = Vec::new();
        while let Some(pos) = self.buf.iter().position(|b| *b == b'\n') {
            let line: Vec<u8> = self.buf.drain(..=pos).collect();
            if let Some(v) = self.decode_line(&line)? {
                out.push(v);
            }
        }
        Ok(out)
    }

    /// 流结束时处理最后一行（可能没有换行符）
    pub fn finish(&mut self) -> Result<Option<Value>, &'static str> {
        let line = std::mem::take(&mut self.buf);
        let value = self.decode_line(&line)?;
        if self.data_lines == 0 && self.non_data_lines > 0 {
            return Err(INVALID_STREAM_ERROR);
        }
        Ok(value)
    }
}

fn parse_line(line: &[u8]) -> Result<Option<Value>, &'static str> {
    let text = std::str::from_utf8(line).map_err(|_| INVALID_STREAM_ERROR)?.trim();
    let Some(data) = text.strip_prefix(DATA_PREFIX).map(str::trim) else {
        return Ok(None);
    };
    if data.is_empty() || data == DONE_MARKER {
        return Ok(None);
    }
    serde_json::from_str(data).map(Some).map_err(|_| INVALID_STREAM_ERROR)
}

/// 上游响应都包在 `response` 里；个别端点直接返回裸响应
pub fn unwrap_response(v: &Value) -> &Value {
    v.get("response").unwrap_or(v)
}

#[derive(Default, Clone, Copy)]
struct Usage {
    input: i64,
    output: i64,
    thinking: i64,
    cached: i64,
}

/// 只记录固定字段的存在性和计数，不保留上游正文、错误详情或任意键名。
#[derive(Debug, Default)]
struct ResponseShape {
    frames: usize,
    candidates: usize,
    parts: usize,
    unrecognized_parts: usize,
    wrapped: bool,
    usage: bool,
    feedback: bool,
    finish_message: bool,
}

/// 出现正文或工具调用之前，每次尝试最多保留的上游帧数（空流诊断用）
const MAX_PRE_CONTENT_FRAMES: usize = 3;

/// 空流转储：开启时（账号库旁的诊断目录存在），发生过空流的请求在结束时
/// 把客户端原始请求和每次尝试的上游原始帧写进一个文件，定位完删除目录即关闭
pub struct EmptyDump {
    dir: PathBuf,
    request: Arc<Value>,
}

impl EmptyDump {
    pub fn new(dir: PathBuf, request: Arc<Value>) -> Self {
        Self { dir, request }
    }
}

/// 空流诊断专用：只保留键名、数字、布尔和字符串长度，不含任何文本内容；
/// 仅在出现正文或工具调用之前采集，正常响应不会写进日志
fn outline(value: &Value) -> String {
    match value {
        Value::Object(map) => {
            let fields: Vec<String> = map.iter().map(|(key, v)| format!("{key}:{}", outline(v))).collect();
            format!("{{{}}}", fields.join(","))
        }
        Value::Array(items) => format!("[{}]", items.iter().map(outline).collect::<Vec<_>>().join(",")),
        Value::String(s) => format!("str({})", s.len()),
        other => other.to_string(),
    }
}

fn diagnostic_reason(reason: &str) -> &'static str {
    match reason {
        "STOP" => "STOP",
        "MAX_TOKENS" => "MAX_TOKENS",
        "SAFETY" => "SAFETY",
        "RECITATION" => "RECITATION",
        "BLOCKLIST" => "BLOCKLIST",
        "PROHIBITED_CONTENT" => "PROHIBITED_CONTENT",
        "SPII" => "SPII",
        "MALFORMED_FUNCTION_CALL" => "MALFORMED_FUNCTION_CALL",
        "UNEXPECTED_TOOL_CALL" => "UNEXPECTED_TOOL_CALL",
        "LANGUAGE" => "LANGUAGE",
        _ => "OTHER",
    }
}

pub struct StreamState {
    message_id: String,
    model: String,
    started: bool,
    block_index: usize,
    block: BlockKind,
    /// 原始签名与回复只留在内部；客户端只收到无签名 thinking。
    signature_context: Option<signatures::SignatureContext>,
    replay_parts: Vec<Value>,
    used_tool: bool,
    has_text: bool,
    saw_thinking: bool,
    upstream_error: bool,
    finish_reason: Option<String>,
    usage: Usage,
    completed_usage: Usage,
    prompt_block: Option<&'static str>,
    shape: ResponseShape,
    /// 本次尝试中出现正文或工具调用之前的前几帧原始内容；日志只输出其结构摘要
    pre_content_frames: Vec<Value>,
    /// 之前每次空流尝试的帧，仅供转储
    empty_attempts: Vec<Vec<Value>>,
    empty_dump: Option<EmptyDump>,
}

impl StreamState {
    pub fn new(model: impl Into<String>) -> Self {
        let id = uuid::Uuid::new_v4().simple().to_string();
        Self {
            message_id: format!("msg_{}", &id[..24]),
            model: model.into(),
            started: false,
            block_index: 0,
            block: BlockKind::None,
            signature_context: None,
            replay_parts: Vec::new(),
            used_tool: false,
            has_text: false,
            saw_thinking: false,
            upstream_error: false,
            finish_reason: None,
            usage: Usage::default(),
            completed_usage: Usage::default(),
            prompt_block: None,
            shape: ResponseShape::default(),
            pre_content_frames: Vec::new(),
            empty_attempts: Vec::new(),
            empty_dump: None,
        }
    }

    pub fn with_empty_dump(mut self, dump: Option<EmptyDump>) -> Self {
        self.empty_dump = dump;
        self
    }

    pub fn with_signature_context(mut self, context: Option<signatures::SignatureContext>) -> Self {
        self.signature_context = context;
        self
    }

    fn total_usage(&self) -> Usage {
        Usage {
            input: self.completed_usage.input.saturating_add(self.usage.input),
            output: self.completed_usage.output.saturating_add(self.usage.output),
            thinking: self.completed_usage.thinking.saturating_add(self.usage.thinking),
            cached: self.completed_usage.cached.saturating_add(self.usage.cached),
        }
    }

    fn usage_json(&self) -> Value {
        let usage = self.total_usage();
        json!({
            "input_tokens": (usage.input - usage.cached).max(0),
            "output_tokens": usage.output.saturating_add(usage.thinking),
            "output_tokens_details": { "thinking_tokens": usage.thinking },
            "cache_read_input_tokens": usage.cached,
            "cache_creation_input_tokens": 0,
        })
    }

    fn message_start(&mut self) -> Vec<SseEvent> {
        if self.started {
            return Vec::new();
        }
        self.started = true;
        vec![SseEvent::new(
            "message_start",
            json!({
                "type": "message_start",
                "message": {
                    "id": self.message_id,
                    "type": "message",
                    "role": "assistant",
                    "model": self.model,
                    "content": [],
                    "stop_reason": null,
                    "stop_sequence": null,
                    "usage": self.usage_json(),
                }
            }),
        )]
    }

    /// 处理一个上游响应块
    pub fn process(&mut self, chunk: &Value) -> Vec<SseEvent> {
        if !self.has_content() && self.pre_content_frames.len() < MAX_PRE_CONTENT_FRAMES {
            self.pre_content_frames.push(chunk.clone());
        }
        let resp = unwrap_response(chunk);
        self.shape.frames += 1;
        self.shape.wrapped |= chunk.get("response").is_some();
        self.shape.usage |= resp.get("usageMetadata").is_some();
        self.shape.feedback |= resp.get("promptFeedback").is_some();
        self.shape.candidates += resp.get("candidates").and_then(Value::as_array).map_or(0, Vec::len);
        if let Some(reason) = resp.pointer("/promptFeedback/blockReason").and_then(Value::as_str)
            .filter(|reason| !reason.is_empty() && *reason != "BLOCK_REASON_UNSPECIFIED") {
            self.prompt_block = Some(diagnostic_reason(reason));
        }
        if resp.get("error").is_some() || chunk.get("error").is_some() {
            self.upstream_error = true;
        }
        if let Some(u) = resp.get("usageMetadata") {
            // 部分上游将用量分多帧发送，缺失字段不能覆盖为零。
            for (key, value) in [
                ("promptTokenCount", &mut self.usage.input),
                ("candidatesTokenCount", &mut self.usage.output),
                ("thoughtsTokenCount", &mut self.usage.thinking),
                ("cachedContentTokenCount", &mut self.usage.cached),
            ] {
                if let Some(n) = u.get(key).and_then(Value::as_i64) {
                    *value = n.max(0);
                }
            }
        }
        let mut events = Vec::new();
        let candidate = &resp["candidates"][0];
        self.shape.finish_message |= candidate.get("finishMessage").is_some();
        if let Some(parts) = candidate["content"]["parts"].as_array() {
            self.shape.parts += parts.len();
            for part in parts {
                if part.get("text").is_none() && part.get("functionCall").is_none()
                    && part.get("thoughtSignature").is_none() && part.get("thought_signature").is_none() {
                    self.shape.unrecognized_parts += 1;
                }
                events.extend(self.process_part(part));
            }
        }
        if let Some(reason) = candidate.get("finishReason").and_then(Value::as_str) {
            self.finish_reason = Some(reason.to_string());
        }
        events
    }

    fn delta(&self, delta: Value) -> SseEvent {
        SseEvent::new(
            "content_block_delta",
            json!({ "type": "content_block_delta", "index": self.block_index, "delta": delta }),
        )
    }

    fn start_block(&mut self, kind: BlockKind, content_block: Value) -> Vec<SseEvent> {
        let mut events = self.message_start();
        events.extend(self.end_block());
        events.push(SseEvent::new(
            "content_block_start",
            json!({ "type": "content_block_start", "index": self.block_index, "content_block": content_block }),
        ));
        self.block = kind;
        events
    }

    fn end_block(&mut self) -> Vec<SseEvent> {
        if self.block == BlockKind::None {
            return Vec::new();
        }
        let events = vec![SseEvent::new(
            "content_block_stop",
            json!({ "type": "content_block_stop", "index": self.block_index }),
        )];
        self.block_index += 1;
        self.block = BlockKind::None;
        events
    }

    fn process_part(&mut self, part: &Value) -> Vec<SseEvent> {
        let signature = part
            .get("thoughtSignature")
            .or_else(|| part.get("thought_signature"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        if let Some(fc) = part.get("functionCall") {
            return self.function_call(fc, signature);
        }
        let Some(text) = part.get("text").and_then(Value::as_str) else {
            return Vec::new();
        };
        let thought = part.get("thought").and_then(Value::as_bool).unwrap_or(false);
        // 无签名分片累计到签名帧为止；已签名 part 不能再合并或改写。
        if let Some(previous) = self.replay_parts.last_mut().filter(|previous| {
            previous.get("text").is_some() && (previous["thought"] == true) == thought
                && previous.get("thoughtSignature").is_none()
        }) {
            let joined = format!("{}{}", previous["text"].as_str().unwrap_or_default(), text);
            previous["text"] = json!(joined);
            if let Some(sig) = &signature {
                previous["thoughtSignature"] = json!(sig);
            }
        } else if !text.is_empty() || signature.is_some() {
            let mut saved = json!({ "text": text });
            if thought {
                saved["thought"] = json!(true);
            }
            if let Some(sig) = &signature {
                saved["thoughtSignature"] = json!(sig);
            }
            self.replay_parts.push(saved);
        }
        if thought {
            self.thinking(text, signature)
        } else {
            self.text(text, signature)
        }
    }

    fn thinking(&mut self, text: &str, _signature: Option<String>) -> Vec<SseEvent> {
        if text.is_empty() {
            return Vec::new();
        }
        let mut events = Vec::new();
        if self.block != BlockKind::Thinking {
            events.extend(self.start_block(BlockKind::Thinking, json!({ "type": "thinking", "thinking": "", "signature": "" })));
        }
        self.saw_thinking = true;
        events.push(self.delta(json!({ "type": "thinking_delta", "thinking": text })));
        events
    }

    fn text(&mut self, text: &str, _signature: Option<String>) -> Vec<SseEvent> {
        if text.is_empty() {
            return Vec::new();
        }
        let mut events = Vec::new();
        if self.block != BlockKind::Text {
            events.extend(self.start_block(BlockKind::Text, json!({ "type": "text", "text": "" })));
        }
        self.has_text |= !text.trim().is_empty();
        events.push(self.delta(json!({ "type": "text_delta", "text": text })));
        events
    }

    fn function_call(&mut self, fc: &Value, signature: Option<String>) -> Vec<SseEvent> {
        let name = fc.get("name").and_then(Value::as_str).unwrap_or_default();
        if name.trim().is_empty() || fc.get("args").is_some_and(|args| !args.is_object()) {
            self.upstream_error = true;
            return Vec::new();
        }
        self.used_tool = true;
        let id = fc
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| {
                let hex = uuid::Uuid::new_v4().simple().to_string();
                format!("toolu_{}", &hex[..24])
            });
        let args = fc.get("args").cloned().unwrap_or_else(|| json!({}));
        let signature = signature.or_else(|| self.replay_parts.iter().rev()
            .find_map(|part| part.get("thoughtSignature").and_then(Value::as_str).map(str::to_string)));
        let mut saved = json!({ "functionCall": { "name": name, "args": args, "id": id } });
        if let Some(sig) = signature {
            saved["thoughtSignature"] = json!(sig);
        }
        self.replay_parts.push(saved);
        let mut events = self.start_block(
            BlockKind::Tool,
            json!({ "type": "tool_use", "id": id, "name": name, "input": {} }),
        );
        events.push(self.delta(json!({ "type": "input_json_delta", "partial_json": args.to_string() })));
        events.extend(self.end_block());
        events
    }

    pub fn request_id(&self) -> &str {
        &self.message_id
    }

    pub fn has_upstream_error(&self) -> bool {
        self.upstream_error
    }

    pub fn has_content(&self) -> bool {
        self.has_text || self.used_tool
    }

    /// 续跑段接在同一条消息后面：上一段的结束原因作废，等新一段自己给
    pub fn begin_continuation(&mut self) {
        self.completed_usage = self.total_usage();
        self.usage = Usage::default();
        self.saw_thinking = false;
        self.finish_reason = None;
        // 续跑改变了生成输入，不把两段回复的签名缓存为同一个原始前缀。
        self.signature_context = None;
    }

    /// 尚未向客户端发出任何内容块，且上游既未报错/拦截也不是 MAX_TOKENS 时，可安全重试空响应
    pub fn should_retry_empty(&self) -> bool {
        !self.started
            && !self.has_content()
            && !self.thinking_only()
            && !self.upstream_error
            && self.prompt_block.is_none()
            && self.finish_reason.as_deref() != Some(FINISH_MAX_TOKENS)
    }

    /// 空流重试前重置流状态并替换新一轮的签名上下文
    pub fn reset_for_empty_retry(&mut self, signature_context: Option<signatures::SignatureContext>) {
        self.usage = Usage::default();
        self.completed_usage = Usage::default();
        self.saw_thinking = false;
        self.finish_reason = None;
        self.prompt_block = None;
        self.upstream_error = false;
        self.shape = ResponseShape::default();
        self.empty_attempts.push(std::mem::take(&mut self.pre_content_frames));
        self.replay_parts.clear();
        self.signature_context = signature_context;
    }

    /// 只有明确正常结束的思考段才能续跑；截断、拦截和额度耗尽不能当成正常结束。
    pub fn thinking_only(&self) -> bool {
        (self.saw_thinking || self.usage.thinking > 0)
            && !self.has_content()
            && !self.upstream_error
            && self.prompt_block.is_none()
            && self.finish_reason.as_deref() == Some(FINISH_STOP)
    }

    pub fn thinking_tokens(&self) -> i64 {
        self.usage.thinking
    }

    /// 空流诊断：本次尝试出现内容前各帧的结构摘要
    pub fn empty_outline(&self) -> String {
        self.pre_content_frames.iter().map(outline).collect::<Vec<_>>().join(" | ")
    }

    pub fn log_outcome(&self, error: Option<&str>) {
        let usage = self.total_usage();
        let frames = (!self.has_content()).then(|| self.empty_outline());
        tracing::info!(
            request_id = %self.message_id, model = %self.model,
            candidate_tokens = usage.output, thinking_tokens = usage.thinking,
            finish_reason = ?self.finish_reason.as_deref().map(diagnostic_reason),
            prompt_block = ?self.prompt_block, shape = ?self.shape,
            has_content = self.has_content(), error, frames = frames.as_deref(),
            "Antigravity 生成结束"
        );
        if let Some(dump) = self.empty_dump.as_ref().filter(|_| !self.empty_attempts.is_empty()) {
            self.write_empty_dump(dump, error);
        }
    }

    fn write_empty_dump(&self, dump: &EmptyDump, error: Option<&str>) {
        use std::io::Write;
        let mut attempts = self.empty_attempts.clone();
        attempts.push(self.pre_content_frames.clone());
        let body = json!({
            "requestId": self.message_id, "model": self.model, "hasContent": self.has_content(),
            "error": error, "finishReason": self.finish_reason, "attempts": attempts,
            "request": &*dump.request,
        });
        let path = dump.dir.join(format!("empty-{}.json", self.message_id));
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let written = serde_json::to_vec(&body).map_err(std::io::Error::other)
            .and_then(|bytes| options.open(&path).and_then(|mut file| file.write_all(&bytes)));
        match written {
            Ok(()) => tracing::warn!(request_id = %self.message_id, path = %path.display(),
                "Antigravity 空流请求已转储（含会话内容），定位完删除诊断目录"),
            Err(e) => tracing::warn!(request_id = %self.message_id, "Antigravity 空流转储失败: {e}"),
        }
    }

    /// 没有有效成果或缺少上游终止事件时，不伪造可续写的正常消息。
    pub fn finish(&mut self) -> Result<Vec<SseEvent>, &'static str> {
        if self.upstream_error {
            return Err("上游返回生成错误");
        }
        if self.prompt_block.is_some() {
            return Err("上游拦截了生成请求");
        }
        if self.finish_reason.is_none() {
            return Err("上游缺少生成结束标记，响应可能已截断");
        }
        if !matches!(self.finish_reason.as_deref(), Some(FINISH_STOP | FINISH_MAX_TOKENS)) {
            return Err("上游未正常结束生成，响应可能不完整");
        }
        if !self.has_content() {
            if self.finish_reason.as_deref() == Some(FINISH_MAX_TOKENS) {
                return Err("思考耗尽输出上限，未生成正文或工具调用");
            }
            return Err(EMPTY_RESPONSE_ERROR);
        }
        let mut events = self.message_start();
        if let Some(context) = self.signature_context.take() {
            context.remember(&self.replay_parts);
        }
        events.extend(self.end_block());
        let stop_reason = if self.used_tool {
            STOP_TOOL_USE
        } else if self.finish_reason.as_deref() == Some(FINISH_MAX_TOKENS) {
            STOP_MAX_TOKENS
        } else {
            STOP_END_TURN
        };
        events.push(SseEvent::new(
            "message_delta",
            json!({
                "type": "message_delta",
                "delta": { "stop_reason": stop_reason, "stop_sequence": null },
                "usage": self.usage_json(),
            }),
        ));
        events.push(SseEvent::new("message_stop", json!({ "type": "message_stop" })));
        Ok(events)
    }
}

/// 把 SSE 事件折叠成非流式的 Anthropic 消息
pub fn aggregate(events: &[SseEvent]) -> Value {
    let mut message = json!({});
    let mut blocks: Vec<Value> = Vec::new();
    let mut partial_json: Vec<String> = Vec::new();
    for e in events {
        let d = &e.data;
        match e.event.as_str() {
            "message_start" => message = d["message"].clone(),
            "content_block_start" => {
                blocks.push(d["content_block"].clone());
                partial_json.push(String::new());
            }
            "content_block_delta" => {
                let (Some(block), Some(json_buf)) = (blocks.last_mut(), partial_json.last_mut()) else {
                    continue;
                };
                let delta = &d["delta"];
                let append = |block: &mut Value, key: &str, piece: &Value| {
                    let cur = block[key].as_str().unwrap_or_default().to_string();
                    block[key] = json!(cur + piece.as_str().unwrap_or_default());
                };
                match delta["type"].as_str().unwrap_or_default() {
                    "text_delta" => append(block, "text", &delta["text"]),
                    "thinking_delta" => append(block, "thinking", &delta["thinking"]),
                    "signature_delta" => block["signature"] = delta["signature"].clone(),
                    "input_json_delta" => json_buf.push_str(delta["partial_json"].as_str().unwrap_or_default()),
                    _ => {}
                }
            }
            "content_block_stop" => {
                if let (Some(block), Some(json_buf)) = (blocks.last_mut(), partial_json.last())
                    && block["type"] == "tool_use" && !json_buf.is_empty() {
                        block["input"] = serde_json::from_str(json_buf).unwrap_or_else(|_| json!({}));
                    }
            }
            "message_delta" => {
                message["stop_reason"] = d["delta"]["stop_reason"].clone();
                message["usage"] = d["usage"].clone();
            }
            _ => {}
        }
    }
    message["content"] = Value::Array(blocks);
    message
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::client::QuotaPool;

    fn run(chunks: &[Value]) -> (Vec<SseEvent>, Value) {
        let mut st = StreamState::new("claude-opus-4-6");
        let mut events = Vec::new();
        for c in chunks {
            events.extend(st.process(c));
        }
        events.extend(st.finish().unwrap());
        let msg = aggregate(&events);
        (events, msg)
    }

    #[test]
    fn decoder_splits_lines_across_chunks() {
        let mut d = SseDecoder::default();
        assert!(d.feed(b"data: {\"a\":").unwrap().is_empty());
        let out = d.feed(b"1}\n\ndata: [DONE]\ndata: {\"b\":2}").unwrap();
        assert_eq!(out, vec![json!({ "a": 1 })]);
        assert_eq!(d.finish().unwrap(), Some(json!({ "b": 2 })));
    }

    #[test]
    fn maps_thinking_text_and_usage() {
        let (events, msg) = run(&[
            json!({ "response": { "candidates": [{ "content": { "parts": [
                { "text": "hmm", "thought": true },
                { "text": "", "thought": true, "thoughtSignature": "sig-abcdefghijk" }
            ]}}]}}),
            json!({ "response": {
                "candidates": [{ "content": { "parts": [{ "text": "Hello" }] }, "finishReason": "STOP" }],
                "usageMetadata": { "promptTokenCount": 100, "candidatesTokenCount": 7, "thoughtsTokenCount": 3, "cachedContentTokenCount": 40 }
            }}),
        ]);
        assert_eq!(events[0].event, "message_start");
        assert_eq!(events.last().unwrap().event, "message_stop");
        let content = msg["content"].as_array().unwrap();
        assert_eq!(content.len(), 2);
        assert_eq!(content[0], json!({ "type": "thinking", "thinking": "hmm", "signature": "" }));
        assert!(!events.iter().any(|event| event.data["delta"]["type"] == "signature_delta"));
        assert_eq!(content[1], json!({ "type": "text", "text": "Hello" }));
        assert_eq!(msg["stop_reason"], "end_turn");
        assert_eq!(msg["usage"]["input_tokens"], 60);
        assert_eq!(msg["usage"]["cache_read_input_tokens"], 40);
        assert_eq!(msg["usage"]["output_tokens"], 10);
    }

    #[test]
    fn maps_function_call_and_remembers_signature() {
        let (_, msg) = run(&[json!({ "response": { "candidates": [{ "content": { "parts": [
            { "functionCall": { "name": "read", "args": { "p": "a" }, "id": "call_9" }, "thoughtSignature": "sig-tool-0123456" }
        ]}, "finishReason": "STOP" }]}})]);
        let block = &msg["content"][0];
        assert_eq!(block["type"], "tool_use");
        assert_eq!(block["id"], "call_9");
        assert_eq!(block["input"], json!({ "p": "a" }));
        assert_eq!(msg["stop_reason"], "tool_use");
        assert!(block.get("signature").is_none());
        assert!(block.get("thoughtSignature").is_none());
    }

    #[test]
    fn signed_text_gets_signature_carrier_and_keeps_max_tokens() {
        let (_, msg) = run(&[json!({ "response": { "candidates": [{ "content": { "parts": [
            { "text": "answer", "thoughtSignature": "sig-text-0123456" }
        ]}, "finishReason": "MAX_TOKENS" }]}})]);
        assert_eq!(msg["content"], json!([{ "type": "text", "text": "answer" }]));
        assert_eq!(msg["stop_reason"], "max_tokens");
    }

    #[test]
    fn trailing_signature_after_text_does_not_end_with_empty_thinking() {
        let (_, msg) = run(&[json!({ "response": { "candidates": [{ "content": { "parts": [
            { "text": "answer" },
            { "text": "", "thoughtSignature": "sig-trailing-0123456" }
        ]}, "finishReason": "STOP" }]}})]);
        let content = msg["content"].as_array().unwrap();
        assert_eq!(content.len(), 1);
        assert_eq!(content[0], json!({ "type": "text", "text": "answer" }));
        assert_eq!(msg["stop_reason"], "end_turn");
    }

    #[test]
    fn trailing_signature_before_tool_call_is_kept() {
        let (_, msg) = run(&[json!({ "response": { "candidates": [{ "content": { "parts": [
            { "text": "answer" },
            { "text": "", "thoughtSignature": "sig-trailing-0123456" },
            { "functionCall": { "name": "read", "args": {}, "id": "call_trailing" } }
        ]}, "finishReason": "STOP" }]}})]);
        let types: Vec<_> = msg["content"].as_array().unwrap().iter().map(|b| b["type"].clone()).collect();
        assert_eq!(types, [json!("text"), json!("tool_use")]);
    }

    #[test]
    fn empty_and_thinking_only_responses_fail_instead_of_continuing() {
        for parts in [json!([]), json!([{ "text": "hmm", "thought": true }]), json!([{ "text": "   " }])] {
            let mut st = StreamState::new("gemini-4-argon-high");
            st.process(&json!({ "candidates": [{ "content": { "parts": parts }, "finishReason": "MAX_TOKENS" }],
                "usageMetadata": { "thoughtsTokenCount": 65535 } }));
            assert!(st.finish().is_err());
        }
    }

    #[test]
    fn missing_terminal_and_upstream_error_are_not_success() {
        let mut st = StreamState::new("gemini-3.8-flash-high");
        st.process(&json!({ "candidates": [{ "content": { "parts": [{ "text": "partial" }] } }] }));
        assert!(st.finish().is_err());
        st.process(&json!({ "error": { "message": "upstream secret detail" } }));
        assert!(st.finish().is_err());
    }

    #[test]
    fn split_usage_preserves_thinking_and_candidate_counts() {
        let (_, msg) = run(&[
            json!({ "usageMetadata": { "promptTokenCount": 100, "thoughtsTokenCount": 30 } }),
            json!({ "usageMetadata": { "candidatesTokenCount": 7 }, "candidates": [{
                "content": { "parts": [{ "text": "answer" }] }, "finishReason": "STOP" }] }),
        ]);
        assert_eq!(msg["usage"]["output_tokens"], 37);
        assert_eq!(msg["usage"]["input_tokens"], 100);
        assert_eq!(msg["usage"]["output_tokens_details"]["thinking_tokens"], 30);
    }

    #[test]
    fn decoder_distinguishes_non_sse_empty_and_valid_streams() {
        for body in [b"{\"error\":\"secret\"}".as_slice(), b"<html>secret</html>\n"] {
            let mut decoder = SseDecoder::default();
            assert!(decoder.feed(body).unwrap().is_empty());
            assert_eq!(decoder.finish(), Err(INVALID_STREAM_ERROR));
            assert_eq!(decoder.bytes, body.len());
            assert_eq!(decoder.json_frames, 0);
            assert!(decoder.non_data_lines > 0);
        }
        let mut decoder = SseDecoder::default();
        decoder.feed(b": keepalive\n\n").unwrap();
        assert_eq!(decoder.finish(), Ok(None));
        assert_eq!(decoder.non_data_lines, 0);
        let mut decoder = SseDecoder::default();
        decoder.feed(b"event: message\nid: 1\nretry: 100\ndata: {\"candidates\":[]}").unwrap();
        assert!(decoder.finish().unwrap().is_some());
        assert_eq!(decoder.json_frames, 1);
        assert_eq!(decoder.data_lines, 1);
    }

    #[test]
    fn blocked_and_truncated_responses_are_distinct_and_never_continue() {
        let mut blocked = StreamState::new("model");
        blocked.process(&json!({ "promptFeedback": { "blockReason": "SAFETY", "blockReasonMessage": "secret" } }));
        assert_eq!(blocked.finish().unwrap_err(), "上游拦截了生成请求");
        assert_eq!(blocked.prompt_block, Some("SAFETY"));
        assert!(!blocked.thinking_only());
        for reason in [None, Some("SAFETY"), Some("MAX_TOKENS"), Some("untrusted secret")] {
            let mut state = StreamState::new("model");
            let mut candidate = json!({ "content": { "parts": [{ "thought": true, "text": "secret" }] } });
            if let Some(reason) = reason { candidate["finishReason"] = json!(reason); }
            state.process(&json!({ "candidates": [candidate] }));
            assert!(!state.thinking_only());
            assert!(state.finish().is_err());
        }
        assert_eq!(diagnostic_reason("untrusted secret"), "OTHER");
    }

    #[test]
    fn continuation_usage_accumulates_without_recounting_partial_frames() {
        let mut state = StreamState::new("model");
        state.process(&json!({ "candidates": [{ "finishReason": "STOP" }],
            "usageMetadata": { "promptTokenCount": 100, "cachedContentTokenCount": 40, "thoughtsTokenCount": 30 } }));
        assert!(state.thinking_only());
        state.begin_continuation();
        // 新段尚未输出不能借用上一段的思考状态再续跑。
        state.process(&json!({ "candidates": [{ "finishReason": "STOP" }] }));
        assert!(!state.thinking_only());
        state.process(&json!({ "usageMetadata": { "promptTokenCount": 100, "thoughtsTokenCount": 5 } }));
        state.process(&json!({ "usageMetadata": { "thoughtsTokenCount": 8 } }));
        state.process(&json!({ "candidates": [{ "content": { "parts": [{ "text": "answer" }] }, "finishReason": "STOP" }],
            "usageMetadata": { "candidatesTokenCount": 7, "cachedContentTokenCount": 50 } }));
        let usage = state.usage_json();
        assert_eq!(usage["input_tokens"], 110);
        assert_eq!(usage["cache_read_input_tokens"], 90);
        assert_eq!(usage["output_tokens"], 45);
        assert_eq!(usage["output_tokens_details"]["thinking_tokens"], 38);
    }

    #[test]
    fn malformed_sse_is_reported() {
        let mut decoder = SseDecoder::default();
        assert!(decoder.feed(b"data: {broken}\n").is_err());
    }

    #[test]
    fn private_signatures_roundtrip_thinking_text_and_parallel_tools() {
        use crate::anthropic::types::MessagesRequest;
        use super::super::converter;

        for model in ["claude-opus-5-5-high", "gemini-4-carbon-high"] {
            let body = json!({
                "model": model, "max_tokens": 128000, "thinking": { "type": "adaptive" },
                "metadata": { "user_id": format!("user_test_session_roundtrip-{model}") },
                "messages": [{ "role": "user", "content": "read two files" }],
            });
            let request: MessagesRequest = serde_json::from_value(body.clone()).unwrap();
            let mut initial = converter::convert(&request, &body);
            let context = signatures::prepare(&mut initial.envelope, &initial.model, 41, QuotaPool::Ccpa, initial.session_key.as_deref());
            let mut st = StreamState::new(model).with_signature_context(context);
            let mut events = Vec::new();
            for part in [
                json!({ "text": "think", "thought": true }),
                json!({ "text": "ing", "thought": true, "thoughtSignature": "sig-private-thinking" }),
                json!({ "text": "read " }),
                json!({ "text": "files", "thoughtSignature": "sig-private-text" }),
                json!({ "functionCall": { "name": "read", "args": { "p": "a" }, "id": format!("call-a-{model}") },
                    "thoughtSignature": "sig-private-tool-a" }),
                json!({ "functionCall": { "name": "read", "args": { "p": "b" }, "id": format!("call-b-{model}") },
                    "thoughtSignature": "sig-private-tool-b" }),
            ] {
                events.extend(st.process(&json!({ "candidates": [{ "content": { "parts": [part] } }] })));
            }
            events.extend(st.process(&json!({ "candidates": [{ "finishReason": "STOP" }] })));
            events.extend(st.finish().unwrap());
            let response = aggregate(&events);
            assert!(!serde_json::to_string(&events.iter().map(|event| &event.data).collect::<Vec<_>>()).unwrap().contains("sig-private"));
            assert_eq!(response["content"][0]["thinking"], "thinking");
            assert_eq!(response["content"][1]["text"], "read files");

            // Magpie 转到别的上游再回来时可剥掉无签名 thinking；正文和工具调用仍可定位回复。
            let public: Vec<Value> = response["content"].as_array().unwrap().iter()
                .filter(|block| block["type"] != "thinking").cloned().collect();
            let mut next_body = body.clone();
            next_body["messages"].as_array_mut().unwrap().extend([
                json!({ "role": "assistant", "content": public }),
                json!({ "role": "user", "content": [
                    { "type": "tool_result", "tool_use_id": format!("call-a-{model}"), "content": "a" },
                    { "type": "tool_result", "tool_use_id": format!("call-b-{model}"), "content": "b" }
                ] }),
            ]);
            let next_request: MessagesRequest = serde_json::from_value(next_body.clone()).unwrap();
            let mut next = converter::convert(&next_request, &next_body);
            let next_context = signatures::prepare(&mut next.envelope, &next.model, 41, QuotaPool::Ccpa, next.session_key.as_deref());
            let restored = &next.envelope["request"]["contents"][1]["parts"];
            assert_eq!(restored[0]["thoughtSignature"], "sig-private-thinking");
            assert_eq!(restored[1]["thoughtSignature"], "sig-private-text");
            assert_eq!(restored[2]["thoughtSignature"], "sig-private-tool-a");
            assert_eq!(restored[3]["thoughtSignature"], "sig-private-tool-b");
            assert_eq!(next.envelope["request"]["contents"][2]["parts"].as_array().unwrap().len(), 2);

            // 继续第二次工具循环，验证签名恢复后的前缀仍然稳定。
            let mut next_st = StreamState::new(model).with_signature_context(next_context);
            let mut second_events = next_st.process(&json!({ "candidates": [{ "content": { "parts": [
                { "functionCall": { "name": "read", "args": { "p": "c" }, "id": format!("call-c-{model}") },
                    "thoughtSignature": "sig-private-tool-c" }
            ] }, "finishReason": "STOP" }] }));
            second_events.extend(next_st.finish().unwrap());
            next_body["messages"].as_array_mut().unwrap().push(json!({ "role": "assistant", "content": aggregate(&second_events)["content"] }));
            let final_request: MessagesRequest = serde_json::from_value(next_body.clone()).unwrap();
            let mut final_out = converter::convert(&final_request, &next_body);
            signatures::prepare(&mut final_out.envelope, &final_out.model, 41, QuotaPool::Ccpa, final_out.session_key.as_deref());
            let last = final_out.envelope["request"]["contents"].as_array().unwrap().last().unwrap();
            assert_eq!(last["parts"][0]["thoughtSignature"], "sig-private-tool-c");
        }
    }

    #[test]
    fn private_text_signature_and_failed_reply_are_not_exposed() {
        let mut envelope = json!({ "request": { "contents": [{ "role": "user", "parts": [{ "text": "text-only-test" }] }] } });
        let context = signatures::prepare(&mut envelope, "model", 51, QuotaPool::Ccpa, Some("meta:text-only-test"));
        let mut st = StreamState::new("model").with_signature_context(context);
        let mut events = st.process(&json!({ "candidates": [{ "content": { "parts": [
            { "text": "answer", "thoughtSignature": "sig-private-plain-text" }
        ] }, "finishReason": "STOP" }] }));
        events.extend(st.finish().unwrap());
        assert_eq!(aggregate(&events)["content"], json!([{ "type": "text", "text": "answer" }]));
        envelope["request"]["contents"].as_array_mut().unwrap().push(json!({ "role": "model", "parts": [{ "text": "answer" }] }));
        signatures::prepare(&mut envelope, "model", 51, QuotaPool::Ccpa, Some("meta:text-only-test"));
        assert_eq!(envelope["request"]["contents"][1]["parts"][0]["thoughtSignature"], "sig-private-plain-text");

        for continuation in [false, true] {
            let session = format!("meta:failed-reply-{continuation}");
            let mut envelope = json!({ "request": { "contents": [{ "role": "user", "parts": [{ "text": "failed" }] }] } });
            let context = signatures::prepare(&mut envelope, "model", 52, QuotaPool::Ccpa, Some(&session));
            let mut st = StreamState::new("model").with_signature_context(context);
            st.process(&json!({ "candidates": [{ "content": { "parts": [{ "text": "partial", "thoughtSignature": "sig-private-failed" }] } }] }));
            if continuation {
                st.begin_continuation();
                st.process(&json!({ "candidates": [{ "finishReason": "STOP" }] }));
                assert!(st.finish().is_ok());
            } else {
                assert!(st.finish().is_err());
            }
            envelope["request"]["contents"].as_array_mut().unwrap().push(json!({ "role": "model", "parts": [{ "text": "partial" }] }));
            signatures::prepare(&mut envelope, "model", 52, QuotaPool::Ccpa, Some(&session));
            assert!(envelope["request"]["contents"][1]["parts"][0].get("thoughtSignature").is_none());
        }
    }

    #[test]
    fn private_replay_preserves_separately_signed_parts_and_text_whitespace() {
        use crate::anthropic::types::MessagesRequest;
        use super::super::converter;

        // Claude 上游只认一个 thinking 块：两个独立签名的 thought 回放前合并，保留最后签名；
        // 文本分片和签名载体原样保留。
        for (case, model, parts, expected) in [
            ("separate-signatures-claude", "claude-opus-5-5-high", vec![
                json!({ "text": "a", "thought": true, "thoughtSignature": "sig-private-thought-a" }),
                json!({ "text": "b", "thought": true, "thoughtSignature": "sig-private-thought-b" }),
                json!({ "text": "answer ", "thoughtSignature": "sig-private-text-a" }),
                json!({ "text": "here", "thoughtSignature": "sig-private-text-b" }),
            ], vec![
                json!({ "text": "ab", "thought": true, "thoughtSignature": "sig-private-thought-b" }),
                json!({ "text": "answer ", "thoughtSignature": "sig-private-text-a" }),
                json!({ "text": "here", "thoughtSignature": "sig-private-text-b" }),
            ]),
            ("separate-signatures-gemini", "gemini-4-carbon-high", vec![
                json!({ "text": "a", "thought": true, "thoughtSignature": "sig-private-thought-a" }),
                json!({ "text": "b", "thought": true, "thoughtSignature": "sig-private-thought-b" }),
                json!({ "text": "answer ", "thoughtSignature": "sig-private-text-a" }),
                json!({ "text": "here", "thoughtSignature": "sig-private-text-b" }),
            ], vec![
                json!({ "text": "a", "thought": true, "thoughtSignature": "sig-private-thought-a" }),
                json!({ "text": "b", "thought": true, "thoughtSignature": "sig-private-thought-b" }),
                json!({ "text": "answer ", "thoughtSignature": "sig-private-text-a" }),
                json!({ "text": "here", "thoughtSignature": "sig-private-text-b" }),
            ]),
            ("whitespace-between-blocks", "claude-opus-5-5-high", vec![
                json!({ "text": "a ", "thoughtSignature": "sig-private-text-before" }),
                json!({ "text": "hmm", "thought": true, "thoughtSignature": "sig-private-middle-thought" }),
                json!({ "text": " b", "thoughtSignature": "sig-private-text-after" }),
            ], vec![
                json!({ "text": "hmm", "thought": true, "thoughtSignature": "sig-private-middle-thought" }),
                json!({ "text": "a ", "thoughtSignature": "sig-private-text-before" }),
                json!({ "text": " b", "thoughtSignature": "sig-private-text-after" }),
            ]),
        ] {
            let mut body = json!({
                "model": model, "max_tokens": 128000, "thinking": { "type": "adaptive" },
                "metadata": { "user_id": format!("user_test_session_{case}") },
                "messages": [{ "role": "user", "content": case }],
            });
            let request: MessagesRequest = serde_json::from_value(body.clone()).unwrap();
            let mut initial = converter::convert(&request, &body);
            let context = signatures::prepare(&mut initial.envelope, &initial.model, 71, QuotaPool::Ccpa, initial.session_key.as_deref());
            let mut st = StreamState::new(model).with_signature_context(context);
            let mut events = st.process(&json!({ "candidates": [{ "content": { "parts": parts }, "finishReason": "STOP" }] }));
            events.extend(st.finish().unwrap());
            body["messages"].as_array_mut().unwrap().push(json!({ "role": "assistant", "content": aggregate(&events)["content"] }));
            let request: MessagesRequest = serde_json::from_value(body.clone()).unwrap();
            let mut next = converter::convert(&request, &body);
            signatures::prepare(&mut next.envelope, &next.model, 71, QuotaPool::Ccpa, next.session_key.as_deref());
            assert_eq!(next.envelope["request"]["contents"][1]["parts"], json!(expected), "{case}");
        }
    }

    #[test]
    fn defers_message_start_and_marks_unstarted_empty_retryable() {
        let mut st = StreamState::new("gemini-4-hydrogen");
        assert!(st.process(&json!({ "usageMetadata": { "promptTokenCount": 50 } })).is_empty());
        assert!(st.should_retry_empty());

        st.reset_for_empty_retry(None);
        assert!(st.should_retry_empty());

        let events = st.process(&json!({ "candidates": [{ "content": { "parts": [{ "text": "ok" }] }, "finishReason": "STOP" }] }));
        assert_eq!(events[0].event, "message_start");
        assert!(!st.should_retry_empty());

        let mut blocked = StreamState::new("gemini-4-hydrogen");
        assert!(blocked.process(&json!({ "promptFeedback": { "blockReason": "SAFETY" } })).is_empty());
        assert!(!blocked.should_retry_empty());

        let mut max_tokens = StreamState::new("gemini-4-hydrogen");
        assert!(max_tokens.process(&json!({ "candidates": [{ "finishReason": "MAX_TOKENS" }] })).is_empty());
        assert!(!max_tokens.should_retry_empty());
    }

    /// 空流诊断摘要保留结构与数字，不带出任何字符串原文；出现内容后不再采集，重试时清空
    #[test]
    fn empty_outline_keeps_structure_without_text() {
        let mut st = StreamState::new("gemini-4-hydrogen");
        st.process(&json!({ "response": { "candidates": [{ "content": { "role": "model",
            "parts": [{ "text": "", "thoughtSignature": "secret-signature" }] } }],
            "usageMetadata": { "promptTokenCount": 42 } } }));
        let outline = st.empty_outline();
        assert!(outline.contains("thoughtSignature:str(16)") && outline.contains("promptTokenCount:42"), "{outline}");
        assert!(!outline.contains("secret") && !outline.contains("model\""), "{outline}");
        st.process(&json!({ "candidates": [{ "content": { "parts": [{ "text": "answer" }] } }] }));
        st.process(&json!({ "candidates": [{ "content": { "parts": [{ "text": "more" }] }, "finishReason": "STOP" }] }));
        assert_eq!(st.empty_outline().matches(" | ").count(), 1, "出现正文后不再采集");
        st.reset_for_empty_retry(None);
        assert!(st.empty_outline().is_empty());
    }

    /// 只有开启转储且确实发生过空流时才写文件
    #[test]
    fn empty_dump_only_written_when_enabled_and_stream_was_empty() {
        let dir = std::env::temp_dir().join(format!("ag-empty-dump-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let empty = json!({ "candidates": [{ "content": { "parts": [{ "text": "" }] } }] });
        let answer = json!({ "candidates": [{ "content": { "parts": [{ "text": "ok" }] }, "finishReason": "STOP" }] });
        let dump = || Some(EmptyDump::new(dir.clone(), Arc::new(json!({ "model": "m" }))));

        // 开启但没有空流：不写
        let mut normal = StreamState::new("gemini-4-hydrogen").with_empty_dump(dump());
        normal.process(&answer);
        normal.log_outcome(None);
        // 有空流但未开启：不写
        let mut disabled = StreamState::new("gemini-4-hydrogen");
        disabled.process(&empty);
        disabled.reset_for_empty_retry(None);
        disabled.process(&answer);
        disabled.log_outcome(None);
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
        // 开启且有空流：写一份
        let mut dumped = StreamState::new("gemini-4-hydrogen").with_empty_dump(dump());
        dumped.process(&empty);
        dumped.reset_for_empty_retry(None);
        dumped.process(&answer);
        dumped.log_outcome(None);
        let files: Vec<_> = std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().path()).collect();
        assert_eq!(files.len(), 1);
        assert!(files[0].file_name().unwrap().to_string_lossy().contains(dumped.request_id()));

        let trash = std::path::PathBuf::from(std::env::var_os("HOME").unwrap()).join(".Trash");
        std::fs::rename(&dir, trash.join(dir.file_name().unwrap())).unwrap();
    }
}
