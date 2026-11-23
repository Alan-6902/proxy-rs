//! 签名只留在反代内部：按会话、实际模型、账号、额度池和完整历史前缀恢复。
//!
//! 客户端可丢弃无签名的 thinking；缓存仍通过正文和工具调用定位原回复。
//! 不凭首条用户文本推断会话，不向别的账号、额度池或模型回放签名（两池后端不保证认对方的签名）。

use std::collections::HashMap;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::client::QuotaPool;
use super::models;

const MAX_ENTRIES: usize = 2000;
const MAX_CACHE_BYTES: usize = 32 * 1024 * 1024;
const TTL: Duration = Duration::from_secs(24 * 60 * 60);

struct CachedReply {
    parts: Vec<Value>,
    at: Instant,
    bytes: usize,
}

#[derive(Default)]
struct ReplayCache {
    entries: HashMap<String, CachedReply>,
    bytes: usize,
}

impl ReplayCache {
    fn insert(&mut self, key: String, parts: Vec<Value>) {
        let bytes = serde_json::to_vec(&parts).map_or(MAX_CACHE_BYTES + 1, |v| v.len());
        if bytes > MAX_CACHE_BYTES {
            return;
        }
        self.entries.retain(|_, entry| entry.at.elapsed() < TTL);
        if let Some(old) = self.entries.remove(&key) {
            self.bytes = self.bytes.saturating_sub(old.bytes);
        }
        self.bytes = self.entries.values().map(|entry| entry.bytes).sum();
        while self.entries.len() >= MAX_ENTRIES || self.bytes + bytes > MAX_CACHE_BYTES {
            let Some(oldest) = self.entries.iter().min_by_key(|(_, entry)| entry.at).map(|(key, _)| key.clone()) else {
                break;
            };
            if let Some(old) = self.entries.remove(&oldest) {
                self.bytes -= old.bytes;
            }
        }
        self.bytes += bytes;
        self.entries.insert(key, CachedReply { parts, at: Instant::now(), bytes });
    }

    fn get(&self, key: &str) -> Option<Vec<Value>> {
        self.entries.get(key).filter(|entry| entry.at.elapsed() < TTL).map(|entry| entry.parts.clone())
    }
}

fn cache() -> &'static Mutex<ReplayCache> {
    static CACHE: OnceLock<Mutex<ReplayCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(ReplayCache::default()))
}

/// 已选定账号的请求前缀；生成成功后才存对应回复，失败和续跑不存。
#[derive(Clone)]
pub struct SignatureContext {
    prefix: Sha256,
}

/// 普通内容用于找回回复；完整内容用于校验历史前缀（包含已恢复的签名）。
fn normalized_content(content: &Value, public: bool) -> Value {
    if !public {
        return json!({ "role": content["role"], "parts": content["parts"] });
    }
    let mut parts: Vec<Value> = Vec::new();
    let mut text_run = String::new();
    let flush_text = |parts: &mut Vec<Value>, text_run: &mut String| {
        // SSE 的同类分片先合并；converter 会对每个客户端文本块 trim。
        let run = std::mem::take(text_run);
        let text = run.trim();
        if text.is_empty() {
            return;
        }
        if let Some(last) = parts.last_mut().filter(|last| last.get("text").is_some()) {
            last["text"] = json!(format!("{}{}", last["text"].as_str().unwrap_or_default(), text));
        } else {
            parts.push(json!({ "text": text }));
        }
    };
    for part in content["parts"].as_array().into_iter().flatten() {
        if part["thought"] == true {
            // thinking 即使不回传，也曾把客户端文本分成两个独立块。
            flush_text(&mut parts, &mut text_run);
        } else if let Some(text) = part.get("text").and_then(Value::as_str) {
            text_run.push_str(text);
        } else {
            flush_text(&mut parts, &mut text_run);
            let mut part = part.clone();
            if let Some(object) = part.as_object_mut() {
                object.remove("thoughtSignature");
                object.remove("thought_signature");
            }
            parts.push(part);
        }
    }
    flush_text(&mut parts, &mut text_run);
    json!({ "role": content["role"], "parts": parts })
}

fn update_prefix(prefix: &mut Sha256, value: &Value) {
    let bytes = serde_json::to_vec(value).expect("JSON value can be serialized");
    prefix.update((bytes.len() as u64).to_be_bytes());
    prefix.update(bytes);
}

impl SignatureContext {
    fn key(&self, content: &Value) -> String {
        let mut prefix = self.prefix.clone();
        update_prefix(&mut prefix, &normalized_content(content, true));
        hex::encode(prefix.finalize())
    }

    pub fn remember(&self, parts: &[Value]) {
        if !parts.iter().any(|part| part.get("thoughtSignature").is_some()) {
            return;
        }
        let content = json!({ "role": "model", "parts": parts });
        cache().lock().insert(self.key(&content), parts.to_vec());
    }
}

fn discard_thinking(parts: &mut Vec<Value>) {
    parts.retain(|part| part["thought"] != true);
    for part in parts {
        let is_tool = part.get("functionCall").is_some();
        if let Some(object) = part.as_object_mut() {
            object.remove("thoughtSignature");
            object.remove("thought_signature");
            if is_tool {
                object.insert("thoughtSignature".into(), json!(super::consts::PLACEHOLDER_THOUGHT_SIGNATURE));
            }
        }
    }
}

/// Claude 上游对一条回复只认一个 thinking 块；流式分片可能被多帧签名切成多个块，
/// 回放前合并成「全部思考文本 + 最后一个真实签名」，否则上游会说第二个块缺 signature。
fn merge_claude_thoughts(parts: &mut Vec<Value>) {
    let mut thought_text = String::new();
    let mut signature: Option<String> = None;
    let mut tail = Vec::with_capacity(parts.len());
    for part in parts.drain(..) {
        if part["thought"] != true {
            tail.push(part);
            continue;
        }
        if let Some(text) = part.get("text").and_then(Value::as_str) {
            thought_text.push_str(text);
        }
        if let Some(sig) = part.get("thoughtSignature").and_then(Value::as_str).filter(|sig| !sig.is_empty()) {
            signature = Some(sig.to_string());
        }
    }
    if let Some(sig) = signature {
        parts.push(json!({ "text": thought_text, "thought": true, "thoughtSignature": sig }));
    }
    parts.extend(tail);
}

fn prepare_inner(
    envelope: &mut Value, model: &str, account_id: i64, pool: QuotaPool, session_key: Option<&str>, recover: bool,
) -> Option<SignatureContext> {
    // 首条文本哈希不能区分同样开场的两个会话，不能拿它恢复签名。
    let session = session_key.filter(|key| key.starts_with("meta:"))?;
    let mut prefix = Sha256::new();
    update_prefix(&mut prefix, &json!({
        "session": session, "model": model, "account": account_id, "pool": pool.key(),
        "system": envelope["request"]["systemInstruction"],
        "tools": envelope["request"]["tools"],
    }));
    let contents = envelope["request"]["contents"].as_array_mut()?;
    let is_claude = models::is_claude(model);
    for content in contents.iter_mut() {
        if content["role"] == "model" {
            let context = SignatureContext { prefix: prefix.clone() };
            let key = context.key(content);
            let cached = cache().lock().get(&key);
            let was_cached = cached.is_some();
            if let Some(parts) = cached { content["parts"] = json!(parts); }
            if let Some(parts) = content["parts"].as_array_mut() {
                if recover {
                    discard_thinking(parts);
                } else if is_claude {
                    merge_claude_thoughts(parts);
                }
            }
            if recover && was_cached {
                // 修复本次命中的缓存，后续请求不能再把同一份坏历史放回来。
                let mut cache = cache().lock();
                if let Some(old) = cache.entries.remove(&key) { cache.bytes -= old.bytes; }
                if let Some(parts) = content["parts"].as_array() {
                    cache.insert(key, parts.clone());
                }
            }
            if recover && content["parts"].as_array().is_some_and(Vec::is_empty) { continue; }
        }
        update_prefix(&mut prefix, &normalized_content(content, false));
    }
    if recover {
        contents.retain(|content| content["role"] != "model"
            || !content["parts"].as_array().is_some_and(Vec::is_empty));
    }
    Some(SignatureContext { prefix })
}

/// 上游明确拒绝历史思考签名后，保留正文和工具，重建实际请求前缀并修复命中的缓存。
pub fn prepare_without_thinking(
    envelope: &mut Value, model: &str, account_id: i64, pool: QuotaPool, session_key: Option<&str>,
) -> Option<SignatureContext> {
    let context = prepare_inner(envelope, model, account_id, pool, session_key, true);
    if context.is_none()
        && let Some(contents) = envelope["request"]["contents"].as_array_mut()
    {
        for content in contents.iter_mut().filter(|content| content["role"] == "model") {
            if let Some(parts) = content["parts"].as_array_mut() { discard_thinking(parts); }
        }
        contents.retain(|content| content["role"] != "model"
            || !content["parts"].as_array().is_some_and(Vec::is_empty));
    }
    context
}

/// 在选号、选池之后，发送之前恢复本账号在该池的历史；缓存未命中保持调用方原有降级行为。
pub fn prepare(
    envelope: &mut Value, model: &str, account_id: i64, pool: QuotaPool, session_key: Option<&str>,
) -> Option<SignatureContext> {
    prepare_inner(envelope, model, account_id, pool, session_key, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn envelope(prompt: &str) -> Value {
        json!({ "request": { "contents": [{ "role": "user", "parts": [{ "text": prompt }] }] } })
    }

    fn reply() -> Vec<Value> {
        vec![
            json!({ "text": "thinking", "thought": true, "thoughtSignature": "private-thought" }),
            json!({ "text": "answer", "thoughtSignature": "private-text" }),
            json!({ "functionCall": { "name": "read", "args": {}, "id": "call-1" }, "thoughtSignature": "private-tool" }),
        ]
    }

    #[test]
    fn restores_reply_only_for_same_account_pool_model_session_and_prefix() {
        let mut initial = envelope("signature-scope-test");
        let context = prepare(&mut initial, "model-a", 1, QuotaPool::Ccpa, Some("meta:scope-test")).unwrap();
        context.remember(&reply());
        initial["request"]["contents"].as_array_mut().unwrap().push(json!({ "role": "model", "parts": [
            { "text": " answer " }, { "functionCall": { "name": "read", "args": {}, "id": "call-1" } }
        ] }));
        for (model, account, pool, session) in [
            ("model-b", 1, QuotaPool::Ccpa, "meta:scope-test"), ("model-a", 2, QuotaPool::Ccpa, "meta:scope-test"),
            ("model-a", 1, QuotaPool::Ccpa, "meta:other-test"), ("model-a", 1, QuotaPool::Aicode, "meta:scope-test"),
        ] {
            let mut other = initial.clone();
            prepare(&mut other, model, account, pool, Some(session));
            assert!(other["request"]["contents"][1]["parts"][0].get("thoughtSignature").is_none());
        }
        let mut changed = initial.clone();
        changed["request"]["contents"][0]["parts"][0]["text"] = json!("changed");
        prepare(&mut changed, "model-a", 1, QuotaPool::Ccpa, Some("meta:scope-test"));
        assert!(changed["request"]["contents"][1]["parts"][0].get("thoughtSignature").is_none());
        let mut changed_tools = initial.clone();
        changed_tools["request"]["tools"] = json!([{ "name": "different" }]);
        prepare(&mut changed_tools, "model-a", 1, QuotaPool::Ccpa, Some("meta:scope-test"));
        assert!(changed_tools["request"]["contents"][1]["parts"][0].get("thoughtSignature").is_none());
        prepare(&mut initial, "model-a", 1, QuotaPool::Ccpa, Some("meta:scope-test"));
        assert_eq!(initial["request"]["contents"][1]["parts"], json!(reply()));
    }

    #[test]
    fn unknown_session_and_altered_reply_do_not_replay() {
        let mut env = envelope("signature-missing-session");
        assert!(prepare(&mut env, "model-a", 1, QuotaPool::Ccpa, None).is_none());
        assert!(prepare(&mut env, "model-a", 1, QuotaPool::Ccpa, Some("first:hash")).is_none());
        prepare(&mut env, "model-a", 1, QuotaPool::Ccpa, Some("meta:altered-test")).unwrap().remember(&reply());
        env["request"]["contents"].as_array_mut().unwrap().push(json!({ "role": "model", "parts": [{ "text": "altered" }] }));
        prepare(&mut env, "model-a", 1, QuotaPool::Ccpa, Some("meta:altered-test"));
        assert!(env["request"]["contents"][1]["parts"][0].get("thoughtSignature").is_none());
    }

    #[test]
    fn cached_unsigned_thoughts_do_not_reach_claude_or_break_later_replay() {
        for (model, merges_for_claude) in [
            ("claude-opus-5-5-high", true), ("gemini-4-carbon-high", false),
        ] {
            let session = "meta:cached-unsigned-thoughts";
            let mut initial = envelope("cached-unsigned-thoughts");
            let context = prepare(&mut initial, model, 31, QuotaPool::Ccpa, Some(session)).unwrap();
            let signed = reply();
            let cached_parts = vec![
                signed[1].clone(),
                json!({ "text": "missing signature", "thought": true }),
                json!({ "text": "empty signature", "thought": true, "thoughtSignature": "" }),
                json!({ "text": "null signature", "thought": true, "thoughtSignature": null }),
                signed[0].clone(),
                signed[2].clone(),
            ];
            context.remember(&cached_parts);
            // Claude：所有 thought 分片合成一个块，文本按顺序拼接，签名取最后一个真实签名；
            // 合并块放在正文之前，与上游「先思考后输出」的顺序一致。
            let expected = if merges_for_claude {
                json!([
                    { "text": "missing signatureempty signaturenull signaturethinking", "thought": true, "thoughtSignature": "private-thought" },
                    signed[1], signed[2]
                ])
            } else {
                json!(cached_parts)
            };

            let mut public = initial.clone();
            public["request"]["contents"].as_array_mut().unwrap().extend([
                json!({ "role": "model", "parts": [
                    { "text": "answer" },
                    { "functionCall": { "name": "read", "args": {}, "id": "call-1" } }
                ] }),
                json!({ "role": "user", "parts": [
                    { "functionResponse": { "name": "read", "response": { "result": "ok" }, "id": "call-1" } }
                ] }),
            ]);
            let mut restored = public.clone();
            let next_context = prepare(&mut restored, model, 31, QuotaPool::Ccpa, Some(session)).unwrap();
            assert_eq!(restored["request"]["contents"][1]["parts"], expected, "{model}");

            // 过滤后的历史要参与前缀计算，下一次工具循环仍应命中本账号缓存。
            let next_parts = vec![json!({ "text": "next answer", "thoughtSignature": "private-next-text" })];
            next_context.remember(&next_parts);
            public["request"]["contents"].as_array_mut().unwrap().extend([
                json!({ "role": "model", "parts": [{ "text": "next answer" }] }),
                json!({ "role": "user", "parts": [{ "text": "continue" }] }),
            ]);
            prepare(&mut public, model, 31, QuotaPool::Ccpa, Some(session));
            assert_eq!(public["request"]["contents"][1]["parts"], expected, "{model}");
            assert_eq!(public["request"]["contents"][3]["parts"], json!(next_parts), "{model}");
        }
    }

    #[test]
    fn claude_replays_one_thinking_block_with_the_last_real_signature() {
        // 真实上游复现：两个带签名的 thought 块 → messages.N.content.1.thinking.signature: Field required；
        // 合并成一个块、保留最后签名 → 200。多轮思考被签名帧切开时必须合并。
        let session = "meta:merge-claude-thoughts";
        let mut initial = envelope("merge-claude-thoughts");
        let context = prepare(&mut initial, "claude-opus-5-5-high", 33, QuotaPool::Ccpa, Some(session)).unwrap();
        context.remember(&[
            json!({ "text": "first ", "thought": true, "thoughtSignature": "sig-first" }),
            json!({ "text": "", "thought": true, "thoughtSignature": "sig-second" }),
            json!({ "text": "second", "thought": true }),
            json!({ "text": "answer", "thoughtSignature": "sig-text" }),
            json!({ "functionCall": { "name": "AskUserQuestion", "args": { "questions": [] }, "id": "call-ask" }, "thoughtSignature": "sig-second" }),
        ]);
        initial["request"]["contents"].as_array_mut().unwrap().push(json!({ "role": "model", "parts": [
            { "text": "answer" },
            { "functionCall": { "name": "AskUserQuestion", "args": { "questions": [] }, "id": "call-ask" } }
        ] }));
        prepare(&mut initial, "claude-opus-5-5-high", 33, QuotaPool::Ccpa, Some(session));
        let parts = initial["request"]["contents"][1]["parts"].as_array().unwrap();
        assert_eq!(parts.iter().filter(|part| part["thought"] == true).count(), 1);
        assert_eq!(parts[0], json!({ "text": "first second", "thought": true, "thoughtSignature": "sig-second" }));
        assert_eq!(parts[1]["text"], "answer");
        assert_eq!(parts[2]["functionCall"]["id"], "call-ask");

        // 没有任何真实签名时不保留思考块，正文和工具照常发送。
        let mut parts = vec![
            json!({ "text": "unsigned", "thought": true }),
            json!({ "text": "", "thought": true, "thoughtSignature": "" }),
            json!({ "text": "answer" }),
        ];
        merge_claude_thoughts(&mut parts);
        assert_eq!(parts, vec![json!({ "text": "answer" })]);
    }

    #[test]
    fn thinking_recovery_preserves_tools_results_and_images_without_a_session() {
        for session in [None, Some("meta:recovery-without-cache")] {
            let tool = json!({ "functionCall": { "name": "read", "args": { "path": "a" }, "id": "call-recovery" }, "thoughtSignature": "opaque-tool" });
            let image = json!({ "inlineData": { "mimeType": "image/png", "data": "image-bytes" } });
            let result = json!({ "role": "user", "parts": [{ "functionResponse": {
                "name": "read", "id": "call-recovery", "response": { "result": "ok" }
            } }] });
            let mut env = envelope("recovery-without-cache");
            env["request"]["contents"].as_array_mut().unwrap().extend([
                json!({ "role": "model", "parts": [
                    { "text": "empty carrier", "thought": true, "thoughtSignature": "opaque-thought" },
                    { "text": " keep whitespace ", "thoughtSignature": "opaque-text" },
                    image, tool
                ] }), result.clone(),
            ]);
            let context = prepare_without_thinking(&mut env, "claude-opus-5-5-high", 32, QuotaPool::Ccpa, session);
            assert_eq!(context.is_some(), session.is_some());
            let mut expected_tool = tool.clone();
            expected_tool["thoughtSignature"] = json!(super::super::consts::PLACEHOLDER_THOUGHT_SIGNATURE);
            assert_eq!(env["request"]["contents"][1]["parts"], json!([
                { "text": " keep whitespace " }, image, expected_tool
            ]));
            assert_eq!(env["request"]["contents"][2], result);
        }
    }

    #[test]
    fn signature_ttl_covers_full_day_sessions() {
        assert_eq!(TTL, Duration::from_secs(24 * 60 * 60));
        let mut cache = ReplayCache::default();
        cache.insert("ttl".into(), reply());
        assert_eq!(cache.get("ttl"), Some(reply()));
        cache.entries.get_mut("ttl").unwrap().at = Instant::now() - TTL;
        assert!(cache.get("ttl").is_none());
    }

    #[test]
    fn cache_is_bounded_and_replacing_an_entry_updates_bytes() {
        let mut cache = ReplayCache::default();
        cache.insert("small".into(), reply());
        cache.insert("small".into(), reply());
        assert_eq!(cache.bytes, serde_json::to_vec(&reply()).unwrap().len());
        let large = vec![json!({ "text": "x".repeat(MAX_CACHE_BYTES / 2) })];
        cache.insert("large-1".into(), large.clone());
        cache.insert("large-2".into(), large);
        assert!(cache.bytes <= MAX_CACHE_BYTES);
        assert!(cache.get("large-1").is_none());
    }
}
