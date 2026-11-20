//! AIHub 模型目录与计价
//!
//! 目录来自官网公开的模型页（Next.js 服务端渲染，模型列表内嵌在 `self.__next_f.push` 数据里），
//! 不需要 Key。价格单位是 USD / 百万 token，`discount` 是折扣系数（缺省为 1）。

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

/// 官网模型页
pub const CATALOG_URL: &str = "https://aihub.yeahmobi.com/zh-CN/models";
/// 只有文本模型走对话接口，目录里其余类型（图像、视频、向量……）不进 `/v1/models`
pub const CHAT_MODEL_TYPE: &str = "LLM";
/// 峰谷分档里的峰时档：时段划分页面上没给，按峰时价估，宁高勿低
const PEAK_TIER_LABEL: &str = "peak";
const TOKENS_PER_PRICE_UNIT: f64 = 1_000_000.0;
const RSC_PUSH_PREFIX: &str = "self.__next_f.push(";
const RSC_PUSH_SUFFIX: &str = ")</script>";
const MODELS_MARKER: &str = "{\"models\":[";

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

/// 一次请求的 token 用量，四项互不重叠（`input` 不含缓存读写）
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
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
        self.input + self.cache_read + self.cache_write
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
        Some(raw / TOKENS_PER_PRICE_UNIT * self.discount.unwrap_or(1.0))
    }
}

/// 从官网模型页 HTML 里取出模型列表
pub fn parse_catalog_html(html: &str) -> anyhow::Result<Vec<CatalogModel>> {
    let mut payload = String::new();
    let mut rest = html;
    while let Some(start) = rest.find(RSC_PUSH_PREFIX) {
        let after = &rest[start + RSC_PUSH_PREFIX.len()..];
        let Some(end) = after.find(RSC_PUSH_SUFFIX) else { break };
        if let Ok(Value::Array(items)) = serde_json::from_str::<Value>(&after[..end])
            && let Some(Value::String(chunk)) = items.get(1)
        {
            payload.push_str(chunk);
        }
        rest = &after[end..];
    }
    let start = payload.find(MODELS_MARKER)
        .ok_or_else(|| anyhow::anyhow!("模型页里没有找到模型列表，官网结构可能变了"))?;
    let mut stream = serde_json::Deserializer::from_str(&payload[start..]).into_iter::<Value>();
    let wrapper = stream.next()
        .ok_or_else(|| anyhow::anyhow!("模型列表为空"))?
        .map_err(|e| anyhow::anyhow!("解析模型列表失败: {e}"))?;
    let models: Vec<CatalogModel> = serde_json::from_value(wrapper["models"].clone())
        .map_err(|e| anyhow::anyhow!("解析模型字段失败: {e}"))?;
    anyhow::ensure!(!models.is_empty(), "模型列表为空");
    Ok(models)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn model(json: Value) -> CatalogModel {
        serde_json::from_value(json).unwrap()
    }

    #[test]
    fn parses_models_embedded_in_next_payload() {
        let inner = r#"11:["$","$L30",null,{"models":[{"modelName":"qwen-plus","alias":"alibaba/qwen-plus","isThinking":false,"modelType":"LLM","channel":"QWEN","enabled":true,"discount":1,"inputPrice":0.11,"outputPrice":0.28,"cachedInputPrice":"$undefined","inputTiers":"$undefined"}]}]"#;
        let push = serde_json::to_string(&serde_json::json!([1, inner])).unwrap();
        let html = format!("<script>self.__next_f.push([1,\"x\"])</script><script>self.__next_f.push({push})</script>");
        let models = parse_catalog_html(&html).unwrap();
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].model_name, "qwen-plus");
        assert_eq!(models[0].alias, "alibaba/qwen-plus");
        assert_eq!(models[0].input_price, Some(0.11));
        assert_eq!(models[0].cached_input_price, None);
        assert!(models[0].input_tiers.is_empty());
        assert!(models[0].is_chat());
        assert!(parse_catalog_html("<html></html>").is_err());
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
        let html = reqwest::get(super::CATALOG_URL).await.unwrap().text().await.unwrap();
        let models = super::parse_catalog_html(&html).unwrap();
        let chat = models.iter().filter(|m| m.is_chat()).count();
        assert!(chat > 50, "文本模型只有 {chat} 个");
        assert!(models.iter().filter(|m| m.is_chat()).all(|m| !m.model_name.is_empty()));
        println!("目录 {} 个模型，文本 {chat} 个", models.len());
    }
}
