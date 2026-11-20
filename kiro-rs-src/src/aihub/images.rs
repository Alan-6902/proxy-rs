//! fermi-kiro 上游的单轮图片上限
//!
//! AIHub 的 `fermi-kiro-*` 模型在同一轮用户输入（两次模型输出之间的全部用户消息和工具结果）
//! 超过 10 张图片时，会把这一轮的图片全部丢掉，照常返回 200，模型只能看到空的工具结果。
//! 2026-11 实测 `fermi-kiro-claude-opus-5-5`：同一轮 10 张正常，11 张整轮丢图；
//! 图片分散在不同轮、累计超过 10 张不受影响。
//!
//! 转发前按轮裁剪：每轮保留最后 10 张，更早的换成文字占位。同一轮每次裁出的结果一致，
//! 历史前缀不变，不影响上游的提示缓存。

use serde_json::{Value, json};

use super::catalog::Protocol;

/// 受单轮图片上限约束的上游模型前缀
const CAPPED_MODEL_PREFIX: &str = "fermi-kiro-";
/// 同一轮用户输入里上游能正常接收的图片数
pub const MAX_IMAGES_PER_TURN: usize = 10;

/// 上游模型是否受单轮图片上限约束
pub fn applies_to(upstream_model: &str) -> bool {
    upstream_model.starts_with(CAPPED_MODEL_PREFIX)
}

/// 每轮只保留最后 [`MAX_IMAGES_PER_TURN`] 张图片，更早的换成文字占位；返回被替换的张数
pub fn cap_images_per_turn(protocol: Protocol, body: &mut Value) -> usize {
    let mut per_turn: Vec<usize> = Vec::new();
    visit_images(protocol, body, &mut |turn, _| {
        if per_turn.len() <= turn {
            per_turn.resize(turn + 1, 0);
        }
        per_turn[turn] += 1;
    });
    let excess: Vec<usize> = per_turn.iter().map(|n| n.saturating_sub(MAX_IMAGES_PER_TURN)).collect();
    let dropped = excess.iter().sum();
    if dropped == 0 {
        return 0;
    }
    let mut replaced = vec![0; excess.len()];
    visit_images(protocol, body, &mut |turn, image| {
        if replaced[turn] < excess[turn] {
            replaced[turn] += 1;
            *image = placeholder(protocol, image);
        }
    });
    dropped
}

/// 轮次计数：连在一起的用户侧消息算一轮，遇到模型输出就结束这一轮
#[derive(Default)]
struct Turns {
    count: usize,
    open: bool,
}

impl Turns {
    /// 进入用户侧消息，返回所在轮的序号（从 0 开始）
    fn user(&mut self) -> usize {
        if !self.open {
            self.count += 1;
            self.open = true;
        }
        self.count - 1
    }

    /// 遇到模型输出，结束当前轮
    fn model(&mut self) {
        self.open = false;
    }
}

/// 按出现顺序访问每张图片，回调参数是（所在轮的序号，图片块）
fn visit_images(protocol: Protocol, body: &mut Value, visit: &mut dyn FnMut(usize, &mut Value)) {
    let mut turns = Turns::default();
    match protocol {
        Protocol::Anthropic => {
            for message in array_mut(body, "messages") {
                if role(message) != Some("user") {
                    turns.model();
                    continue;
                }
                let turn = turns.user();
                for block in array_mut(message, "content") {
                    if is_type(block, "image") {
                        visit(turn, block);
                    } else if is_type(block, "tool_result") {
                        array_mut(block, "content").filter(|item| is_type(item, "image")).for_each(|item| visit(turn, item));
                    }
                }
            }
        }
        Protocol::Chat => {
            for message in array_mut(body, "messages") {
                match role(message) {
                    Some("user" | "tool") => {
                        let turn = turns.user();
                        array_mut(message, "content").filter(|part| is_type(part, "image_url")).for_each(|part| visit(turn, part));
                    }
                    Some("assistant") => turns.model(),
                    _ => {}
                }
            }
        }
        Protocol::Responses => {
            for item in array_mut(body, "input") {
                let is_tool_output = item.get("type").and_then(Value::as_str).is_some_and(|t| t.ends_with("_output"));
                let field = match role(item) {
                    Some("user") => "content",
                    Some("system" | "developer") => continue,
                    _ if is_tool_output => "output",
                    _ => {
                        turns.model();
                        continue;
                    }
                };
                let turn = turns.user();
                array_mut(item, field).filter(|part| is_type(part, "input_image")).for_each(|part| visit(turn, part));
            }
        }
    }
}

/// 遍历对象里的数组字段；字段缺失或不是数组时为空，不会往请求体里补字段
fn array_mut<'a>(value: &'a mut Value, key: &str) -> impl Iterator<Item = &'a mut Value> {
    value.get_mut(key).and_then(Value::as_array_mut).into_iter().flatten()
}

fn role(message: &Value) -> Option<&str> {
    message.get("role").and_then(Value::as_str)
}

fn is_type(block: &Value, expected: &str) -> bool {
    block.get("type").and_then(Value::as_str) == Some(expected)
}

/// 被替换图片的占位文字；原图带缓存断点时一并保留
fn placeholder(protocol: Protocol, image: &Value) -> Value {
    let text = format!(
        "[image omitted: the upstream accepts at most {MAX_IMAGES_PER_TURN} images per turn, so earlier images in this turn were dropped]"
    );
    let mut block = match protocol {
        Protocol::Responses => json!({ "type": "input_text", "text": text }),
        Protocol::Anthropic | Protocol::Chat => json!({ "type": "text", "text": text }),
    };
    if let Some(cache_control) = image.get("cache_control") {
        block["cache_control"] = cache_control.clone();
    }
    block
}

#[cfg(test)]
mod tests {
    use super::*;

    fn anthropic_image(id: usize) -> Value {
        json!({"type":"image","source":{"type":"base64","media_type":"image/png","data":format!("img{id}")}})
    }

    /// 一轮里 n 个工具结果各带一张图（模拟并行读图）
    fn tool_results(ids: std::ops::Range<usize>) -> Vec<Value> {
        ids.map(|i| json!({"type":"tool_result","tool_use_id":format!("toolu_{i}"),"content":[anthropic_image(i)]})).collect()
    }

    /// 按出现顺序取出仍是图片的数据标识
    fn kept_ids(protocol: Protocol, body: &mut Value) -> Vec<String> {
        let mut ids = Vec::new();
        visit_images(protocol, body, &mut |_, image| {
            let id = image["source"]["data"].as_str().or(image["image_url"]["url"].as_str())
                .or(image["image_url"].as_str()).unwrap_or_default();
            ids.push(id.to_string());
        });
        ids
    }

    #[test]
    fn only_fermi_kiro_models_are_capped() {
        assert!(applies_to("fermi-kiro-claude-opus-5-5"));
        assert!(applies_to("fermi-kiro-claude-haiku-5-5"));
        assert!(!applies_to("qwen-plus"));
        assert!(!applies_to("team/fermi-kiro-like"));
    }

    #[test]
    fn anthropic_keeps_the_last_ten_images_of_one_turn() {
        let mut body = json!({"messages":[
            {"role":"user","content":"read the screenshots"},
            {"role":"assistant","content":[{"type":"tool_use","id":"toolu_0","name":"Read","input":{}}]},
            {"role":"user","content":tool_results(0..12)}
        ]});
        assert_eq!(cap_images_per_turn(Protocol::Anthropic, &mut body), 2);
        let expected: Vec<String> = (2..12).map(|i| format!("img{i}")).collect();
        assert_eq!(kept_ids(Protocol::Anthropic, &mut body), expected);
        let first = &body["messages"][2]["content"][0];
        assert_eq!(first["tool_use_id"], "toolu_0");
        assert_eq!(first["content"][0]["type"], "text");
        assert!(first["content"][0]["text"].as_str().unwrap().contains("at most 10 images per turn"));
    }

    #[test]
    fn anthropic_images_spread_across_turns_are_untouched() {
        let mut body = json!({"messages":[
            {"role":"user","content":(0..6).map(anthropic_image).collect::<Vec<_>>()},
            {"role":"assistant","content":"ok"},
            {"role":"user","content":tool_results(6..16)}
        ]});
        let before = body.clone();
        assert_eq!(cap_images_per_turn(Protocol::Anthropic, &mut body), 0);
        assert_eq!(body, before);
    }

    #[test]
    fn anthropic_consecutive_user_messages_count_as_one_turn() {
        let mut body = json!({"messages":[
            {"role":"user","content":(0..6).map(anthropic_image).collect::<Vec<_>>()},
            {"role":"user","content":(6..11).map(anthropic_image).collect::<Vec<_>>()}
        ]});
        assert_eq!(cap_images_per_turn(Protocol::Anthropic, &mut body), 1);
        assert_eq!(body["messages"][0]["content"][0]["type"], "text");
        assert_eq!(kept_ids(Protocol::Anthropic, &mut body).len(), MAX_IMAGES_PER_TURN);
    }

    #[test]
    fn anthropic_placeholder_keeps_cache_breakpoint() {
        let mut images: Vec<Value> = (0..11).map(anthropic_image).collect();
        images[0]["cache_control"] = json!({"type":"ephemeral"});
        let mut body = json!({"messages":[{"role":"user","content":images}]});
        cap_images_per_turn(Protocol::Anthropic, &mut body);
        assert_eq!(body["messages"][0]["content"][0]["type"], "text");
        assert_eq!(body["messages"][0]["content"][0]["cache_control"]["type"], "ephemeral");
    }

    #[test]
    fn chat_tool_and_user_messages_share_a_turn() {
        let image = |i: usize| json!({"type":"image_url","image_url":{"url":format!("data:image/png;base64,img{i}")}});
        let mut body = json!({"messages":[
            {"role":"system","content":"sys"},
            {"role":"user","content":(0..10).map(image).collect::<Vec<_>>()},
            {"role":"assistant","content":null,"tool_calls":[{"id":"call_1","type":"function","function":{"name":"shot","arguments":"{}"}}]},
            {"role":"tool","tool_call_id":"call_1","content":(10..14).map(image).collect::<Vec<_>>()},
            {"role":"user","content":(14..22).map(image).collect::<Vec<_>>()}
        ]});
        assert_eq!(cap_images_per_turn(Protocol::Chat, &mut body), 2);
        assert_eq!(body["messages"][3]["content"][0], json!({"type":"text","text":placeholder(Protocol::Chat, &json!({}))["text"]}));
        assert_eq!(body["messages"][3]["content"][1]["type"], "text");
        assert_eq!(body["messages"][3]["content"][2]["type"], "image_url");
        assert_eq!(kept_ids(Protocol::Chat, &mut body).len(), 20);
    }

    #[test]
    fn responses_counts_tool_outputs_and_user_messages_in_the_same_turn() {
        let image = |i: usize| json!({"type":"input_image","image_url":format!("data:image/png;base64,img{i}")});
        let mut body = json!({"input":[
            {"role":"developer","content":"dev"},
            {"role":"user","content":(0..10).map(image).collect::<Vec<_>>()},
            {"type":"function_call","call_id":"c1","name":"shot","arguments":"{}"},
            {"type":"function_call_output","call_id":"c1","output":(10..13).map(image).collect::<Vec<_>>()},
            {"type":"message","role":"user","content":(13..22).map(image).collect::<Vec<_>>()}
        ]});
        assert_eq!(cap_images_per_turn(Protocol::Responses, &mut body), 2);
        assert_eq!(body["input"][3]["output"][0]["type"], "input_text");
        assert_eq!(body["input"][3]["output"][1]["type"], "input_text");
        assert_eq!(body["input"][3]["output"][2]["type"], "input_image");
        assert_eq!(body["input"][1]["content"][0]["type"], "input_image");
    }

    #[test]
    fn malformed_bodies_are_left_alone() {
        for mut body in [json!("text"), json!({"messages":"hi"}), json!({"messages":[{"role":"user","content":"hi"}, 3]}),
            json!({"input":"hi"}), json!({"messages":[{"role":"user","content":[{"type":"tool_result","content":"plain"}]}]})] {
            let before = body.clone();
            for protocol in [Protocol::Anthropic, Protocol::Chat, Protocol::Responses] {
                assert_eq!(cap_images_per_turn(protocol, &mut body), 0);
            }
            assert_eq!(body, before);
        }
    }
}
