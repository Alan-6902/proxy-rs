//! AIHub 控制台的官方用量（`/api/ecagent/usage`）
//!
//! 这个接口只认网页登录态（飞书授权后种下的 Cookie），API Key 查不了；
//! Cookie 由用户从浏览器复制粘贴，只存钥匙串。返回按 Key 汇总的官方计费金额（1 积分 = 1 USD）。
//! 控制台的日期区间按 UTC 计算。

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;

const USAGE_URL: &str = "https://aihub.yeahmobi.com/api/ecagent/usage";
const ME_URL: &str = "https://aihub.yeahmobi.com/api/auth/me";
/// 「累计」取这天之后的全部用量；早于 AIHub 上线即可
pub const ALL_TIME_START_DATE: &str = "2024-01-01";
const CONSOLE_DATE_FORMAT: &str = "%Y-%m-%d";
/// 控制台前端从 Cookie 里取这个值放进同名请求头
const PEX_TOKEN_NAMES: [&str; 2] = ["Ad-Pex-Token", "ad-pex-token"];
const PEX_TOKEN_HEADER: &str = "Ad-Pex-Token";
const COOKIE_PREFIX: &str = "cookie:";

/// 一个 Key 的官方累计
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficialKeyUsage {
    /// 控制台里的 Key ID
    #[serde(default)]
    pub id: String,
    pub key_prefix: String,
    pub name: Option<String>,
    pub total_credits: f64,
    pub total_tokens: i64,
    pub total_requests: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficialUsage {
    pub credits_balance: f64,
    pub total_credits_used: f64,
    pub keys: Vec<OfficialKeyUsage>,
}

#[derive(Debug)]
pub enum OfficialError {
    /// 401 / UNAUTHORIZED：Cookie 失效，需要重新粘贴
    Unauthorized,
    /// 粘贴的内容不是 Cookie
    Invalid(String),
    Other(String),
}

impl std::fmt::Display for OfficialError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            OfficialError::Unauthorized => f.write_str("登录已过期或 Cookie 无效，请在浏览器重新登录 AIHub 后复制新的 Cookie"),
            OfficialError::Invalid(m) | OfficialError::Other(m) => f.write_str(m),
        }
    }
}

/// 整理用户粘贴的内容：去掉开发者工具里带出来的 `cookie:` 前缀和换行
pub fn normalize_cookie(raw: &str) -> Option<String> {
    let mut text = raw.trim();
    if text.len() >= COOKIE_PREFIX.len() && text[..COOKIE_PREFIX.len()].eq_ignore_ascii_case(COOKIE_PREFIX) {
        text = text[COOKIE_PREFIX.len()..].trim();
    }
    let cookie: String = text.split(['\r', '\n']).map(str::trim).filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" ");
    (cookie.contains('=')).then_some(cookie)
}

fn pex_token(cookie: &str) -> Option<&str> {
    cookie.split(';').map(str::trim).find_map(|pair| {
        let (name, value) = pair.split_once('=')?;
        PEX_TOKEN_NAMES.contains(&name.trim()).then_some(value.trim())
    })
}

fn request(client: &reqwest::Client, url: &str, cookie: &str) -> reqwest::RequestBuilder {
    let request = client.get(url).header(reqwest::header::COOKIE, cookie).header(reqwest::header::ACCEPT, "application/json");
    match pex_token(cookie) {
        Some(token) => request.header(PEX_TOKEN_HEADER, token),
        None => request,
    }
}

/// 毫秒时间戳对应的控制台日期。控制台按 UTC 切日（北京时间 8 点换日）
pub fn console_date(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms).unwrap_or_default().format(CONSOLE_DATE_FORMAT).to_string()
}

pub fn console_today() -> String {
    console_date(Utc::now().timestamp_millis())
}

async fn get_json(request: reqwest::RequestBuilder) -> Result<Value, OfficialError> {
    let response = request.send().await.map_err(|e| OfficialError::Other(format!("请求 AIHub 控制台失败: {e}")))?;
    let status = response.status();
    let body: Value = response.json().await.unwrap_or(Value::Null);
    if status == reqwest::StatusCode::UNAUTHORIZED || body["code"] == "UNAUTHORIZED" {
        return Err(OfficialError::Unauthorized);
    }
    if !status.is_success() || body["success"] != Value::Bool(true) {
        let reason = body["error"].as_str().map(str::to_string).unwrap_or_else(|| format!("HTTP {status}"));
        return Err(OfficialError::Other(format!("AIHub 控制台返回失败: {reason}")));
    }
    Ok(body)
}

pub fn parse_usage(body: &Value) -> Result<OfficialUsage, OfficialError> {
    let data = &body["data"];
    let rows = data["keyUsage"].as_array()
        .ok_or_else(|| OfficialError::Other("用量数据里没有 keyUsage，控制台接口可能变了".into()))?;
    let number = |v: &Value| v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse().ok()))
        .filter(|n| n.is_finite());
    let keys = rows.iter().filter_map(|r| Some(OfficialKeyUsage {
        id: r["id"].as_str().filter(|id| !id.is_empty()).map(str::to_string)
            .or_else(|| r["id"].as_i64().map(|n| n.to_string()))?,
        key_prefix: r["keyPrefix"].as_str().unwrap_or_default().trim().to_string(),
        name: r["name"].as_str().map(str::to_string),
        total_credits: number(&r["totalCredits"])?,
        total_tokens: number(&r["totalTokens"]).unwrap_or_default() as i64,
        total_requests: number(&r["totalRequests"]).unwrap_or_default() as i64,
    })).collect();
    Ok(OfficialUsage {
        credits_balance: number(&data["creditsBalance"]).unwrap_or_default(),
        total_credits_used: number(&data["totalCreditsUsed"]).unwrap_or_default(),
        keys,
    })
}

/// 拉取 `ALL_TIME_START_DATE` 到今天的累计用量（账户余额、全部 Key 的历史总额）
pub async fn fetch_usage(client: &reqwest::Client, cookie: &str) -> Result<OfficialUsage, OfficialError> {
    fetch_usage_between(client, cookie, ALL_TIME_START_DATE, &console_today()).await
}

/// 拉取指定日期区间（UTC 日期，含首尾）的用量
pub async fn fetch_usage_between(client: &reqwest::Client, cookie: &str, start: &str, end: &str) -> Result<OfficialUsage, OfficialError> {
    let url = format!("{USAGE_URL}?startDate={start}&endDate={end}");
    parse_usage(&get_json(request(client, &url, cookie)).await?)
}

/// 当前登录账号的邮箱（只用于页面显示「已登录为 …」）；拿不到不算错误
pub async fn fetch_email(client: &reqwest::Client, cookie: &str) -> Option<String> {
    let body = get_json(request(client, ME_URL, cookie)).await.ok()?;
    body["data"]["user"]["email"].as_str().map(str::to_string)
}

/// 掩码字符：控制台显示的 Key 片段可能是 `sk-abc…`、`sk-abc...` 或 `sk-ab****wxyz`
const MASK_CHARS: [char; 3] = ['…', '*', '.'];
/// 已知的头部太短时不对应，免得误配
const MIN_MATCH_HEAD_CHARS: usize = 4;

/// 把官方显示的 Key 片段拆成「已知头部 + 已知尾部」
fn prefix_parts(prefix: &str) -> (&str, &str) {
    match (prefix.find(MASK_CHARS), prefix.rfind(MASK_CHARS)) {
        (Some(first), Some(last)) => {
            let tail_start = last + prefix[last..].chars().next().map_or(1, char::len_utf8);
            (&prefix[..first], &prefix[tail_start..])
        }
        _ => (prefix, ""),
    }
}

/// 按片段把官方记录对应到本地 Key：头部太短或命中多个本地 Key 时不对应
pub fn match_prefix<'a>(prefix: &str, secrets: impl Iterator<Item = (i64, &'a str)>) -> Option<i64> {
    let (head, tail) = prefix_parts(prefix);
    if head.chars().count() < MIN_MATCH_HEAD_CHARS {
        return None;
    }
    let mut hits = secrets
        .filter(|(_, s)| s.starts_with(head) && s.ends_with(tail) && s.len() >= head.len() + tail.len())
        .map(|(id, _)| id);
    let first = hits.next()?;
    hits.next().is_none().then_some(first)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn normalizes_pasted_cookie_and_reads_pex_token() {
        let c = normalize_cookie("Cookie: a=1;\n Ad-Pex-Token=tok-9; b=2\n").unwrap();
        assert_eq!(c, "a=1; Ad-Pex-Token=tok-9; b=2");
        assert_eq!(pex_token(&c), Some("tok-9"));
        assert_eq!(normalize_cookie("   "), None);
        assert_eq!(normalize_cookie("not a cookie"), None);
        assert_eq!(pex_token("a=1"), None);
    }

    #[test]
    fn parses_key_usage() {
        let body = json!({"success":true,"data":{"creditsBalance":12.5,"totalCreditsUsed":"7.25","totalKeys":2,
            "keyUsage":[{"id":"1","keyPrefix":"sk-abc123…","name":"主力","isActive":true,"totalCredits":5.0,"totalTokens":1000,"totalRequests":3},
                        {"id":"2","keyPrefix":"sk-zzz","totalCredits":2.25,"totalTokens":"20","totalRequests":1}]}});
        let u = parse_usage(&body).unwrap();
        assert_eq!(u.credits_balance, 12.5);
        assert_eq!(u.total_credits_used, 7.25);
        assert_eq!(u.keys[0].key_prefix, "sk-abc123…");
        assert_eq!(u.keys[0].name.as_deref(), Some("主力"));
        assert_eq!(u.keys[1].total_tokens, 20);
        assert!(parse_usage(&json!({"success":true,"data":{}})).is_err());
    }

    #[test]
    fn skips_keys_without_a_valid_official_amount() {
        let body = json!({"data":{"keyUsage":[
            {"id":"1","keyPrefix":"sk-alpha"},
            {"id":"2","keyPrefix":"sk-beta","totalCredits":"NaN"},
            {"id":"3","keyPrefix":"sk-gamma","totalCredits":"0"}
        ]}});
        let usage = parse_usage(&body).unwrap();
        assert_eq!(usage.keys.len(), 1);
        assert_eq!(usage.keys[0].id, "3");
        assert_eq!(usage.keys[0].total_credits, 0.0);
    }

    #[test]
    fn matches_unique_prefix_only() {
        let keys = [(1, "sk-abc123-full"), (2, "sk-abd999"), (3, "sk-abd111")];
        assert_eq!(match_prefix("sk-abc", keys.iter().copied()), Some(1));
        assert_eq!(match_prefix("sk-abc…", keys.iter().copied()), Some(1));
        assert_eq!(match_prefix("sk-abc1...", keys.iter().copied()), Some(1));
        assert_eq!(match_prefix("sk-ab****111", keys.iter().copied()), Some(3), "头尾都要对上");
        assert_eq!(match_prefix("sk-…", keys.iter().copied()), None, "头部太短不对应");
        assert_eq!(match_prefix("sk-abd", keys.iter().copied()), None, "命中多个不对应");
        assert_eq!(match_prefix("sk-xyz", keys.iter().copied()), None);
        assert_eq!(match_prefix("", keys.iter().copied()), None);
    }

    #[test]
    fn console_date_switches_at_utc_midnight() {
        let date = |time: &str| console_date(chrono::DateTime::parse_from_rfc3339(time).unwrap().timestamp_millis());
        assert_eq!(date("2026-11-21T07:59:00+08:00"), "2026-11-20");
        assert_eq!(date("2026-11-21T08:00:00+08:00"), "2026-11-21");
    }
}
