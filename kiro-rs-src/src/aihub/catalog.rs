//! AIHub 模型目录与计价
//!
//! 目录来自官网模型页背后的公开定价接口（`/api/models/pricing`），不需要 Key 或登录。
//! 价格单位是 USD / 百万 token，`discount` 是折扣系数（缺省为 1）。

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

/// 官网定价接口：`{"success":true,"data":{"total":N,"models":[...]}}`
pub const CATALOG_URL: &str = "https://aihub.yeahmobi.com/api/models/pricing";
/// 只有文本模型走对话接口，目录里其余类型（图像、视频、向量……）不进 `/v1/models`
pub const CHAT_MODEL_TYPE: &str = "LLM";
const CUSTOM_CHANNEL: &str = "CUSTOM";
/// 与管理页的 ID 输入长度一致。
pub const MAX_CUSTOM_MODEL_ID_BYTES: usize = 200;
/// 峰谷分档里的峰时档：时段划分页面上没给，按峰时价估，宁高勿低
const PEAK_TIER_LABEL: &str = "peak";
const TOKENS_PER_PRICE_UNIT: f64 = 1_000_000.0;

/// 页面里缺省字段写成字符串 `"$undefined"`；数字以外的值一律当缺省
fn lenient_f64<'de, D: Deserializer<'de>>(d: D) -> Result<Option<f64>, D::Error> {
    Ok(Value::deserialize(d)?.as_f64())
}

fn lenient_tiers<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<PriceTier>, D::Error> {
    let value = Value::deserialize(d)?;
    Ok(serde_json::from_value(value).unwrap_or_default())
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PriceTier {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub price: f64,
    #[serde(default)]
    pub min_tokens: i64,
    /// 0 表示不封顶
    #[serde(default)]
    pub max_tokens: i64,
}

/// 目录里的一个模型（字段名与官网数据一致）
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogModel {
    /// 调用名（短名）
    pub model_name: String,
    /// 带厂商前缀的别名，同样可用于调用
    #[serde(default)]
    pub alias: String,
    #[serde(default)]
    pub model_type: String,
    #[serde(default)]
    pub channel: String,
    #[serde(default)]
    pub is_thinking: bool,
    #[serde(default = "enabled_default")]
    pub enabled: bool,
    #[serde(default, deserialize_with = "lenient_f64", skip_serializing_if = "Option::is_none")]
    pub input_price: Option<f64>,
    #[serde(default, deserialize_with = "lenient_f64", skip_serializing_if = "Option::is_none")]
    pub output_price: Option<f64>,
    #[serde(default, deserialize_with = "lenient_f64", skip_serializing_if = "Option::is_none")]
    pub cached_input_price: Option<f64>,
    #[serde(default, deserialize_with = "lenient_f64", skip_serializing_if = "Option::is_none")]
    pub cached_write_price: Option<f64>,
    #[serde(default, deserialize_with = "lenient_f64", skip_serializing_if = "Option::is_none")]
    pub discount: Option<f64>,
    #[serde(default, deserialize_with = "lenient_tiers", skip_serializing_if = "Vec::is_empty")]
    pub input_tiers: Vec<PriceTier>,
    #[serde(default, deserialize_with = "lenient_tiers", skip_serializing_if = "Vec::is_empty")]
    pub output_tiers: Vec<PriceTier>,
}

fn enabled_default() -> bool {
    true
}

/// 自定义模型的调用名只接受不含空白的可打印 ASCII，允许渠道前缀、版本和档位后缀。
pub fn valid_custom_model_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= MAX_CUSTOM_MODEL_ID_BYTES && id.bytes().all(|b| b.is_ascii_graphic())
}

/// AIHub 支持的三种文本协议。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Protocol {
    Anthropic,
    #[default]
    Chat,
    Responses,
}

/// 只保存测试返回的模型信息和用量，不保存生成内容或上游错误原文。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelTest {
    pub protocol: Protocol,
    pub tested_ms: i64,
    pub elapsed_ms: u64,
    pub info: Option<ModelTestInfo>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelTestInfo {
    pub returned_model: Option<String>,
    pub context_window: Option<i64>,
    pub usage: Option<Usage>,
}

/// 针对同一个上游模型 ID 查到的规格和报价。未知值留空。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelMetadata {
    pub context_window: Option<i64>,
    pub pricing: Option<CatalogModel>,
}

pub fn reported_context_window(row: &Value) -> Option<i64> {
    ["max_input_tokens", "maxInputTokens", "context_window", "contextWindow", "context_length", "contextLength"]
        .into_iter().filter_map(|field| row[field].as_i64()).filter(|&tokens| tokens > 0).min()
}

/// 兼容模型详情和列表，只采信精确 ID / 别名。公开价形状中的 TOKEN/USD 表示美元每百万 token。
pub fn gateway_model_metadata(body: &Value, name: &str) -> Option<ModelMetadata> {
    let matches = |row: &&Value| {
        ["id", "modelName", "alias"].into_iter().any(|field| row[field].as_str() == Some(name))
    };
    let data = body.get("data").unwrap_or(body);
    let row = match data.as_array().or_else(|| data["models"].as_array()) {
        Some(rows) => rows.iter().find(matches)?,
        None => std::iter::once(data).find(matches)?,
    };
    let context_window = reported_context_window(row);
    let pricing = (|| {
        if row["currency"] != "USD" || row["chargingMethod"] != "TOKEN" {
            return None;
        }
        let price = |field: &str| row[field].as_f64().filter(|&v| v.is_finite() && v >= 0.0);
        let mut model = CatalogModel::custom(name, Some(price("inputPrice")?), Some(price("outputPrice")?));
        model.cached_input_price = price("cachedInputPrice");
        model.cached_write_price = price("cachedWritePrice");
        model.discount = price("discount");
        Some(model)
    })();
    (context_window.is_some() || pricing.is_some()).then_some(ModelMetadata { context_window, pricing })
}

/// 一次请求的 token 用量，四项互不重叠（`input` 不含缓存读写）
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
}

impl Usage {
    pub fn is_empty(&self) -> bool {
        self.input == 0 && self.output == 0 && self.cache_read == 0 && self.cache_write == 0
    }

    /// 流式事件里同一项会出现多次（如 message_start 与 message_delta），取各项最大值
    pub fn merge_max(&mut self, other: Usage) {
        self.input = self.input.max(other.input);
        self.output = self.output.max(other.output);
        self.cache_read = self.cache_read.max(other.cache_read);
        self.cache_write = self.cache_write.max(other.cache_write);
    }

    fn prompt_total(&self) -> i64 {
        self.input.saturating_add(self.cache_read).saturating_add(self.cache_write)
    }
}

/// 选档：按输入长度分档的取命中区间；峰谷分档取峰时；都没有就用基础价
fn tier_price(tiers: &[PriceTier], prompt_tokens: i64, base: Option<f64>) -> Option<f64> {
    if tiers.is_empty() {
        return base;
    }
    if let Some(peak) = tiers.iter().find(|t| t.label.as_deref() == Some(PEAK_TIER_LABEL)) {
        return Some(peak.price);
    }
    tiers.iter()
        .find(|t| prompt_tokens > t.min_tokens && (t.max_tokens == 0 || prompt_tokens <= t.max_tokens))
        .or_else(|| tiers.last())
        .map(|t| t.price)
        .or(base)
}

impl CatalogModel {
    pub fn custom(name: &str, input_price: Option<f64>, output_price: Option<f64>) -> Self {
        Self {
            model_name: name.to_owned(),
            alias: String::new(),
            model_type: CHAT_MODEL_TYPE.into(),
            channel: CUSTOM_CHANNEL.into(),
            is_thinking: false,
            enabled: false,
            input_price,
            output_price,
            cached_input_price: None,
            cached_write_price: None,
            discount: None,
            input_tiers: vec![],
            output_tiers: vec![],
        }
    }

    pub fn is_chat(&self) -> bool {
        self.model_type == CHAT_MODEL_TYPE
    }

    /// 估算费用（USD）；没有输入或输出单价时返回 None（不记费用，只记 token）
    pub fn cost(&self, usage: &Usage) -> Option<f64> {
        let prompt = usage.prompt_total();
        let input = tier_price(&self.input_tiers, prompt, self.input_price)?;
        let output = tier_price(&self.output_tiers, prompt, self.output_price)?;
        let cache_read = self.cached_input_price.unwrap_or(input);
        let cache_write = self.cached_write_price.unwrap_or(input);
        let raw = usage.input as f64 * input
            + usage.output as f64 * output
            + usage.cache_read as f64 * cache_read
            + usage.cache_write as f64 * cache_write;
        let cost = raw / TOKENS_PER_PRICE_UNIT * self.discount.unwrap_or(1.0);
        (cost.is_finite() && cost >= 0.0).then_some(cost)
    }
}

/// 解析定价接口的响应体
pub fn parse_catalog(body: &Value) -> anyhow::Result<Vec<CatalogModel>> {
    anyhow::ensure!(body["success"] == Value::Bool(true), "定价接口返回失败: {}", body["error"]);
    let models: Vec<CatalogModel> = serde_json::from_value(body["data"]["models"].clone())
        .map_err(|e| anyhow::anyhow!("解析模型字段失败: {e}"))?;
    anyhow::ensure!(!models.is_empty(), "模型列表为空");
    Ok(models)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gateway_metadata_requires_the_exact_route_and_an_explicit_price_unit() {
        let body = serde_json::json!({"data":[
            {"id":"provider/opus","max_input_tokens":1000000,"currency":"USD","chargingMethod":"TOKEN","inputPrice":4,"outputPrice":20},
            {"id":"internal/opus","max_input_tokens":200000,"inputPrice":7,"outputPrice":29},
        ]});
        let row = gateway_model_metadata(&body, "internal/opus").unwrap();
        assert_eq!(row.context_window, Some(200_000));
        assert!(row.pricing.is_none());
        assert!(gateway_model_metadata(&body, "opus").is_none());
    }

    fn model(json: Value) -> CatalogModel {
        serde_json::from_value(json).unwrap()
    }

    #[test]
    fn parses_pricing_api_response() {
        let body = serde_json::json!({"success":true,"data":{"total":1,"models":[{"modelName":"qwen-plus","alias":"alibaba/qwen-plus",
            "isThinking":false,"modelType":"LLM","channel":"QWEN","enabled":true,"discount":1,"inputPrice":0.11,"outputPrice":0.28,
            "cachedInputPrice":null,"inputTiers":null}]}});
        let models = parse_catalog(&body).unwrap();
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].model_name, "qwen-plus");
        assert_eq!(models[0].alias, "alibaba/qwen-plus");
        assert_eq!(models[0].input_price, Some(0.11));
        assert_eq!(models[0].cached_input_price, None);
        assert!(models[0].input_tiers.is_empty());
        assert!(models[0].is_chat());
        assert!(parse_catalog(&serde_json::json!({"success":false,"error":"x"})).is_err());
        assert!(parse_catalog(&serde_json::json!({"success":true,"data":{"models":[]}})).is_err());
    }

    #[test]
    fn cost_uses_cache_prices_discount_and_tiers() {
        let m = model(serde_json::json!({"modelName":"m","inputPrice":2.0,"outputPrice":10.0,
            "cachedInputPrice":0.2,"cachedWritePrice":2.5,"discount":0.5}));
        let usage = Usage { input: 1_000_000, output: 100_000, cache_read: 1_000_000, cache_write: 0 };
        // (2 + 1 + 0.2) * 0.5
        assert!((m.cost(&usage).unwrap() - 1.6).abs() < 1e-9);

        let tiered = model(serde_json::json!({"modelName":"t","inputPrice":2.0,"outputPrice":10.0,
            "inputTiers":[{"price":2,"minTokens":0,"maxTokens":272000},{"price":4,"minTokens":272000,"maxTokens":1000000}],
            "outputTiers":[{"price":10,"minTokens":0,"maxTokens":272000},{"price":15,"minTokens":272000,"maxTokens":1000000}]}));
        let long = Usage { input: 300_000, output: 1_000_000, ..Default::default() };
        assert!((tiered.cost(&long).unwrap() - (0.3 * 4.0 + 15.0)).abs() < 1e-9);
        let short = Usage { input: 1_000_000 / 10, output: 0, ..Default::default() };
        assert!((tiered.cost(&short).unwrap() - 0.2).abs() < 1e-9);

        let peak = model(serde_json::json!({"modelName":"p","inputPrice":0.15,"outputPrice":0.6,
            "inputTiers":[{"label":"off_peak","price":0.15},{"label":"peak","price":0.3}],
            "outputTiers":[{"label":"off_peak","price":0.6},{"label":"peak","price":1.2}]}));
        let u = Usage { input: 1_000_000, output: 1_000_000, ..Default::default() };
        assert!((peak.cost(&u).unwrap() - 1.5).abs() < 1e-9);

        let unpriced = model(serde_json::json!({"modelName":"x","outputPrice":1.0}));
        assert_eq!(unpriced.cost(&u), None);
    }
}

/// 拉真实官网页面验证解析；联网才能跑：`cargo test --lib aihub::catalog -- --ignored`
#[cfg(test)]
mod live_tests {
    #[tokio::test]
    #[ignore]
    async fn parses_live_catalog() {
        let body: serde_json::Value = reqwest::get(super::CATALOG_URL).await.unwrap().json().await.unwrap();
        let models = super::parse_catalog(&body).unwrap();
        let chat = models.iter().filter(|m| m.is_chat()).count();
        assert!(chat > 50, "文本模型只有 {chat} 个");
        assert!(models.iter().filter(|m| m.is_chat()).all(|m| !m.model_name.is_empty()));
        println!("目录 {} 个模型，文本 {chat} 个", models.len());
    }
}
