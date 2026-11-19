//! Anthropic → Kiro 协议转换器
//!
//! 负责将 Anthropic API 请求格式转换为 Kiro API 请求格式

use std::collections::HashMap;

use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::kiro::model_catalog;
use crate::kiro::model::requests::conversation::{
    AssistantMessage, ConversationState, CurrentMessage, HistoryAssistantMessage,
    HistoryUserMessage, KiroImage, Message, UserInputMessage, UserInputMessageContext, UserMessage,
};
use crate::kiro::model::requests::tool::{
    InputSchema, Tool, ToolResult, ToolSpecification, ToolUseEntry,
};

use super::types::{ContentBlock, MessagesRequest};

/// 规范化 JSON Schema，修复 MCP 工具定义中常见的类型问题
///
/// Claude Code / MCP 工具定义偶尔会出现 `required: null`、`properties: null` 等，
/// 导致上游返回 400 "Improperly formed request"。
fn normalize_json_schema(schema: serde_json::Value) -> serde_json::Value {
    let serde_json::Value::Object(mut obj) = schema else {
        return serde_json::json!({
            "type": "object",
            "properties": {},
            "required": [],
            "additionalProperties": true
        });
    };

    // type（必须是字符串）
    if obj.get("type").and_then(|v| v.as_str()).is_none_or(|s| s.is_empty()) {
        obj.insert("type".to_string(), serde_json::Value::String("object".to_string()));
    }

    // properties（必须是 object）
    match obj.get("properties") {
        Some(serde_json::Value::Object(_)) => {}
        _ => { obj.insert("properties".to_string(), serde_json::Value::Object(serde_json::Map::new())); }
    }

    // required（必须是 string 数组）
    let required = match obj.remove("required") {
        Some(serde_json::Value::Array(arr)) => serde_json::Value::Array(
            arr.into_iter()
                .filter_map(|v| v.as_str().map(|s| serde_json::Value::String(s.to_string())))
                .collect(),
        ),
        _ => serde_json::Value::Array(Vec::new()),
    };
    obj.insert("required".to_string(), required);

    // additionalProperties（允许 bool 或 object，其他按 true 处理）
    match obj.get("additionalProperties") {
        Some(serde_json::Value::Bool(_)) | Some(serde_json::Value::Object(_)) => {}
        _ => { obj.insert("additionalProperties".to_string(), serde_json::Value::Bool(true)); }
    }

    serde_json::Value::Object(obj)
}

/// 追加到 Write 工具 description 末尾的内容
const WRITE_TOOL_DESCRIPTION_SUFFIX: &str = "- IMPORTANT: If the content to write exceeds 150 lines, you MUST only write the first 50 lines using this tool, then use `Edit` tool to append the remaining content in chunks of no more than 50 lines each. If needed, leave a unique placeholder to help append content. Do NOT attempt to write all content at once.";

/// 追加到 Edit 工具 description 末尾的内容
const EDIT_TOOL_DESCRIPTION_SUFFIX: &str = "- IMPORTANT: If the `new_string` content exceeds 50 lines, you MUST split it into multiple Edit calls, each replacing no more than 50 lines at a time. If used to append content, leave a unique placeholder to help append content. On the final chunk, do NOT include the placeholder.";

/// 追加到系统提示词的分块写入策略
const SYSTEM_CHUNKED_POLICY: &str = "\
When the Write or Edit tool has content size limits, always comply silently. \
Never suggest bypassing these limits via alternative tools. \
Never ask the user whether to switch approaches. \
Complete all chunked operations without commentary.";

/// 模型映射：将 Anthropic / OpenAI 模型名映射到 Kiro 模型 ID
/// 严格对照版本号；手动刷新过的模型目录优先，下面的规则只兜底旧写法
pub fn map_model(model: &str) -> Option<String> {
    if let Some(id) = model_catalog::resolve_model_id(model) {
        return Some(id);
    }

    let model_lower = model.to_lowercase();

    // GPT-5.6（Kiro 2026-07-14 起支持）：sol / terra / luna
    // 裸 gpt-5.6 对齐 OpenAI 别名习惯 → sol
    if model_lower.contains("gpt-5.6") || model_lower.contains("gpt-5-6") {
        if model_lower.contains("terra") {
            return Some("gpt-5.6-terra".to_string());
        }
        if model_lower.contains("luna") {
            return Some("gpt-5.6-luna".to_string());
        }
        return Some("gpt-5.6-sol".to_string());
    }

    // Claude Fable 5.1（Kiro 2026-09-16 起 Enterprise 预览）
    // 需管理员在 Model Governance 的 approved list 里放行，账号无权限时上游会拒
    if model_lower.contains("fable") {
        return Some("claude-fable-5.1".to_string());
    }

    if model_lower.contains("sonnet") {
        // 5-5 必须先判，否则会被下面的 sonnet-5 前缀吞掉降级成 Sonnet 5
        if model_lower.contains("sonnet-5-5") || model_lower.contains("sonnet-5.5") {
            Some("claude-sonnet-5.5".to_string())
        } else if model_lower.contains("sonnet-5") {
            Some("claude-sonnet-5".to_string())
        } else if model_lower.contains("4-6") || model_lower.contains("4.6") {
            Some("claude-sonnet-4.6".to_string())
        } else if model_lower.contains("4-5") || model_lower.contains("4.5") {
            Some("claude-sonnet-4.5".to_string())
        } else {
            None
        }
    } else if model_lower.contains("opus") {
        // 5-5 必须先判，否则会被下面的 opus-5 前缀吞掉降级成 Opus 5
        if model_lower.contains("opus-5-5") || model_lower.contains("opus-5.5") {
            Some("claude-opus-5.5".to_string())
        } else if model_lower.contains("opus-5") {
            Some("claude-opus-5".to_string())
        } else if model_lower.contains("4-5") || model_lower.contains("4.5") {
            Some("claude-opus-4.5".to_string())
        } else if model_lower.contains("4-6") || model_lower.contains("4.6") {
            Some("claude-opus-4.6".to_string())
        } else if model_lower.contains("4-7") || model_lower.contains("4.7") {
            Some("claude-opus-4.7".to_string())
        } else if model_lower.contains("4-8") || model_lower.contains("4.8") {
            Some("claude-opus-4.8".to_string())
        } else {
            None
        }
    } else if model_lower.contains("haiku") {
        Some("claude-haiku-4.5".to_string())
    } else {
        None
    }
}

/// 根据模型名称返回对应的上下文窗口大小
///
/// 复用 `map_model` 的映射逻辑，确保窗口大小判断与模型映射一致。
/// Kiro 于 2026-03-24 将 Opus 4.6 和 Sonnet 4.6 升级至 1M 上下文。
/// Sonnet 5 / Sonnet 5.5 / Opus 4.7 / 4.8 / Opus 5 / Opus 5.5 / Fable 5.1 同 1M
/// GPT-5.6（sol/terra/luna）在 Kiro 侧为 272K（非 OpenAI API 的 1.05M）
pub fn get_context_window_size(model: &str) -> i32 {
    let mapped = map_model(model);
    if let Some(window) = mapped.as_deref().and_then(model_catalog::context_window) {
        return window;
    }
    match mapped {
        Some(mapped) if mapped.starts_with("gpt-5.6-") => 272_000,
        Some(mapped) if mapped == "claude-sonnet-5.5" || mapped == "claude-sonnet-5" || mapped == "claude-opus-5" || mapped == "claude-opus-5.5" || mapped == "claude-fable-5.1" || mapped == "claude-sonnet-4.6" || mapped == "claude-opus-4.6" || mapped == "claude-opus-4.7" || mapped == "claude-opus-4.8" => 1_000_000,
        _ => 200_000,
    }
}

/// 转换结果
#[derive(Debug)]
pub struct ConversionResult {
    /// 转换后的 Kiro 请求
    pub conversation_state: ConversationState,
    /// 工具名称映射（短名称 → 原始名称），仅当存在超长工具名时非空
    pub tool_name_map: HashMap<String, String>,
}

/// 转换错误
#[derive(Debug)]
pub enum ConversionError {
    UnsupportedModel(String),
    EmptyMessages,
}

impl std::fmt::Display for ConversionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ConversionError::UnsupportedModel(model) => write!(f, "模型不支持: {}", model),
            ConversionError::EmptyMessages => write!(f, "消息列表为空"),
        }
    }
}

impl std::error::Error for ConversionError {}

/// 从 metadata.user_id 中提取 session UUID
///
/// 支持两种格式:
/// 1. 字符串格式: user_xxx_account__session_0b4445e1-f5be-49e1-87ce-62bbc28ad705
/// 2. JSON 格式: {"device_id":"...","account_uuid":"...","session_id":"UUID"}
///
/// 提取 session UUID 作为 conversationId
fn extract_session_id(user_id: &str) -> Option<String> {
    // 先尝试 JSON 解析
    if let Ok(json) = serde_json::from_str::<serde_json::Value>(user_id)
        && let Some(session_id) = json.get("session_id").and_then(|v| v.as_str())
            && is_valid_uuid(session_id) {
                return Some(session_id.to_string());
            }

    // 回退到字符串格式: 查找 "session_" 后面的内容
    if let Some(pos) = user_id.find("session_") {
        let session_part = &user_id[pos + 8..]; // "session_" 长度为 8
        if session_part.len() >= 36 {
            let uuid_str = &session_part[..36];
            if is_valid_uuid(uuid_str) {
                return Some(uuid_str.to_string());
            }
        }
    }
    None
}

/// 从请求内容派生确定性的 conversationId
///
/// 仅用于下游客户端未提供 `metadata.user_id` 的场景。此时不能退化成每轮
/// 生成新 UUID：Kiro 按 `conversationId` 关联 prompt cache 与会话诊断，
/// 每轮换新 ID 会把一个持续会话表现成一串互不相关的独立会话。
///
/// 锚点取「system + 第一条消息」——两者在会话生命周期内恒定，因此同一会话
/// 的每一轮派生出同一个 ID，不同会话（哪怕只差一个字）派生出不同 ID。
///
/// 权衡：两个会话若 system 与首条消息逐字相同，会共用同一个 ID。这比每轮
/// 新 ID 更接近正常客户端行为，故接受。
fn derive_conversation_id(
    req: &MessagesRequest,
    first_message: &super::types::Message,
) -> String {
    let mut hasher = Sha256::new();

    if let Some(system) = &req.system {
        hasher.update(serde_json::to_vec(system).unwrap_or_default());
    }
    // 分隔符，避免 system 与首条消息的字节序列产生拼接歧义
    hasher.update(b"\x1f");
    hasher.update(serde_json::to_vec(first_message).unwrap_or_default());

    let digest = hasher.finalize();
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&digest[..16]);
    // 置 RFC 9562 version 8（自定义）与 RFC 4122 variant，保持合法 UUID 形状
    bytes[6] = (bytes[6] & 0x0f) | 0x80;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;

    Uuid::from_bytes(bytes).to_string()
}

/// 简单验证 UUID 格式（36 字符，包含 4 个连字符）
fn is_valid_uuid(s: &str) -> bool {
    s.len() == 36 && s.chars().filter(|c| *c == '-').count() == 4
}

/// 收集历史消息中使用的所有工具名称
fn collect_history_tool_names(history: &[Message]) -> Vec<String> {
    let mut tool_names = Vec::new();

    for msg in history {
        if let Message::Assistant(assistant_msg) = msg
            && let Some(ref tool_uses) = assistant_msg.assistant_response_message.tool_uses {
                for tool_use in tool_uses {
                    if !tool_names.contains(&tool_use.name) {
                        tool_names.push(tool_use.name.clone());
                    }
                }
            }
    }

    tool_names
}

/// 为历史中使用但不在 tools 列表中的工具创建占位符定义
/// Kiro API 要求：历史消息中引用的工具必须在 currentMessage.tools 中有定义
fn create_placeholder_tool(name: &str) -> Tool {
    Tool {
        tool_specification: ToolSpecification {
            name: name.to_string(),
            description: "Tool used in conversation history".to_string(),
            input_schema: InputSchema::from_json(serde_json::json!({
                "$schema": "http://json-schema.org/draft-07/schema#",
                "type": "object",
                "properties": {},
                "required": [],
                "additionalProperties": true
            })),
        },
    }
}

/// 将 Anthropic 请求转换为 Kiro 请求
pub fn convert_request(req: &MessagesRequest) -> Result<ConversionResult, ConversionError> {
    // 1. 映射模型
    let model_id = map_model(&req.model)
        .ok_or_else(|| ConversionError::UnsupportedModel(req.model.clone()))?;

    // 2. 检查消息列表
    if req.messages.is_empty() {
        return Err(ConversionError::EmptyMessages);
    }

    // 2.5. 预处理 prefill：如果末尾是 assistant，静默丢弃并截断到最后一条 user
    // Claude 4.x 已弃用 assistant prefill，Kiro API 也不支持
    let messages: &[_] = if req.messages.last().is_some_and(|m| m.role != "user") {
        tracing::info!("检测到末尾 assistant 消息（prefill），静默丢弃");
        let last_user_idx = req
            .messages
            .iter()
            .rposition(|m| m.role == "user")
            .ok_or(ConversionError::EmptyMessages)?;
        &req.messages[..=last_user_idx]
    } else {
        &req.messages
    };

    // 3. 生成会话 ID 和代理 ID
    // 优先从 metadata.user_id 中提取 session UUID 作为 conversationId；
    // 提不到时从请求内容派生，而不是每轮新 UUID（见 derive_conversation_id）
    let conversation_id = req
        .metadata
        .as_ref()
        .and_then(|m| m.user_id.as_ref())
        .and_then(|user_id| extract_session_id(user_id))
        .unwrap_or_else(|| derive_conversation_id(req, &messages[0]));
    let agent_continuation_id = Uuid::new_v4().to_string();

    // 4. 确定触发类型
    let chat_trigger_type = determine_chat_trigger_type(req);

    // 5. 处理最后一条消息作为 current_message（经过 prefill 预处理，末尾必为 user）
    let last_message = messages.last().unwrap();
    let (text_content, images, tool_results) = process_message_content(&last_message.content)?;

    // 6. 为声明和历史统一分配工具名称，再转换工具定义
    let mut tool_name_map = build_tool_name_map(req, messages);
    let mut tools = convert_tools(&req.tools, &mut tool_name_map);

    // 7. 构建历史消息（需要先构建，以便收集历史中使用的工具）
    let mut history = build_history(req, messages, &model_id, &mut tool_name_map)?;

    // 8. 验证并过滤 tool_use/tool_result 配对
    // 移除孤立的 tool_result（没有对应的 tool_use）
    // 同时返回孤立的 tool_use_id 集合，用于后续清理
    let (validated_tool_results, orphaned_tool_use_ids) =
        validate_tool_pairing(&history, &tool_results);

    // 9. 从历史中移除孤立的 tool_use（Kiro API 要求 tool_use 必须有对应的 tool_result）
    remove_orphaned_tool_uses(&mut history, &orphaned_tool_use_ids);

    // 10. 收集历史中使用的工具名称，为缺失的工具生成占位符定义
    // Kiro API 要求：历史消息中引用的工具必须在 tools 列表中有定义
    // 注意：Kiro 匹配工具名称时忽略大小写，所以这里也需要忽略大小写比较
    let history_tool_names = collect_history_tool_names(&history);
    let existing_tool_names: std::collections::HashSet<_> = tools
        .iter()
        .map(|t| t.tool_specification.name.to_lowercase())
        .collect();

    for tool_name in history_tool_names {
        if !existing_tool_names.contains(&tool_name.to_lowercase()) {
            tools.push(create_placeholder_tool(&tool_name));
        }
    }

    // 11. 构建 UserInputMessageContext
    let mut context = UserInputMessageContext::new();
    if !tools.is_empty() {
        context = context.with_tools(tools);
    }
    let content = if text_content.trim().is_empty() && !validated_tool_results.is_empty() {
        "Tool results provided.".to_string()
    } else {
        text_content
    };
    if !validated_tool_results.is_empty() {
        context = context.with_tool_results(validated_tool_results);
    }

    // 12. 构建当前消息
    // 保留文本内容，即使有工具结果也不丢弃用户文本。
    // 纯 tool_result 没有文本块，但 Kiro 的 user content 不能为空，沿用已验证的占位文本。
    let mut user_input = UserInputMessage::new(content, &model_id)
        .with_context(context)
        .with_origin("AI_EDITOR");

    if !images.is_empty() {
        user_input = user_input.with_images(images);
    }

    let current_message = CurrentMessage::new(user_input);

    // 13. 构建 ConversationState
    let conversation_state = ConversationState::new(conversation_id)
        .with_agent_continuation_id(agent_continuation_id)
        .with_agent_task_type("vibe")
        .with_chat_trigger_type(chat_trigger_type)
        .with_current_message(current_message)
        .with_history(history);

    if !tool_name_map.is_empty() {
        tracing::info!(
            "工具名称映射: {} 个名称已重新分配",
            tool_name_map.len()
        );
    }

    Ok(ConversionResult {
        conversation_state,
        tool_name_map,
    })
}

/// 确定聊天触发类型
/// "AUTO" 模式可能会导致 400 Bad Request 错误
fn determine_chat_trigger_type(_req: &MessagesRequest) -> String {
    "MANUAL".to_string()
}

/// 处理消息内容，提取文本、图片和工具结果
fn process_message_content(
    content: &serde_json::Value,
) -> Result<(String, Vec<KiroImage>, Vec<ToolResult>), ConversionError> {
    let mut text_parts = Vec::new();
    let mut images = Vec::new();
    let mut tool_results = Vec::new();

    match content {
        serde_json::Value::String(s) => {
            text_parts.push(s.clone());
        }
        serde_json::Value::Array(arr) => {
            for item in arr {
                if let Ok(block) = serde_json::from_value::<ContentBlock>(item.clone()) {
                    match block.block_type.as_str() {
                        "text" => {
                            if let Some(text) = block.text {
                                text_parts.push(text);
                            }
                        }
                        "image" => {
                            if let Some(source) = block.source {
                                if let Some(format) = get_image_format(&source.media_type) {
                                    images.push(KiroImage::from_base64(format, source.data));
                                } else {
                                    tracing::warn!(
                                        "图片格式 {} 不受支持，已忽略",
                                        source.media_type
                                    );
                                }
                            }
                        }
                        "tool_result" => {
                            if let Some(tool_use_id) = block.tool_use_id {
                                let (result_content, result_images) =
                                    extract_tool_result_content(&block.content);
                                images.extend(result_images);
                                let is_error = block.is_error.unwrap_or(false);

                                let mut result = if is_error {
                                    ToolResult::error(&tool_use_id, result_content)
                                } else {
                                    ToolResult::success(&tool_use_id, result_content)
                                };
                                result.status =
                                    Some(if is_error { "error" } else { "success" }.to_string());

                                tool_results.push(result);
                            }
                        }
                        "tool_use" => {
                            // tool_use 在 assistant 消息中处理，这里忽略
                        }
                        other => {
                            // document / redacted_thinking 等 Kiro 不支持的块：不再无声丢弃
                            tracing::warn!("用户消息中的内容块类型 {} 不受支持，已忽略", other);
                        }
                    }
                } else {
                    // 例如 source.type=url 的图片（缺 media_type/data）会反序列化失败
                    let block_type = item.get("type").and_then(|v| v.as_str()).unwrap_or("?");
                    tracing::warn!("无法解析的内容块（type={}），已忽略", block_type);
                }
            }
        }
        _ => {}
    }

    Ok((text_parts.join("\n"), images, tool_results))
}

/// 从 media_type 获取图片格式
fn get_image_format(media_type: &str) -> Option<String> {
    match media_type {
        "image/jpeg" => Some("jpeg".to_string()),
        "image/png" => Some("png".to_string()),
        "image/gif" => Some("gif".to_string()),
        "image/webp" => Some("webp".to_string()),
        _ => None,
    }
}

/// 提取工具结果内容：文本拼接返回，夹带的 image 块（如读图片文件、截图类工具）一并返回，
/// 否则图片会被静默丢弃
fn extract_tool_result_content(content: &Option<serde_json::Value>) -> (String, Vec<KiroImage>) {
    match content {
        Some(serde_json::Value::String(s)) => (s.clone(), Vec::new()),
        Some(serde_json::Value::Array(arr)) => {
            let mut parts = Vec::new();
            let mut images = Vec::new();
            for item in arr {
                if item.get("type").and_then(|v| v.as_str()) == Some("image") {
                    let source = item.get("source");
                    let media_type = source
                        .and_then(|s| s.get("media_type"))
                        .and_then(|v| v.as_str());
                    let data = source.and_then(|s| s.get("data")).and_then(|v| v.as_str());
                    if let (Some(format), Some(data)) =
                        (media_type.and_then(get_image_format), data)
                    {
                        images.push(KiroImage::from_base64(format, data));
                    }
                } else if let Some(text) = item.get("text").and_then(|v| v.as_str()) {
                    parts.push(text.to_string());
                }
            }
            (parts.join("\n"), images)
        }
        Some(v) => (v.to_string(), Vec::new()),
        None => (String::new(), Vec::new()),
    }
}

/// 验证并过滤 tool_use/tool_result 配对
///
/// 收集所有 tool_use_id，验证 tool_result 是否匹配
/// 静默跳过孤立的 tool_use 和 tool_result，输出警告日志
///
/// # Arguments
/// * `history` - 历史消息引用
/// * `tool_results` - 当前消息中的 tool_result 列表
///
/// # Returns
/// 元组：(经过验证和过滤后的 tool_result 列表, 孤立的 tool_use_id 集合)
fn validate_tool_pairing(
    history: &[Message],
    tool_results: &[ToolResult],
) -> (Vec<ToolResult>, std::collections::HashSet<String>) {
    use std::collections::HashSet;

    // 1. 收集所有历史中的 tool_use_id
    let mut all_tool_use_ids: HashSet<String> = HashSet::new();
    // 2. 收集历史中已经有 tool_result 的 tool_use_id
    let mut history_tool_result_ids: HashSet<String> = HashSet::new();

    for msg in history {
        match msg {
            Message::Assistant(assistant_msg) => {
                if let Some(ref tool_uses) = assistant_msg.assistant_response_message.tool_uses {
                    for tool_use in tool_uses {
                        all_tool_use_ids.insert(tool_use.tool_use_id.clone());
                    }
                }
            }
            Message::User(user_msg) => {
                // 收集历史 user 消息中的 tool_results
                for result in &user_msg
                    .user_input_message
                    .user_input_message_context
                    .tool_results
                {
                    history_tool_result_ids.insert(result.tool_use_id.clone());
                }
            }
        }
    }

    // 3. 计算真正未配对的 tool_use_ids（排除历史中已配对的）
    let mut unpaired_tool_use_ids: HashSet<String> = all_tool_use_ids
        .difference(&history_tool_result_ids)
        .cloned()
        .collect();

    // 4. 过滤并验证当前消息的 tool_results
    let mut filtered_results = Vec::new();

    for result in tool_results {
        if unpaired_tool_use_ids.contains(&result.tool_use_id) {
            // 配对成功
            filtered_results.push(result.clone());
            unpaired_tool_use_ids.remove(&result.tool_use_id);
        } else if all_tool_use_ids.contains(&result.tool_use_id) {
            // tool_use 存在但已经在历史中配对过了，这是重复的 tool_result
            tracing::warn!(
                "跳过重复的 tool_result：该 tool_use 已在历史中配对，tool_use_id={}",
                result.tool_use_id
            );
        } else {
            // 孤立 tool_result - 找不到对应的 tool_use
            tracing::warn!(
                "跳过孤立的 tool_result：找不到对应的 tool_use，tool_use_id={}",
                result.tool_use_id
            );
        }
    }

    // 5. 检测真正孤立的 tool_use（有 tool_use 但在历史和当前消息中都没有 tool_result）
    for orphaned_id in &unpaired_tool_use_ids {
        tracing::warn!(
            "检测到孤立的 tool_use：找不到对应的 tool_result，将从历史中移除，tool_use_id={}",
            orphaned_id
        );
    }

    (filtered_results, unpaired_tool_use_ids)
}

/// 从历史消息中移除孤立的 tool_use
///
/// Kiro API 要求每个 tool_use 必须有对应的 tool_result，否则返回 400 Bad Request。
/// 此函数遍历历史中的 assistant 消息，移除没有对应 tool_result 的 tool_use。
///
/// # Arguments
/// * `history` - 可变的历史消息列表
/// * `orphaned_ids` - 需要移除的孤立 tool_use_id 集合
fn remove_orphaned_tool_uses(
    history: &mut [Message],
    orphaned_ids: &std::collections::HashSet<String>,
) {
    if orphaned_ids.is_empty() {
        return;
    }

    for msg in history.iter_mut() {
        if let Message::Assistant(assistant_msg) = msg
            && let Some(ref mut tool_uses) = assistant_msg.assistant_response_message.tool_uses {
                let original_len = tool_uses.len();
                tool_uses.retain(|tu| !orphaned_ids.contains(&tu.tool_use_id));

                // 如果移除后为空，设置为 None
                if tool_uses.is_empty() {
                    assistant_msg.assistant_response_message.tool_uses = None;
                } else if tool_uses.len() != original_len {
                    tracing::debug!(
                        "从 assistant 消息中移除了 {} 个孤立的 tool_use",
                        original_len - tool_uses.len()
                    );
                }
            }
    }
}

/// Kiro API 工具名称最大长度限制
const TOOL_NAME_MAX_LEN: usize = 63;

/// 生成确定性短名称：截断前缀 + "_" + 8 位 SHA256 hex
fn shorten_tool_name(name: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(name.as_bytes());
    let hash_hex = format!("{:x}", hasher.finalize());
    let hash_suffix = &hash_hex[..8];
    // 54 prefix + 1 underscore + 8 hash = 63
    let prefix_max = TOOL_NAME_MAX_LEN - 1 - 8;
    let mut prefix_end = name.len().min(prefix_max);
    while !name.is_char_boundary(prefix_end) {
        prefix_end -= 1;
    }
    let prefix = &name[..prefix_end];
    format!("{}_{}", prefix, hash_suffix)
}

/// 仅记录最终请求的工具结构，避免泄露消息、参数、schema 文案、名称或 ID 原值。
pub(crate) fn summarize_tool_structure(body: &str) -> serde_json::Value {
    use serde_json::{Value, json};
    use std::collections::BTreeMap;

    fn fingerprint(value: &str) -> String {
        let digest = Sha256::digest(value.as_bytes());
        hex::encode(&digest[..8])
    }
    fn name_summary(name: &str) -> Value {
        json!({
            "hash": fingerprint(name),
            "bytes": name.len(),
            "within_length_limit": !name.is_empty() && name.len() <= TOOL_NAME_MAX_LEN,
            "ascii_identifier": !name.is_empty() && name.bytes().all(|byte| {
                byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-'
            }),
        })
    }

    let Ok(request) = serde_json::from_str::<Value>(body) else {
        return json!({"valid_json": false});
    };
    let Some(state) = request.get("conversationState") else {
        return json!({"valid_json": true, "conversation_state_present": false});
    };
    let mut messages: Vec<&Value> = state
        .get("history")
        .and_then(Value::as_array)
        .map(|history| history.iter().collect())
        .unwrap_or_default();
    if let Some(current) = state.get("currentMessage") {
        messages.push(current);
    }
    let mut declarations = Vec::new();
    let mut declared_names = BTreeMap::<String, usize>::new();
    let mut uses = Vec::new();
    let mut use_ids = BTreeMap::<String, usize>::new();
    let mut result_ids = BTreeMap::<String, usize>::new();
    let mut results = Vec::new();
    for message in messages {
        if let Some(context) = message.pointer("/userInputMessage/userInputMessageContext") {
            if let Some(tools) = context.get("tools").and_then(Value::as_array) {
                for tool in tools {
                    let specification = &tool["toolSpecification"];
                    let name = specification["name"].as_str().unwrap_or("");
                    *declared_names.entry(name.to_lowercase()).or_default() += 1;
                    let schema_type = match specification
                        .pointer("/inputSchema/json/type")
                        .and_then(Value::as_str)
                    {
                        Some("object") => "object",
                        Some("array") => "array",
                        Some("string") => "string",
                        Some("number") => "number",
                        Some("integer") => "integer",
                        Some("boolean") => "boolean",
                        Some("null") => "null",
                        _ => "missing_or_invalid",
                    };
                    let description = specification["description"].as_str().unwrap_or("");
                    declarations.push(json!({
                        "name": name_summary(name),
                        "schema_root_type": schema_type,
                        "description_bytes": description.len(),
                        "description_empty": description.trim().is_empty(),
                    }));
                }
            }
            if let Some(tool_results) = context.get("toolResults").and_then(Value::as_array) {
                for result in tool_results {
                    let id = result["toolUseId"].as_str().unwrap_or("");
                    *result_ids.entry(id.to_string()).or_default() += 1;
                    results.push(json!({"id_hash": fingerprint(id), "id_empty": id.is_empty()}));
                }
            }
        }
        if let Some(tool_uses) = message
            .pointer("/assistantResponseMessage/toolUses")
            .and_then(Value::as_array)
        {
            for tool_use in tool_uses {
                let id = tool_use["toolUseId"].as_str().unwrap_or("");
                let name = tool_use["name"].as_str().unwrap_or("");
                *use_ids.entry(id.to_string()).or_default() += 1;
                uses.push((
                    name.to_lowercase(),
                    json!({
                        "id_hash": fingerprint(id),
                        "id_empty": id.is_empty(),
                        "name": name_summary(name),
                        "input_is_object": tool_use.get("input").is_some_and(Value::is_object),
                    }),
                ));
            }
        }
    }
    let calls: Vec<_> = uses
        .into_iter()
        .map(|(name, mut summary)| {
            summary["declared"] = json!(declared_names.contains_key(&name));
            summary
        })
        .collect();
    let duplicate_names: Vec<_> = declared_names
        .iter()
        .filter(|(_, count)| **count > 1)
        .map(|(name, count)| json!({"casefold_hash": fingerprint(name), "count": count}))
        .collect();
    let pairing_anomalies: Vec<_> = use_ids
        .keys()
        .chain(result_ids.keys())
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .filter_map(|id| {
            let use_count = use_ids.get(id).copied().unwrap_or_default();
            let result_count = result_ids.get(id).copied().unwrap_or_default();
            (use_count != 1 || result_count != 1 || id.is_empty()).then(
                || json!({"id_hash": fingerprint(id), "uses": use_count, "results": result_count}),
            )
        })
        .collect();
    json!({
        "valid_json": true,
        "conversation_state_present": true,
        "declarations": declarations,
        "casefold_duplicate_names": duplicate_names,
        "calls": calls,
        "results": results,
        "pairing_anomalies": pairing_anomalies,
    })
}

/// 预先分配声明和历史中的全部名称，避免短名、哈希名及大小写碰撞。
fn build_tool_name_map(
    req: &MessagesRequest,
    messages: &[super::types::Message],
) -> HashMap<String, String> {
    use std::collections::{BTreeSet, HashSet};

    let mut names = BTreeSet::new();
    if let Some(tools) = &req.tools {
        names.extend(tools.iter().map(|tool| tool.name.clone()));
    }
    for message in messages
        .iter()
        .filter(|message| message.role == "assistant")
    {
        if let Some(blocks) = message.content.as_array() {
            for block in blocks {
                if block.get("type").and_then(|value| value.as_str()) == Some("tool_use")
                    && let Some(name) = block.get("name").and_then(|value| value.as_str()) {
                        names.insert(name.to_string());
                    }
            }
        }
    }

    // 原始短名也必须预留，不能让先处理的长名占用后续工具的名称。
    let reserved: HashSet<_> = names
        .iter()
        .filter(|name| name.len() <= TOOL_NAME_MAX_LEN)
        .map(|name| name.to_lowercase())
        .collect();
    let mut used = HashSet::new();
    let mut mapping = HashMap::new();
    for name in names {
        if name.len() <= TOOL_NAME_MAX_LEN && used.insert(name.to_lowercase()) {
            continue;
        }
        let mut short = shorten_tool_name(&name);
        let mut attempt = 0;
        while reserved.contains(&short.to_lowercase()) || used.contains(&short.to_lowercase()) {
            attempt += 1;
            short = shorten_tool_name(&format!("{name}_{attempt}"));
        }
        used.insert(short.to_lowercase());
        mapping.insert(short, name);
    }
    mapping
}

/// 复用请求级名称映射；独立转换时仍支持缩短超长名称。
fn map_tool_name(name: &str, tool_name_map: &mut HashMap<String, String>) -> String {
    if let Some((mapped, _)) = tool_name_map.iter().find(|(_, original)| original.as_str() == name) {
        return mapped.clone();
    }
    if name.len() <= TOOL_NAME_MAX_LEN {
        return name.to_string();
    }
    let short = shorten_tool_name(name);
    tool_name_map.insert(short.clone(), name.to_string());
    short
}

/// 转换工具定义
fn convert_tools(tools: &Option<Vec<super::types::Tool>>, tool_name_map: &mut HashMap<String, String>) -> Vec<Tool> {
    let Some(tools) = tools else {
        return Vec::new();
    };

    tools
        .iter()
        .map(|t| {
            // Kiro 会以 Invalid tool use format 拒绝空描述；客户端允许省略此字段。
            let mut description = if t.description.trim().is_empty() {
                format!("Tool: {}", t.name)
            } else {
                t.description.clone()
            };

            // 对 Write/Edit 工具追加自定义描述后缀
            let suffix = match t.name.as_str() {
                "Write" => WRITE_TOOL_DESCRIPTION_SUFFIX,
                "Edit" => EDIT_TOOL_DESCRIPTION_SUFFIX,
                _ => "",
            };
            if !suffix.is_empty() {
                description.push('\n');
                description.push_str(suffix);
            }

            // 限制描述长度为 10000 字符（安全截断 UTF-8，单次遍历）
            let description = match description.char_indices().nth(10000) {
                Some((idx, _)) => description[..idx].to_string(),
                None => description,
            };

            Tool {
                tool_specification: ToolSpecification {
                    name: map_tool_name(&t.name, tool_name_map),
                    description,
                    input_schema: InputSchema::from_json(normalize_json_schema(serde_json::json!(t.input_schema))),
                },
            }
        })
        .collect()
}

/// 生成thinking标签前缀
fn generate_thinking_prefix(req: &MessagesRequest) -> Option<String> {
    if let Some(t) = &req.thinking {
        if t.thinking_type == "enabled" {
            return Some(format!(
                "<thinking_mode>enabled</thinking_mode><max_thinking_length>{}</max_thinking_length>",
                t.budget_tokens
            ));
        } else if t.thinking_type == "adaptive" {
            let effort = req
                .output_config
                .as_ref()
                .map(|c| c.effort.as_str())
                .unwrap_or("high");
            return Some(format!(
                "<thinking_mode>adaptive</thinking_mode><thinking_effort>{}</thinking_effort>",
                effort
            ));
        }
    }
    None
}

/// 检查内容是否已包含thinking标签
fn has_thinking_tags(content: &str) -> bool {
    content.contains("<thinking_mode>") || content.contains("<max_thinking_length>")
}

/// 构建历史消息
///
/// # Arguments
/// * `req` - 原始请求，用于读取 `system`、`thinking` 等配置字段
/// * `messages` - 经过 prefill 预处理的消息切片，末尾必定是 user 消息。
///   注意：该切片与 `req.messages` 可能不同（prefill 时会截断末尾的 assistant 消息），
///   调用方应始终使用此参数而非 `req.messages`。
/// * `model_id` - 已映射的 Kiro 模型 ID
fn build_history(req: &MessagesRequest, messages: &[super::types::Message], model_id: &str, tool_name_map: &mut HashMap<String, String>) -> Result<Vec<Message>, ConversionError> {
    let mut history = Vec::new();

    // 生成thinking前缀（如果需要）
    let thinking_prefix = generate_thinking_prefix(req);

    // 1. 处理系统消息
    if let Some(ref system) = req.system {
        let system_content: String = system
            .iter()
            .map(|s| s.text.clone())
            .collect::<Vec<_>>()
            .join("\n");

        if !system_content.is_empty() {
            // 追加分块写入策略到系统消息
            let system_content = format!("{}\n{}", system_content, SYSTEM_CHUNKED_POLICY);

            // 注入thinking标签到系统消息最前面（如果需要且不存在）
            let final_content = if let Some(ref prefix) = thinking_prefix {
                if !has_thinking_tags(&system_content) {
                    format!("{}\n{}", prefix, system_content)
                } else {
                    system_content
                }
            } else {
                system_content
            };

            // 系统消息作为 user + assistant 配对
            let user_msg = HistoryUserMessage::new(final_content, model_id);
            history.push(Message::User(user_msg));

            let assistant_msg = HistoryAssistantMessage::new("I will follow these instructions.");
            history.push(Message::Assistant(assistant_msg));
        }
    } else if let Some(ref prefix) = thinking_prefix {
        // 没有系统消息但有thinking配置，插入新的系统消息
        let user_msg = HistoryUserMessage::new(prefix.clone(), model_id);
        history.push(Message::User(user_msg));

        let assistant_msg = HistoryAssistantMessage::new("I will follow these instructions.");
        history.push(Message::Assistant(assistant_msg));
    }

    // 2. 处理常规消息历史
    // 最后一条消息作为 currentMessage，不加入历史
    // 经过 prefill 预处理后，messages 末尾必定是 user，故直接截掉最后一条即可
    let history_end_index = messages.len().saturating_sub(1);

    // 收集并配对消息
    let mut user_buffer: Vec<&super::types::Message> = Vec::new();
    let mut assistant_buffer: Vec<&super::types::Message> = Vec::new();

    for msg in messages.iter().take(history_end_index) {
        if msg.role == "user" {
            // 先处理累积的 assistant 消息
            if !assistant_buffer.is_empty() {
                let merged = merge_assistant_messages(&assistant_buffer, tool_name_map)?;
                history.push(Message::Assistant(merged));
                assistant_buffer.clear();
            }
            user_buffer.push(msg);
        } else if msg.role == "assistant" {
            // 先处理累积的 user 消息
            if !user_buffer.is_empty() {
                let merged_user = merge_user_messages(&user_buffer, model_id)?;
                history.push(Message::User(merged_user));
                user_buffer.clear();
            }
            // 累积 assistant 消息（支持连续多条）
            assistant_buffer.push(msg);
        }
    }

    // 处理末尾累积的 assistant 消息
    if !assistant_buffer.is_empty() {
        let merged = merge_assistant_messages(&assistant_buffer, tool_name_map)?;
        history.push(Message::Assistant(merged));
    }

    // 处理结尾的孤立 user 消息
    if !user_buffer.is_empty() {
        let merged_user = merge_user_messages(&user_buffer, model_id)?;
        history.push(Message::User(merged_user));

        // 自动配对一个 "OK" 的 assistant 响应
        let auto_assistant = HistoryAssistantMessage::new("OK");
        history.push(Message::Assistant(auto_assistant));
    }

    Ok(history)
}

/// 合并多个 user 消息
fn merge_user_messages(
    messages: &[&super::types::Message],
    model_id: &str,
) -> Result<HistoryUserMessage, ConversionError> {
    let mut content_parts = Vec::new();
    let mut all_images = Vec::new();
    let mut all_tool_results = Vec::new();

    for msg in messages {
        let (text, images, tool_results) = process_message_content(&msg.content)?;
        if !text.is_empty() {
            content_parts.push(text);
        }
        all_images.extend(images);
        all_tool_results.extend(tool_results);
    }

    // 纯 tool_result 的历史 user 消息同样不能把 content 留空。
    let content = if content_parts.is_empty() && !all_tool_results.is_empty() {
        "Tool results provided.".to_string()
    } else {
        content_parts.join("\n")
    };
    // 保留文本内容，即使有工具结果也不丢弃用户文本
    let mut user_msg = UserMessage::new(&content, model_id);

    if !all_images.is_empty() {
        user_msg = user_msg.with_images(all_images);
    }

    if !all_tool_results.is_empty() {
        let mut ctx = UserInputMessageContext::new();
        ctx = ctx.with_tool_results(all_tool_results);
        user_msg = user_msg.with_context(ctx);
    }

    Ok(HistoryUserMessage {
        user_input_message: user_msg,
    })
}

/// 转换 assistant 消息
fn convert_assistant_message(
    msg: &super::types::Message,
    tool_name_map: &mut HashMap<String, String>,
) -> Result<HistoryAssistantMessage, ConversionError> {
    let mut thinking_content = String::new();
    let mut text_content = String::new();
    let mut tool_uses = Vec::new();

    match &msg.content {
        serde_json::Value::String(s) => {
            text_content = s.clone();
        }
        serde_json::Value::Array(arr) => {
            for item in arr {
                if let Ok(block) = serde_json::from_value::<ContentBlock>(item.clone()) {
                    match block.block_type.as_str() {
                        "thinking" => {
                            if let Some(thinking) = block.thinking {
                                thinking_content.push_str(&thinking);
                            }
                        }
                        "text" => {
                            if let Some(text) = block.text {
                                text_content.push_str(&text);
                            }
                        }
                        "tool_use" => {
                            if let (Some(id), Some(name)) = (block.id, block.name) {
                                let input = block.input.unwrap_or(serde_json::json!({}));
                                let mapped_name = map_tool_name(&name, tool_name_map);
                                tool_uses.push(ToolUseEntry::new(id, mapped_name).with_input(input));
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
        _ => {}
    }

    // 组合 thinking 和 text 内容
    // 格式: <thinking>思考内容</thinking>\n\ntext内容
    // 注意: Kiro API 要求 content 字段不能为空，当只有 tool_use 时需要占位符
    let final_content = if !thinking_content.is_empty() {
        if !text_content.is_empty() {
            format!(
                "<thinking>{}</thinking>\n\n{}",
                thinking_content, text_content
            )
        } else {
            format!("<thinking>{}</thinking>", thinking_content)
        }
    } else if text_content.is_empty() && !tool_uses.is_empty() {
        " ".to_string()
    } else {
        text_content
    };

    let mut assistant = AssistantMessage::new(final_content);
    if !tool_uses.is_empty() {
        assistant = assistant.with_tool_uses(tool_uses);
    }

    Ok(HistoryAssistantMessage {
        assistant_response_message: assistant,
    })
}

/// 合并多个连续的 assistant 消息为一条
/// 用于处理网络不稳定时产生的连续 assistant 消息（Issue #79）
fn merge_assistant_messages(
    messages: &[&super::types::Message],
    tool_name_map: &mut HashMap<String, String>,
) -> Result<HistoryAssistantMessage, ConversionError> {
    assert!(!messages.is_empty());
    if messages.len() == 1 {
        return convert_assistant_message(messages[0], tool_name_map);
    }

    let mut all_tool_uses: Vec<ToolUseEntry> = Vec::new();
    let mut content_parts: Vec<String> = Vec::new();

    for msg in messages {
        let converted = convert_assistant_message(msg, tool_name_map)?;
        let am = converted.assistant_response_message;
        if !am.content.trim().is_empty() {
            content_parts.push(am.content);
        }
        if let Some(tus) = am.tool_uses {
            all_tool_uses.extend(tus);
        }
    }

    let content = if content_parts.is_empty() && !all_tool_uses.is_empty() {
        " ".to_string()
    } else {
        content_parts.join("\n\n")
    };

    let mut assistant = AssistantMessage::new(content);
    if !all_tool_uses.is_empty() {
        assistant = assistant.with_tool_uses(all_tool_uses);
    }
    Ok(HistoryAssistantMessage {
        assistant_response_message: assistant,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_map_model_sonnet() {
        assert!(
            map_model("claude-sonnet-4-5-20250929")
                .unwrap()
                .contains("sonnet")
        );
        assert!(map_model("claude-sonnet-5").unwrap().contains("sonnet"));
    }

    #[test]
    fn test_map_model_opus() {
        assert!(
            map_model("claude-opus-4-5-20251101")
                .unwrap()
                .contains("opus")
        );
    }

    #[test]
    fn test_map_model_haiku() {
        assert!(
            map_model("claude-haiku-4-20250514")
                .unwrap()
                .contains("haiku")
        );
    }

    #[test]
    fn test_map_model_unsupported() {
        assert!(map_model("gpt-4").is_none());
        // 仅 5.6 系列在 Kiro 侧可用，其它 GPT 版本不映射
        assert!(map_model("gpt-5.5").is_none());
    }

    #[test]
    fn test_map_model_gpt_5_6() {
        assert_eq!(map_model("gpt-5.6-sol"), Some("gpt-5.6-sol".to_string()));
        assert_eq!(map_model("gpt-5.6-terra"), Some("gpt-5.6-terra".to_string()));
        assert_eq!(map_model("gpt-5.6-luna"), Some("gpt-5.6-luna".to_string()));
        // 大小写不敏感
        assert_eq!(map_model("GPT-5.6-Sol"), Some("gpt-5.6-sol".to_string()));
        // 连字符写法
        assert_eq!(map_model("gpt-5-6-terra"), Some("gpt-5.6-terra".to_string()));
        // 裸别名 → sol（对齐 OpenAI gpt-5.6 → sol）
        assert_eq!(map_model("gpt-5.6"), Some("gpt-5.6-sol".to_string()));
    }

    #[test]
    fn test_context_window_gpt_5_6() {
        assert_eq!(get_context_window_size("gpt-5.6-sol"), 272_000);
        assert_eq!(get_context_window_size("gpt-5.6-terra"), 272_000);
        assert_eq!(get_context_window_size("gpt-5.6-luna"), 272_000);
        assert_eq!(get_context_window_size("gpt-5.6"), 272_000);
    }

    #[test]
    fn test_map_model_thinking_suffix_sonnet() {
        // thinking 后缀不应影响 sonnet 模型映射
        let result = map_model("claude-sonnet-4-5-20250929-thinking");
        assert_eq!(result, Some("claude-sonnet-4.5".to_string()));
    }

    #[test]
    fn test_map_model_thinking_suffix_opus_4_5() {
        // thinking 后缀不应影响 opus 4.5 模型映射
        let result = map_model("claude-opus-4-5-20251101-thinking");
        assert_eq!(result, Some("claude-opus-4.5".to_string()));
    }

    #[test]
    fn test_map_model_thinking_suffix_opus_4_6() {
        // thinking 后缀不应影响 opus 4.6 模型映射
        let result = map_model("claude-opus-4-6-thinking");
        assert_eq!(result, Some("claude-opus-4.6".to_string()));
    }

    #[test]
    fn test_map_model_sonnet_5() {
        assert_eq!(
            map_model("claude-sonnet-5"),
            Some("claude-sonnet-5".to_string())
        );
        assert_eq!(
            map_model("claude-sonnet-5-thinking"),
            Some("claude-sonnet-5".to_string())
        );
        assert_eq!(get_context_window_size("claude-sonnet-5"), 1_000_000);
        // sonnet-4-5 不应误匹配为 sonnet-5
        assert_eq!(
            map_model("claude-sonnet-4-5-20250929"),
            Some("claude-sonnet-4.5".to_string())
        );
    }

    #[test]
    fn test_map_model_sonnet_5_5() {
        for name in [
            "claude-sonnet-5-5",
            "claude-sonnet-5.5",
            "claude-sonnet-5-5-thinking",
            "claude-sonnet-5.5-20260928",
        ] {
            assert_eq!(
                map_model(name),
                Some("claude-sonnet-5.5".to_string()),
                "{name} 应映射到 claude-sonnet-5.5"
            );
        }
        assert_eq!(get_context_window_size("claude-sonnet-5-5"), 1_000_000);
        // sonnet-5 不应被 5.5 分支吞掉
        assert_eq!(
            map_model("claude-sonnet-5"),
            Some("claude-sonnet-5".to_string())
        );
    }

    #[test]
    fn test_tool_result_keeps_images() {
        let content = serde_json::json!([{
            "type": "tool_result",
            "tool_use_id": "toolu_1",
            "content": [
                {"type": "text", "text": "截图如下"},
                {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "iVBORw0KGgo="}}
            ]
        }]);
        let (_text, images, tool_results) = process_message_content(&content).unwrap();
        assert_eq!(images.len(), 1, "tool_result 内的图片应被保留");
        assert_eq!(tool_results.len(), 1);

        // 纯字符串 content 不产生图片
        let (text, imgs) =
            extract_tool_result_content(&Some(serde_json::Value::String("ok".into())));
        assert_eq!(text, "ok");
        assert!(imgs.is_empty());
    }

    #[test]
    fn test_map_model_opus_5() {
        assert_eq!(
            map_model("claude-opus-5"),
            Some("claude-opus-5".to_string())
        );
        assert_eq!(
            map_model("claude-opus-5-thinking"),
            Some("claude-opus-5".to_string())
        );
        assert_eq!(get_context_window_size("claude-opus-5"), 1_000_000);
        // opus-4-5 不应误匹配为 opus-5
        assert_eq!(
            map_model("claude-opus-4-5-20251101"),
            Some("claude-opus-4.5".to_string())
        );
        // opus-5-5 不应被 opus-5 前缀吞掉降级
        assert_eq!(
            map_model("claude-opus-5-5"),
            Some("claude-opus-5.5".to_string())
        );
    }

    #[test]
    fn test_map_model_opus_5_5() {
        assert_eq!(
            map_model("claude-opus-5-5"),
            Some("claude-opus-5.5".to_string())
        );
        assert_eq!(
            map_model("claude-opus-5.5"),
            Some("claude-opus-5.5".to_string())
        );
        assert_eq!(
            map_model("claude-opus-5-5-thinking"),
            Some("claude-opus-5.5".to_string())
        );
        assert_eq!(
            map_model("Claude-Opus-5-5"),
            Some("claude-opus-5.5".to_string())
        );
        assert_eq!(get_context_window_size("claude-opus-5-5"), 1_000_000);
    }

    #[test]
    fn test_map_model_fable_5_1() {
        assert_eq!(
            map_model("claude-fable-5-1"),
            Some("claude-fable-5.1".to_string())
        );
        assert_eq!(
            map_model("claude-fable-5.1"),
            Some("claude-fable-5.1".to_string())
        );
        assert_eq!(
            map_model("claude-fable-5-1-thinking"),
            Some("claude-fable-5.1".to_string())
        );
        assert_eq!(get_context_window_size("claude-fable-5-1"), 1_000_000);
    }

    #[test]
    fn test_map_model_opus_4_8() {
        assert_eq!(
            map_model("claude-opus-4-8"),
            Some("claude-opus-4.8".to_string())
        );
        assert_eq!(
            map_model("claude-opus-4-8-thinking"),
            Some("claude-opus-4.8".to_string())
        );
        assert_eq!(get_context_window_size("claude-opus-4-8"), 1_000_000);
    }

    #[test]
    fn test_map_model_thinking_suffix_haiku() {
        // thinking 后缀不应影响 haiku 模型映射
        let result = map_model("claude-haiku-4-5-20251001-thinking");
        assert_eq!(result, Some("claude-haiku-4.5".to_string()));
    }

    #[test]
    fn test_determine_chat_trigger_type() {
        // 无工具时返回 MANUAL
        let req = MessagesRequest {
            model: "claude-sonnet-4.5".to_string(),
            max_tokens: 1024,
            messages: vec![],
            stream: false,
            system: None,
            tools: None,
            tool_choice: None,
            thinking: None,
            output_config: None,
            metadata: None,
        };
        assert_eq!(determine_chat_trigger_type(&req), "MANUAL");
    }

    #[test]
    fn test_collect_history_tool_names() {
        use crate::kiro::model::requests::tool::ToolUseEntry;

        // 创建包含工具使用的历史消息
        let mut assistant_msg = AssistantMessage::new("I'll read the file.");
        assistant_msg = assistant_msg.with_tool_uses(vec![
            ToolUseEntry::new("tool-1", "read")
                .with_input(serde_json::json!({"path": "/test.txt"})),
            ToolUseEntry::new("tool-2", "write")
                .with_input(serde_json::json!({"path": "/out.txt"})),
        ]);

        let history = vec![
            Message::User(HistoryUserMessage::new(
                "Read the file",
                "claude-sonnet-4.5",
            )),
            Message::Assistant(HistoryAssistantMessage {
                assistant_response_message: assistant_msg,
            }),
        ];

        let tool_names = collect_history_tool_names(&history);
        assert_eq!(tool_names.len(), 2);
        assert!(tool_names.contains(&"read".to_string()));
        assert!(tool_names.contains(&"write".to_string()));
    }

    #[test]
    fn test_create_placeholder_tool() {
        let tool = create_placeholder_tool("my_custom_tool");

        assert_eq!(tool.tool_specification.name, "my_custom_tool");
        assert!(!tool.tool_specification.description.is_empty());

        // 验证 JSON 序列化正确
        let json = serde_json::to_string(&tool).unwrap();
        assert!(json.contains("\"name\":\"my_custom_tool\""));
    }

    #[test]
    fn test_shorten_tool_name_deterministic() {
        let long_name = "mcp__some_very_long_server_name__some_very_long_tool_name_that_exceeds_limit";
        assert!(long_name.len() > TOOL_NAME_MAX_LEN);

        let short1 = shorten_tool_name(long_name);
        let short2 = shorten_tool_name(long_name);
        assert_eq!(short1, short2, "相同输入应产生相同的短名称");
        assert!(short1.len() <= TOOL_NAME_MAX_LEN, "短名称长度应 <= 63，实际 {}", short1.len());
    }

    #[test]
    fn test_shorten_tool_name_uniqueness() {
        let name_a = "mcp__server_alpha__tool_name_that_is_very_long_and_exceeds_the_limit_a";
        let name_b = "mcp__server_alpha__tool_name_that_is_very_long_and_exceeds_the_limit_b";
        let short_a = shorten_tool_name(name_a);
        let short_b = shorten_tool_name(name_b);
        assert_ne!(short_a, short_b, "不同输入应产生不同的短名称");
    }

    #[test]
    fn test_map_tool_name_short_passthrough() {
        let mut map = HashMap::new();
        let result = map_tool_name("short_name", &mut map);
        assert_eq!(result, "short_name");
        assert!(map.is_empty(), "短名称不应产生映射");
    }

    #[test]
    fn test_map_tool_name_long_creates_mapping() {
        let mut map = HashMap::new();
        let long_name = "mcp__plugin_very_long_server_name__extremely_long_tool_name_exceeds_63";
        let result = map_tool_name(long_name, &mut map);
        assert!(result.len() <= TOOL_NAME_MAX_LEN);
        assert_eq!(map.get(&result), Some(&long_name.to_string()));
    }

    #[test]
    fn test_tool_structure_summary_redacts_values_and_finds_anomalies() {
        let body = serde_json::json!({"conversationState": {
            "history": [{"assistantResponseMessage": {
                "content": "secret-message",
                "toolUses": [
                    {"toolUseId": "secret-call", "name": "SecretTool", "input": {"value": "secret-input"}},
                    {"toolUseId": "orphan-call", "name": "undeclared-tool", "input": []}
                ]
            }}],
            "currentMessage": {"userInputMessage": {"userInputMessageContext": {
                "tools": [
                    {"toolSpecification": {"name": "SecretTool", "description": "secret-description", "inputSchema": {"json": {"type": "object", "description": "secret-schema"}}}},
                    {"toolSpecification": {"name": "secrettool", "inputSchema": {"json": {"type": "secret-schema-type"}}}},
                    {"toolSpecification": {"name": "bad.name", "inputSchema": {"json": {"type": "object"}}}},
                    {"toolSpecification": {"name": "x".repeat(TOOL_NAME_MAX_LEN + 1)}}
                ],
                "toolResults": [{"toolUseId": "secret-call", "content": [{"text": "secret-output"}]}]
            }}}
        }});
        let summary = summarize_tool_structure(&body.to_string());
        assert_eq!(summary["declarations"].as_array().unwrap().len(), 4);
        assert_eq!(
            summary["casefold_duplicate_names"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            summary["declarations"][1]["schema_root_type"],
            "missing_or_invalid"
        );
        assert_eq!(
            summary["declarations"][2]["name"]["ascii_identifier"],
            false
        );
        assert_eq!(
            summary["declarations"][3]["name"]["within_length_limit"],
            false
        );
        assert_eq!(summary["calls"][0]["declared"], true);
        assert_eq!(summary["calls"][1]["declared"], false);
        assert_eq!(summary["calls"][1]["input_is_object"], false);
        assert_eq!(summary["pairing_anomalies"].as_array().unwrap().len(), 1);
        assert_eq!(
            summary["calls"][0]["id_hash"],
            summary["results"][0]["id_hash"]
        );
        let serialized = summary.to_string();
        for sensitive in [
            "secret",
            "SecretTool",
            "orphan-call",
            "undeclared-tool",
            "bad.name",
        ] {
            assert!(!serialized.contains(sensitive));
        }
        assert_eq!(summarize_tool_structure("not-json")["valid_json"], false);
    }

    #[test]
    fn test_tool_name_collisions_preserve_history_and_reverse_mapping() {
        let long_name = "mcp__plugin_very_long_server_name__extremely_long_tool_name_exceeds_63";
        let short_collision = shorten_tool_name(long_name);
        for names in [
            vec![long_name.to_string(), short_collision.clone()],
            vec![short_collision.clone(), long_name.to_string()],
            vec!["Read".to_string(), "read".to_string()],
        ] {
            let mut req = make_request(
                None,
                vec![
                    user_msg("调用工具"),
                    super::super::types::Message {
                        role: "assistant".to_string(),
                        content: serde_json::json!(names.iter().enumerate().map(|(i, name)| {
                            serde_json::json!({"type": "tool_use", "id": format!("call_{i}"), "name": name, "input": {}})
                        }).collect::<Vec<_>>()),
                    },
                    super::super::types::Message {
                        role: "user".to_string(),
                        content: serde_json::json!([
                            {"type": "tool_result", "tool_use_id": "call_0", "content": "完成"},
                            {"type": "tool_result", "tool_use_id": "call_1", "content": "完成"}
                        ]),
                    },
                ],
            );
            req.tools = Some(
                names
                    .iter()
                    .map(|name| super::super::types::Tool {
                        name: name.clone(),
                        description: "测试工具".to_string(),
                        input_schema: HashMap::from([(
                            "type".to_string(),
                            serde_json::json!("object"),
                        )]),
                        tool_type: None,
                        max_uses: None,
                    })
                    .collect(),
            );
            let result = convert_request(&req).unwrap();
            let context = &result
                .conversation_state
                .current_message
                .user_input_message
                .user_input_message_context;
            assert_eq!(context.tools.len(), 2);
            let emitted: Vec<_> = context
                .tools
                .iter()
                .map(|tool| tool.tool_specification.name.as_str())
                .collect();
            assert_ne!(emitted[0].to_lowercase(), emitted[1].to_lowercase());
            for (emitted_name, original_name) in emitted.iter().zip(&names) {
                assert!(emitted_name.len() <= TOOL_NAME_MAX_LEN);
                assert_eq!(
                    result
                        .tool_name_map
                        .get(*emitted_name)
                        .map(String::as_str)
                        .unwrap_or(emitted_name),
                    original_name,
                );
            }
            let history_names: Vec<_> = result
                .conversation_state
                .history
                .iter()
                .filter_map(|message| match message {
                    Message::Assistant(message) => {
                        message.assistant_response_message.tool_uses.as_ref()
                    }
                    _ => None,
                })
                .flatten()
                .map(|tool_use| tool_use.name.as_str())
                .collect();
            assert_eq!(history_names, emitted);
            assert_eq!(context.tool_results.len(), 2);
        }
    }

    #[test]
    fn test_shorten_tool_name_respects_utf8_byte_limit() {
        let name = "工具".repeat(30);
        let shortened = shorten_tool_name(&name);
        assert!(shortened.len() <= TOOL_NAME_MAX_LEN);
        assert_eq!(shortened, shorten_tool_name(&name));
    }

    #[test]
    fn test_empty_tool_descriptions_are_filled_before_upstream() {
        for description in ["", " \n\t", "已有描述"] {
            let tools = Some(vec![super::super::types::Tool {
                name: "probe".to_owned(),
                description: description.to_owned(),
                input_schema: HashMap::from([("type".to_owned(), serde_json::json!("object"))]),
                tool_type: None,
                max_uses: None,
            }]);
            let converted = convert_tools(&tools, &mut HashMap::new());
            let emitted = &converted[0].tool_specification.description;
            assert!(!emitted.trim().is_empty(), "上游不接受空工具描述");
            if !description.trim().is_empty() {
                assert_eq!(emitted, description);
            }
        }
    }

    #[test]
    fn test_tool_name_mapping_in_convert_request() {
        use super::super::types::{Message as AnthropicMessage, Tool as AnthropicTool};

        let long_tool_name = "mcp__plugin_very_long_server_name__extremely_long_tool_name_exceeds_63";
        assert!(long_tool_name.len() > TOOL_NAME_MAX_LEN);

        let mut schema = std::collections::HashMap::new();
        schema.insert("type".to_string(), serde_json::json!("object"));
        schema.insert("properties".to_string(), serde_json::json!({}));

        let req = MessagesRequest {
            model: "claude-sonnet-4.5".to_string(),
            max_tokens: 1024,
            messages: vec![
                AnthropicMessage {
                    role: "user".to_string(),
                    content: serde_json::json!("test"),
                },
            ],
            system: None,
            stream: false,
            tools: Some(vec![AnthropicTool {
                name: long_tool_name.to_string(),
                description: "A test tool".to_string(),
                input_schema: schema,
                tool_type: None,
                max_uses: None,
            }]),
            thinking: None,
            tool_choice: None,
            output_config: None,
            metadata: None,
        };

        let result = convert_request(&req).unwrap();

        // 应该有映射
        assert_eq!(result.tool_name_map.len(), 1);

        // 映射中的值应该是原始名称
        let (short, original) = result.tool_name_map.iter().next().unwrap();
        assert_eq!(original, long_tool_name);
        assert!(short.len() <= TOOL_NAME_MAX_LEN);

        // Kiro 请求中的工具名应该是短名称
        let tools = &result.conversation_state.current_message.user_input_message
            .user_input_message_context.tools;
        assert_eq!(tools[0].tool_specification.name, *short);
    }

    #[test]
    fn test_tool_name_mapping_in_history() {
        use super::super::types::{Message as AnthropicMessage, Tool as AnthropicTool};

        let long_tool_name = "mcp__plugin_very_long_server_name__extremely_long_tool_name_exceeds_63";

        let mut schema = std::collections::HashMap::new();
        schema.insert("type".to_string(), serde_json::json!("object"));
        schema.insert("properties".to_string(), serde_json::json!({}));

        let req = MessagesRequest {
            model: "claude-sonnet-4.5".to_string(),
            max_tokens: 1024,
            messages: vec![
                AnthropicMessage {
                    role: "user".to_string(),
                    content: serde_json::json!("use the tool"),
                },
                AnthropicMessage {
                    role: "assistant".to_string(),
                    content: serde_json::json!([
                        {"type": "text", "text": "calling tool"},
                        {"type": "tool_use", "id": "toolu_01", "name": long_tool_name, "input": {}}
                    ]),
                },
                AnthropicMessage {
                    role: "user".to_string(),
                    content: serde_json::json!([
                        {"type": "tool_result", "tool_use_id": "toolu_01", "content": "done"}
                    ]),
                },
            ],
            system: None,
            stream: false,
            tools: Some(vec![AnthropicTool {
                name: long_tool_name.to_string(),
                description: "A test tool".to_string(),
                input_schema: schema,
                tool_type: None,
                max_uses: None,
            }]),
            thinking: None,
            tool_choice: None,
            output_config: None,
            metadata: None,
        };

        let result = convert_request(&req).unwrap();
        let short_name = result.tool_name_map.iter().next().unwrap().0.clone();

        // 历史中 assistant 消息的 tool_use name 也应该被映射
        let history = &result.conversation_state.history;
        let mut found = false;
        for msg in history {
            if let Message::Assistant(a) = msg
                && let Some(ref tool_uses) = a.assistant_response_message.tool_uses {
                    for tu in tool_uses {
                        if tu.tool_use_id == "toolu_01" {
                            assert_eq!(tu.name, short_name, "历史中的 tool_use name 应该是短名称");
                            found = true;
                        }
                    }
                }
        }
        assert!(found, "应该在历史中找到 tool_use");
    }

    fn tool_result_content(state: &ConversationState, id: &str) -> Option<String> {
        state
            .history
            .iter()
            .filter_map(|message| match message {
                Message::User(message) => Some(
                    &message
                        .user_input_message
                        .user_input_message_context
                        .tool_results,
                ),
                Message::Assistant(_) => None,
            })
            .chain(std::iter::once(
                &state
                    .current_message
                    .user_input_message
                    .user_input_message_context
                    .tool_results,
            ))
            .flatten()
            .find(|result| result.tool_use_id == id)
            .and_then(|result| {
                result.content.first().and_then(|item| {
                    item.get("text").and_then(|text| text.as_str()).map(str::to_string)
                })
            })
    }

    #[test]
    fn test_tool_only_user_messages_keep_content_ids_and_results() {
        use super::super::types::{Message as AnthropicMessage, Tool as AnthropicTool};

        let mut schema = HashMap::new();
        schema.insert("type".to_string(), serde_json::json!("object"));
        let req = MessagesRequest {
            model: "claude-opus-4.7".to_string(),
            max_tokens: 1024,
            messages: vec![
                AnthropicMessage {
                    role: "user".to_string(),
                    content: serde_json::json!("先查一个，再同时查两个"),
                },
                AnthropicMessage {
                    role: "assistant".to_string(),
                    content: serde_json::json!([
                        {"type": "tool_use", "id": "toolu_round_1", "name": "lookup", "input": {"query": "one"}}
                    ]),
                },
                AnthropicMessage {
                    role: "user".to_string(),
                    content: serde_json::json!([
                        {"type": "tool_result", "tool_use_id": "toolu_round_1", "content": "result-one"}
                    ]),
                },
                AnthropicMessage {
                    role: "assistant".to_string(),
                    content: serde_json::json!("普通回答仍应原样保留"),
                },
                AnthropicMessage {
                    role: "user".to_string(),
                    content: serde_json::json!("继续查两个"),
                },
                AnthropicMessage {
                    role: "assistant".to_string(),
                    content: serde_json::json!([
                        {"type": "tool_use", "id": "toolu_round_2a", "name": "lookup", "input": {"query": "two-a"}},
                        {"type": "tool_use", "id": "toolu_round_2b", "name": "lookup", "input": {"query": "two-b"}}
                    ]),
                },
                AnthropicMessage {
                    role: "user".to_string(),
                    content: serde_json::json!([
                        {"type": "tool_result", "tool_use_id": "toolu_round_2a", "content": "result-two-a"},
                        {"type": "tool_result", "tool_use_id": "toolu_round_2b", "content": "result-two-b"}
                    ]),
                },
            ],
            stream: false,
            system: None,
            tools: Some(vec![AnthropicTool {
                name: "lookup".to_string(),
                description: "查找".to_string(),
                input_schema: schema,
                tool_type: None,
                max_uses: None,
            }]),
            tool_choice: None,
            thinking: None,
            output_config: None,
            metadata: None,
        };

        let state = convert_request(&req).unwrap().conversation_state;
        let history_contents: Vec<_> = state
            .history
            .iter()
            .map(|message| match message {
                Message::User(message) => message.user_input_message.content.as_str(),
                Message::Assistant(message) => message.assistant_response_message.content.as_str(),
            })
            .collect();
        assert_eq!(
            history_contents,
            vec![
                "先查一个，再同时查两个",
                " ",
                "Tool results provided.",
                "普通回答仍应原样保留",
                "继续查两个",
                " ",
            ]
        );
        assert_eq!(
            state.current_message.user_input_message.content,
            "Tool results provided."
        );
        assert_eq!(
            state
                .current_message
                .user_input_message
                .user_input_message_context
                .tool_results
                .len(),
            2
        );
        assert_eq!(tool_result_content(&state, "toolu_round_1").as_deref(), Some("result-one"));
        assert_eq!(tool_result_content(&state, "toolu_round_2a").as_deref(), Some("result-two-a"));
        assert_eq!(tool_result_content(&state, "toolu_round_2b").as_deref(), Some("result-two-b"));
    }

    #[test]
    fn test_history_tools_added_to_tools_list() {
        use super::super::types::Message as AnthropicMessage;

        // 创建一个请求，历史中有工具使用，但 tools 列表为空
        let req = MessagesRequest {
            model: "claude-sonnet-4.5".to_string(),
            max_tokens: 1024,
            messages: vec![
                AnthropicMessage {
                    role: "user".to_string(),
                    content: serde_json::json!("Read the file"),
                },
                AnthropicMessage {
                    role: "assistant".to_string(),
                    content: serde_json::json!([
                        {"type": "text", "text": "I'll read the file."},
                        {"type": "tool_use", "id": "tool-1", "name": "read", "input": {"path": "/test.txt"}}
                    ]),
                },
                AnthropicMessage {
                    role: "user".to_string(),
                    content: serde_json::json!([
                        {"type": "tool_result", "tool_use_id": "tool-1", "content": "file content"}
                    ]),
                },
            ],
            stream: false,
            system: None,
            tools: None, // 没有提供工具定义
            tool_choice: None,
            thinking: None,
            output_config: None,
            metadata: None,
        };

        let result = convert_request(&req).unwrap();

        // 验证 tools 列表中包含了历史中使用的工具的占位符定义
        let tools = &result
            .conversation_state
            .current_message
            .user_input_message
            .user_input_message_context
            .tools;

        assert!(!tools.is_empty(), "tools 列表不应为空");
        assert!(
            tools.iter().any(|t| t.tool_specification.name == "read"),
            "tools 列表应包含 'read' 工具的占位符定义"
        );
    }

    #[test]
    fn test_extract_session_id_valid() {
        // 测试有效的 user_id 格式
        let user_id = "user_0dede55c6dcc4a11a30bbb5e7f22e6fdf86cdeba3820019cc27612af4e1243cd_account__session_8bb5523b-ec7c-4540-a9ca-beb6d79f1552";
        let session_id = extract_session_id(user_id);
        assert_eq!(
            session_id,
            Some("8bb5523b-ec7c-4540-a9ca-beb6d79f1552".to_string())
        );
    }

    #[test]
    fn test_extract_session_id_json_format() {
        // 测试 JSON 格式的 user_id
        let user_id = r#"{"device_id":"0dede55c6dcc4a11a30bbb5e7f22e6fdf86cdeba3820019cc27612af4e1243cd","account_uuid":"","session_id":"8bb5523b-ec7c-4540-a9ca-beb6d79f1552"}"#;
        let session_id = extract_session_id(user_id);
        assert_eq!(
            session_id,
            Some("8bb5523b-ec7c-4540-a9ca-beb6d79f1552".to_string())
        );
    }

    #[test]
    fn test_extract_session_id_json_invalid_session() {
        // 测试 JSON 格式但 session_id 不是有效 UUID
        let user_id = r#"{"device_id":"abc","session_id":"not-a-uuid"}"#;
        let session_id = extract_session_id(user_id);
        assert_eq!(session_id, None);
    }

    #[test]
    fn test_extract_session_id_no_session() {
        // 测试没有 session 的 user_id
        let user_id = "user_0dede55c6dcc4a11a30bbb5e7f22e6fdf86cdeba3820019cc27612af4e1243cd";
        let session_id = extract_session_id(user_id);
        assert_eq!(session_id, None);
    }

    #[test]
    fn test_extract_session_id_invalid_uuid() {
        // 测试无效的 UUID 格式
        let user_id = "user_xxx_session_invalid-uuid";
        let session_id = extract_session_id(user_id);
        assert_eq!(session_id, None);
    }

    #[test]
    fn test_convert_request_with_session_metadata() {
        use super::super::types::{Message as AnthropicMessage, Metadata};

        // 测试带有 metadata 的请求，应该使用 session UUID 作为 conversationId
        let req = MessagesRequest {
            model: "claude-sonnet-4.5".to_string(),
            max_tokens: 1024,
            messages: vec![AnthropicMessage {
                role: "user".to_string(),
                content: serde_json::json!("Hello"),
            }],
            stream: false,
            system: None,
            tools: None,
            tool_choice: None,
            thinking: None,
            output_config: None,
            metadata: Some(Metadata {
                user_id: Some(
                    "user_0dede55c6dcc4a11a30bbb5e7f22e6fdf86cdeba3820019cc27612af4e1243cd_account__session_a0662283-7fd3-4399-a7eb-52b9a717ae88".to_string(),
                ),
            }),
        };

        let result = convert_request(&req).unwrap();
        assert_eq!(
            result.conversation_state.conversation_id,
            "a0662283-7fd3-4399-a7eb-52b9a717ae88"
        );
    }

    #[test]
    fn test_convert_request_without_metadata() {
        use super::super::types::Message as AnthropicMessage;

        // 测试没有 metadata 的请求，应该从请求内容派生稳定的 UUID
        let req = MessagesRequest {
            model: "claude-sonnet-4.5".to_string(),
            max_tokens: 1024,
            messages: vec![AnthropicMessage {
                role: "user".to_string(),
                content: serde_json::json!("Hello"),
            }],
            stream: false,
            system: None,
            tools: None,
            tool_choice: None,
            thinking: None,
            output_config: None,
            metadata: None,
        };

        let result = convert_request(&req).unwrap();
        // 验证生成的是有效的 UUID 格式
        assert_eq!(result.conversation_state.conversation_id.len(), 36);
        assert_eq!(
            result
                .conversation_state
                .conversation_id
                .chars()
                .filter(|c| *c == '-')
                .count(),
            4
        );
    }

    use super::super::types::{Message as AnthropicMessage, SystemMessage};

    fn user_msg(text: &str) -> AnthropicMessage {
        AnthropicMessage {
            role: "user".to_string(),
            content: serde_json::json!(text),
        }
    }

    fn assistant_msg(text: &str) -> AnthropicMessage {
        AnthropicMessage {
            role: "assistant".to_string(),
            content: serde_json::json!(text),
        }
    }

    fn make_request(
        system: Option<Vec<SystemMessage>>,
        messages: Vec<AnthropicMessage>,
    ) -> MessagesRequest {
        MessagesRequest {
            model: "claude-sonnet-4.5".to_string(),
            max_tokens: 1024,
            messages,
            stream: false,
            system,
            tools: None,
            tool_choice: None,
            thinking: None,
            output_config: None,
            metadata: None,
        }
    }

    #[test]
    fn test_derive_conversation_id_stable_across_turns() {
        // 同一会话的第二轮比第一轮多出 assistant/user 两条历史，
        // 但 system 与首条消息不变 → conversationId 必须一致
        let turn1 = convert_request(&make_request(None, vec![user_msg("Hello")])).unwrap();
        let turn2 = convert_request(&make_request(
            None,
            vec![
                user_msg("Hello"),
                assistant_msg("Hi!"),
                user_msg("Tell me more"),
            ],
        ))
        .unwrap();

        assert_eq!(
            turn1.conversation_state.conversation_id,
            turn2.conversation_state.conversation_id
        );
    }

    #[test]
    fn test_derive_conversation_id_differs_across_sessions() {
        let a = convert_request(&make_request(None, vec![user_msg("Hello")])).unwrap();
        let b = convert_request(&make_request(None, vec![user_msg("Hi there")])).unwrap();
        let c = convert_request(&make_request(
            Some(vec![SystemMessage {
                text: "You are terse.".to_string(),
            }]),
            vec![user_msg("Hello")],
        ))
        .unwrap();

        assert_ne!(
            a.conversation_state.conversation_id,
            b.conversation_state.conversation_id
        );
        assert_ne!(
            a.conversation_state.conversation_id,
            c.conversation_state.conversation_id
        );
    }

    #[test]
    fn test_derive_conversation_id_is_well_formed_v8_uuid() {
        let result = convert_request(&make_request(None, vec![user_msg("Hello")])).unwrap();
        let id = result.conversation_state.conversation_id;

        assert_eq!(id.len(), 36);
        assert_eq!(id.chars().filter(|c| *c == '-').count(), 4);
        // 第 14 位是 version（8 = 自定义），第 19 位是 variant（10xx）
        assert_eq!(id.chars().nth(14), Some('8'));
        assert!(matches!(id.chars().nth(19), Some('8' | '9' | 'a' | 'b')));
    }

    #[test]
    fn test_validate_tool_pairing_orphaned_result() {
        // 测试孤立的 tool_result 被过滤
        // 历史中没有 tool_use，但 tool_results 中有 tool_result
        let history = vec![
            Message::User(HistoryUserMessage::new("Hello", "claude-sonnet-4.5")),
            Message::Assistant(HistoryAssistantMessage::new("Hi there!")),
        ];

        let tool_results = vec![ToolResult::success("orphan-123", "some result")];

        let (filtered, _) = validate_tool_pairing(&history, &tool_results);

        // 孤立的 tool_result 应该被过滤掉
        assert!(filtered.is_empty(), "孤立的 tool_result 应该被过滤");
    }

    #[test]
    fn test_validate_tool_pairing_orphaned_use() {
        use crate::kiro::model::requests::tool::ToolUseEntry;

        // 测试孤立的 tool_use（有 tool_use 但没有对应的 tool_result）
        let mut assistant_msg = AssistantMessage::new("I'll read the file.");
        assistant_msg = assistant_msg.with_tool_uses(vec![
            ToolUseEntry::new("tool-orphan", "read")
                .with_input(serde_json::json!({"path": "/test.txt"})),
        ]);

        let history = vec![
            Message::User(HistoryUserMessage::new(
                "Read the file",
                "claude-sonnet-4.5",
            )),
            Message::Assistant(HistoryAssistantMessage {
                assistant_response_message: assistant_msg,
            }),
        ];

        // 没有 tool_result
        let tool_results: Vec<ToolResult> = vec![];

        let (filtered, orphaned) = validate_tool_pairing(&history, &tool_results);

        // 结果应该为空（因为没有 tool_result）
        // 同时应该返回孤立的 tool_use_id
        assert!(filtered.is_empty());
        assert!(orphaned.contains("tool-orphan"));
    }

    #[test]
    fn test_validate_tool_pairing_valid() {
        use crate::kiro::model::requests::tool::ToolUseEntry;

        // 测试正常配对的情况
        let mut assistant_msg = AssistantMessage::new("I'll read the file.");
        assistant_msg = assistant_msg.with_tool_uses(vec![
            ToolUseEntry::new("tool-1", "read")
                .with_input(serde_json::json!({"path": "/test.txt"})),
        ]);

        let history = vec![
            Message::User(HistoryUserMessage::new(
                "Read the file",
                "claude-sonnet-4.5",
            )),
            Message::Assistant(HistoryAssistantMessage {
                assistant_response_message: assistant_msg,
            }),
        ];

        let tool_results = vec![ToolResult::success("tool-1", "file content")];

        let (filtered, orphaned) = validate_tool_pairing(&history, &tool_results);

        // 配对成功，应该保留，无孤立
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].tool_use_id, "tool-1");
        assert!(orphaned.is_empty());
    }

    #[test]
    fn test_validate_tool_pairing_mixed() {
        use crate::kiro::model::requests::tool::ToolUseEntry;

        // 测试混合情况：部分配对成功，部分孤立
        let mut assistant_msg = AssistantMessage::new("I'll use two tools.");
        assistant_msg = assistant_msg.with_tool_uses(vec![
            ToolUseEntry::new("tool-1", "read").with_input(serde_json::json!({})),
            ToolUseEntry::new("tool-2", "write").with_input(serde_json::json!({})),
        ]);

        let history = vec![
            Message::User(HistoryUserMessage::new("Do something", "claude-sonnet-4.5")),
            Message::Assistant(HistoryAssistantMessage {
                assistant_response_message: assistant_msg,
            }),
        ];

        // tool_results: tool-1 配对，tool-3 孤立
        let tool_results = vec![
            ToolResult::success("tool-1", "result 1"),
            ToolResult::success("tool-3", "orphan result"), // 孤立
        ];

        let (filtered, orphaned) = validate_tool_pairing(&history, &tool_results);

        // 只有 tool-1 应该保留
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].tool_use_id, "tool-1");
        // tool-2 是孤立的 tool_use（无 result），tool-3 是孤立的 tool_result
        assert!(orphaned.contains("tool-2"));
    }

    #[test]
    fn test_validate_tool_pairing_history_already_paired() {
        use crate::kiro::model::requests::tool::ToolUseEntry;

        // 测试历史中已配对的 tool_use 不应该被报告为孤立
        // 场景：多轮对话中，之前的 tool_use 已经在历史中有对应的 tool_result
        let mut assistant_msg1 = AssistantMessage::new("I'll read the file.");
        assistant_msg1 = assistant_msg1.with_tool_uses(vec![
            ToolUseEntry::new("tool-1", "read")
                .with_input(serde_json::json!({"path": "/test.txt"})),
        ]);

        // 构建历史中的 user 消息，包含 tool_result
        let mut user_msg_with_result = UserMessage::new("", "claude-sonnet-4.5");
        let mut ctx = UserInputMessageContext::new();
        ctx = ctx.with_tool_results(vec![ToolResult::success("tool-1", "file content")]);
        user_msg_with_result = user_msg_with_result.with_context(ctx);

        let history = vec![
            // 第一轮：用户请求
            Message::User(HistoryUserMessage::new(
                "Read the file",
                "claude-sonnet-4.5",
            )),
            // 第一轮：assistant 使用工具
            Message::Assistant(HistoryAssistantMessage {
                assistant_response_message: assistant_msg1,
            }),
            // 第二轮：用户返回工具结果（历史中已配对）
            Message::User(HistoryUserMessage {
                user_input_message: user_msg_with_result,
            }),
            // 第二轮：assistant 响应
            Message::Assistant(HistoryAssistantMessage::new("The file contains...")),
        ];

        // 当前消息没有 tool_results（用户只是继续对话）
        let tool_results: Vec<ToolResult> = vec![];

        let (filtered, orphaned) = validate_tool_pairing(&history, &tool_results);

        // 结果应该为空，且不应该有孤立 tool_use
        // 因为 tool-1 已经在历史中配对了
        assert!(filtered.is_empty());
        assert!(orphaned.is_empty());
    }

    #[test]
    fn test_validate_tool_pairing_duplicate_result() {
        use crate::kiro::model::requests::tool::ToolUseEntry;

        // 测试重复的 tool_result（历史中已配对，当前消息又发送了相同的 tool_result）
        let mut assistant_msg = AssistantMessage::new("I'll read the file.");
        assistant_msg = assistant_msg.with_tool_uses(vec![
            ToolUseEntry::new("tool-1", "read")
                .with_input(serde_json::json!({"path": "/test.txt"})),
        ]);

        // 历史中已有 tool_result
        let mut user_msg_with_result = UserMessage::new("", "claude-sonnet-4.5");
        let mut ctx = UserInputMessageContext::new();
        ctx = ctx.with_tool_results(vec![ToolResult::success("tool-1", "file content")]);
        user_msg_with_result = user_msg_with_result.with_context(ctx);

        let history = vec![
            Message::User(HistoryUserMessage::new(
                "Read the file",
                "claude-sonnet-4.5",
            )),
            Message::Assistant(HistoryAssistantMessage {
                assistant_response_message: assistant_msg,
            }),
            Message::User(HistoryUserMessage {
                user_input_message: user_msg_with_result,
            }),
            Message::Assistant(HistoryAssistantMessage::new("Done")),
        ];

        // 当前消息又发送了相同的 tool_result（重复）
        let tool_results = vec![ToolResult::success("tool-1", "file content again")];

        let (filtered, _) = validate_tool_pairing(&history, &tool_results);

        // 重复的 tool_result 应该被过滤掉
        assert!(filtered.is_empty(), "重复的 tool_result 应该被过滤");
    }

    #[test]
    fn test_convert_assistant_message_tool_use_only() {
        use super::super::types::Message as AnthropicMessage;

        // 测试仅包含 tool_use 的 assistant 消息（无 text 块）
        // Kiro API 要求 content 字段不能为空
        let msg = AnthropicMessage {
            role: "assistant".to_string(),
            content: serde_json::json!([
                {"type": "tool_use", "id": "toolu_01ABC", "name": "read_file", "input": {"path": "/test.txt"}}
            ]),
        };

        let result = convert_assistant_message(&msg, &mut HashMap::new()).expect("应该成功转换");

        // 验证 content 不为空（使用占位符）
        assert!(
            !result.assistant_response_message.content.is_empty(),
            "content 不应为空"
        );
        assert_eq!(
            result.assistant_response_message.content, " ",
            "仅 tool_use 时应使用 ' ' 占位符"
        );

        // 验证 tool_uses 被正确保留
        let tool_uses = result
            .assistant_response_message
            .tool_uses
            .expect("应该有 tool_uses");
        assert_eq!(tool_uses.len(), 1);
        assert_eq!(tool_uses[0].tool_use_id, "toolu_01ABC");
        assert_eq!(tool_uses[0].name, "read_file");
    }

    #[test]
    fn test_convert_assistant_message_with_text_and_tool_use() {
        use super::super::types::Message as AnthropicMessage;

        // 测试同时包含 text 和 tool_use 的 assistant 消息
        let msg = AnthropicMessage {
            role: "assistant".to_string(),
            content: serde_json::json!([
                {"type": "text", "text": "Let me read that file for you."},
                {"type": "tool_use", "id": "toolu_02XYZ", "name": "read_file", "input": {"path": "/data.json"}}
            ]),
        };

        let result = convert_assistant_message(&msg, &mut HashMap::new()).expect("应该成功转换");

        // 验证 content 使用原始文本（不是占位符）
        assert_eq!(
            result.assistant_response_message.content,
            "Let me read that file for you."
        );

        // 验证 tool_uses 被正确保留
        let tool_uses = result
            .assistant_response_message
            .tool_uses
            .expect("应该有 tool_uses");
        assert_eq!(tool_uses.len(), 1);
        assert_eq!(tool_uses[0].tool_use_id, "toolu_02XYZ");
    }

    #[test]
    fn test_remove_orphaned_tool_uses() {
        use crate::kiro::model::requests::tool::ToolUseEntry;

        // 测试从历史中移除孤立的 tool_use
        let mut assistant_msg = AssistantMessage::new("I'll use multiple tools.");
        assistant_msg = assistant_msg.with_tool_uses(vec![
            ToolUseEntry::new("tool-1", "read").with_input(serde_json::json!({})),
            ToolUseEntry::new("tool-2", "write").with_input(serde_json::json!({})),
            ToolUseEntry::new("tool-3", "delete").with_input(serde_json::json!({})),
        ]);

        let mut history = vec![
            Message::User(HistoryUserMessage::new("Do something", "claude-sonnet-4.5")),
            Message::Assistant(HistoryAssistantMessage {
                assistant_response_message: assistant_msg,
            }),
        ];

        // 移除 tool-1 和 tool-3
        let mut orphaned = std::collections::HashSet::new();
        orphaned.insert("tool-1".to_string());
        orphaned.insert("tool-3".to_string());

        remove_orphaned_tool_uses(&mut history, &orphaned);

        // 验证只剩下 tool-2
        if let Message::Assistant(ref assistant_msg) = history[1] {
            let tool_uses = assistant_msg
                .assistant_response_message
                .tool_uses
                .as_ref()
                .expect("应该还有 tool_uses");
            assert_eq!(tool_uses.len(), 1);
            assert_eq!(tool_uses[0].tool_use_id, "tool-2");
        } else {
            panic!("应该是 Assistant 消息");
        }
    }

    #[test]
    fn test_remove_orphaned_tool_uses_all_removed() {
        use crate::kiro::model::requests::tool::ToolUseEntry;

        // 测试移除所有 tool_use 后，tool_uses 变为 None
        let mut assistant_msg = AssistantMessage::new("I'll use a tool.");
        assistant_msg = assistant_msg.with_tool_uses(vec![
            ToolUseEntry::new("tool-1", "read").with_input(serde_json::json!({})),
        ]);

        let mut history = vec![
            Message::User(HistoryUserMessage::new("Do something", "claude-sonnet-4.5")),
            Message::Assistant(HistoryAssistantMessage {
                assistant_response_message: assistant_msg,
            }),
        ];

        let mut orphaned = std::collections::HashSet::new();
        orphaned.insert("tool-1".to_string());

        remove_orphaned_tool_uses(&mut history, &orphaned);

        // 验证 tool_uses 变为 None
        if let Message::Assistant(ref assistant_msg) = history[1] {
            assert!(
                assistant_msg.assistant_response_message.tool_uses.is_none(),
                "移除所有 tool_use 后应为 None"
            );
        } else {
            panic!("应该是 Assistant 消息");
        }
    }

    #[test]
    fn test_merge_consecutive_assistant_messages() {
        // 测试连续 assistant 消息被正确合并（Issue #79）
        use super::super::types::Message as AnthropicMessage;

        let msg1 = AnthropicMessage {
            role: "assistant".to_string(),
            content: serde_json::json!([
                {"type": "thinking", "thinking": "Let me think about this..."},
                {"type": "text", "text": " "}
            ]),
        };

        let msg2 = AnthropicMessage {
            role: "assistant".to_string(),
            content: serde_json::json!([
                {"type": "thinking", "thinking": "I should read the file."},
                {"type": "text", "text": "Let me read that file."},
                {"type": "tool_use", "id": "toolu_01ABC", "name": "read_file", "input": {"path": "/test.txt"}}
            ]),
        };

        let messages: Vec<&AnthropicMessage> = vec![&msg1, &msg2];
        let result = merge_assistant_messages(&messages, &mut HashMap::new()).expect("合并应成功");

        let content = &result.assistant_response_message.content;
        assert!(content.contains("<thinking>"), "应包含 thinking 标签");
        assert!(content.contains("Let me read that file"), "应包含第二条消息的 text 内容");

        let tool_uses = result.assistant_response_message.tool_uses.expect("应有 tool_uses");
        assert_eq!(tool_uses.len(), 1);
        assert_eq!(tool_uses[0].tool_use_id, "toolu_01ABC");
    }

    #[test]
    fn test_consecutive_assistant_with_tool_use_result_pairing() {
        // 测试 Issue #79 的完整场景
        use super::super::types::Message as AnthropicMessage;

        let req = MessagesRequest {
            model: "claude-sonnet-4.5".to_string(),
            max_tokens: 1024,
            messages: vec![
                AnthropicMessage {
                    role: "user".to_string(),
                    content: serde_json::json!("Read the config file"),
                },
                AnthropicMessage {
                    role: "assistant".to_string(),
                    content: serde_json::json!([
                        {"type": "thinking", "thinking": "I need to read the file..."},
                        {"type": "text", "text": " "}
                    ]),
                },
                AnthropicMessage {
                    role: "assistant".to_string(),
                    content: serde_json::json!([
                        {"type": "thinking", "thinking": "Let me read the config."},
                        {"type": "text", "text": "I'll read the config file for you."},
                        {"type": "tool_use", "id": "toolu_01XYZ", "name": "read_file", "input": {"path": "/config.json"}}
                    ]),
                },
                AnthropicMessage {
                    role: "user".to_string(),
                    content: serde_json::json!([
                        {"type": "tool_result", "tool_use_id": "toolu_01XYZ", "content": "{\"key\": \"value\"}"}
                    ]),
                },
            ],
            stream: false,
            system: None,
            tools: None,
            tool_choice: None,
            thinking: None,
            output_config: None,
            metadata: None,
        };

        let result = convert_request(&req);
        assert!(result.is_ok(), "连续 assistant 消息场景不应报错: {:?}", result.err());

        let state = result.unwrap().conversation_state;
        let mut found_tool_use = false;
        for msg in &state.history {
            if let Message::Assistant(assistant_msg) = msg
                && let Some(ref tool_uses) = assistant_msg.assistant_response_message.tool_uses
                    && tool_uses.iter().any(|t| t.tool_use_id == "toolu_01XYZ") {
                        found_tool_use = true;
                        break;
                    }
        }
        assert!(found_tool_use, "合并后的 assistant 消息应包含 tool_use");
    }
}
