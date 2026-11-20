//! AIHub 控制台的官方用量（`/api/ecagent/usage`、`/api/ecagent/call-detail`）
//!
//! 这个接口只认网页登录态（飞书授权后种下的 Cookie），API Key 查不了；
//! Cookie 由用户从浏览器复制粘贴，只存钥匙串。返回按 Key 汇总的官方计费金额（1 积分 = 1 USD）。
//! 控制台按北京时间切分日期；逐次调用明细带每次请求的官方扣费，用来补齐没有公开单价的模型。

use chrono::{FixedOffset, NaiveDateTime, TimeZone};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::catalog::Usage;
use super::store::PendingRequest;

const USAGE_URL: &str = "https://aihub.yeahmobi.com/api/ecagent/usage";
const CALL_DETAIL_URL: &str = "https://aihub.yeahmobi.com/api/ecagent/call-detail";
const ME_URL: &str = "https://aihub.yeahmobi.com/api/auth/me";
/// 「累计」取这天之后的全部用量；早于 AIHub 上线即可
pub const ALL_TIME_START_DATE: &str = "2024-01-01";
/// 调用明细每页条数（控制台接受的上限）
pub const CALL_PAGE_SIZE: u32 = 100;
/// 控制台的日期和调用时间都是北京时间
const CONSOLE_UTC_OFFSET_SECS: i32 = 8 * 3600;
const CONSOLE_DATE_FORMAT: &str = "%Y-%m-%d";
const CALL_TIME_FORMAT: &str = "%Y-%m-%d %H:%M:%S";
const CALL_SUCCESS: &str = "SUCCESS";
/// 本地记账时间与官方调用时间允许的偏差（含请求耗时与时钟误差）
pub const MATCH_WINDOW_MS: i64 = 10 * 60 * 1000;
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

fn with_auth(request: reqwest::RequestBuilder, cookie: &str) -> reqwest::RequestBuilder {
    let mut request = request.header(reqwest::header::COOKIE, cookie).header(reqwest::header::ACCEPT, "application/json");
    if let Some(token) = pex_token(cookie) {
        request = request.header(PEX_TOKEN_HEADER, token);
    }
    request
}

fn request(client: &reqwest::Client, url: &str, cookie: &str) -> reqwest::RequestBuilder {
    with_auth(client.get(url), cookie)
}

fn console_offset() -> FixedOffset {
    FixedOffset::east_opt(CONSOLE_UTC_OFFSET_SECS).expect("北京时间偏移合法")
}

/// 毫秒时间戳对应的控制台日期（北京时间）
pub fn console_date(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms).unwrap_or_default()
        .with_timezone(&console_offset()).format(CONSOLE_DATE_FORMAT).to_string()
}

pub fn console_today() -> String {
    console_date(chrono::Utc::now().timestamp_millis())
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
    let num = |v: &Value| v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse().ok())).unwrap_or(0.0);
    let keys = rows.iter().map(|r| OfficialKeyUsage {
        id: r["id"].as_str().map(str::to_string).or_else(|| r["id"].as_i64().map(|n| n.to_string())).unwrap_or_default(),
        key_prefix: r["keyPrefix"].as_str().unwrap_or_default().trim().to_string(),
        name: r["name"].as_str().map(str::to_string),
        total_credits: num(&r["totalCredits"]),
        total_tokens: num(&r["totalTokens"]) as i64,
        total_requests: num(&r["totalRequests"]) as i64,
    }).collect();
    Ok(OfficialUsage {
        credits_balance: num(&data["creditsBalance"]),
        total_credits_used: num(&data["totalCreditsUsed"]),
        keys,
    })
}

/// 拉取 `ALL_TIME_START_DATE` 到今天的累计用量（账户余额、全部 Key 的历史总额）
pub async fn fetch_usage(client: &reqwest::Client, cookie: &str) -> Result<OfficialUsage, OfficialError> {
    fetch_usage_between(client, cookie, ALL_TIME_START_DATE, &console_today()).await
}

/// 拉取指定日期区间（北京时间，含首尾）的用量
pub async fn fetch_usage_between(client: &reqwest::Client, cookie: &str, start: &str, end: &str) -> Result<OfficialUsage, OfficialError> {
    let url = format!("{USAGE_URL}?startDate={start}&endDate={end}");
    parse_usage(&get_json(request(client, &url, cookie)).await?)
}

/// 一次成功调用的官方记录
#[derive(Debug, Clone, PartialEq)]
pub struct OfficialCall {
    pub model: String,
    pub at_ms: i64,
    pub prompt_tokens: i64,
    pub cached_tokens: i64,
    pub cache_write_tokens: i64,
    pub completion_tokens: i64,
    pub cost_usd: f64,
}

#[derive(Debug, Default)]
pub struct CallPage {
    pub calls: Vec<OfficialCall>,
    /// 本页原始条数（含失败调用），用来判断是否还有下一页
    pub rows: usize,
    /// 本页最早一条的时间；明细按时间倒序
    pub oldest_ms: Option<i64>,
}

fn call_time(row: &Value) -> Option<i64> {
    let at = NaiveDateTime::parse_from_str(row["reTime"].as_str()?, CALL_TIME_FORMAT).ok()?;
    Some(console_offset().from_local_datetime(&at).single()?.timestamp_millis())
}

pub fn parse_calls(body: &Value) -> Result<CallPage, OfficialError> {
    let rows = body["data"]["items"].as_array()
        .ok_or_else(|| OfficialError::Other("调用明细里没有 items，控制台接口可能变了".into()))?;
    let int = |v: &Value| v.as_i64().unwrap_or(0).max(0);
    let calls = rows.iter().filter(|r| r["status"] == CALL_SUCCESS).filter_map(|r| Some(OfficialCall {
        model: r["model"].as_str()?.to_string(),
        at_ms: call_time(r)?,
        prompt_tokens: int(&r["promptTokens"]),
        cached_tokens: int(&r["cachedTokens"]),
        cache_write_tokens: int(&r["cacheWriteTokens"]),
        completion_tokens: int(&r["completionTokens"]),
        cost_usd: r["costUsd"].as_f64().filter(|c| c.is_finite() && *c >= 0.0)?,
    })).collect();
    Ok(CallPage { calls, rows: rows.len(), oldest_ms: rows.iter().filter_map(call_time).min() })
}

/// 一个 Key 在日期区间内的逐次调用（第 `page` 页，从 1 开始）。
/// 控制台按完整 Key 过滤；Key 只发给签发它的 AIHub，不写日志
pub async fn fetch_call_page(client: &reqwest::Client, cookie: &str, api_key: &str, start: &str, end: &str, page: u32)
    -> Result<CallPage, OfficialError> {
    let body = serde_json::json!({
        "startDate": start, "endDate": end, "page": page, "pageSize": CALL_PAGE_SIZE, "apikey": api_key,
    });
    parse_calls(&get_json(with_auth(client.post(CALL_DETAIL_URL), cookie).json(&body)).await?)
}

fn same_prompt(usage: &Usage, call: &OfficialCall) -> bool {
    let local = usage.input + usage.cache_read + usage.cache_write;
    call.prompt_tokens == local || call.prompt_tokens == usage.input
        || call.prompt_tokens + call.cached_tokens + call.cache_write_tokens == local
}

/// 把留底的请求逐条对上官方调用：模型、输出 token、输入 token 一致，时间相差不超过窗口，取时间最近的。
/// 每条官方调用只用一次（`used` 记录占用）；返回 (留底 id, 官方扣费)
pub fn match_pending(pending: &[PendingRequest], calls: &[OfficialCall], used: &mut [bool]) -> Vec<(i64, f64)> {
    let mut settled = Vec::new();
    for request in pending {
        let best = calls.iter().enumerate()
            .filter(|(i, c)| !used[*i] && c.model == request.model && c.completion_tokens == request.usage.output
                && same_prompt(&request.usage, c) && (c.at_ms - request.at_ms).abs() <= MATCH_WINDOW_MS)
            .min_by_key(|(_, c)| (c.at_ms - request.at_ms).abs());
        if let Some((i, call)) = best {
            used[i] = true;
            settled.push((request.id, call.cost_usd));
        }
    }
    settled
}

/// 留底之前的未计价请求没有模型名，只在能确定对应关系时整体补齐：
/// 候选官方调用条数与本地未计价次数恰好相等，且 token 合计不超过本地累计
pub fn legacy_cost(requests: i64, candidates: &[&OfficialCall], local: &Usage) -> Option<f64> {
    if requests <= 0 || candidates.len() as i64 != requests {
        return None;
    }
    let prompt: i64 = candidates.iter().map(|c| c.prompt_tokens).sum();
    let completion: i64 = candidates.iter().map(|c| c.completion_tokens).sum();
    (prompt <= local.input + local.cache_read + local.cache_write && completion <= local.output)
        .then(|| candidates.iter().map(|c| c.cost_usd).sum())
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

    fn call(model: &str, time: &str, prompt: i64, completion: i64, cost: f64) -> Value {
        json!({"reTime": time, "model": model, "status": "SUCCESS", "promptTokens": prompt, "cachedTokens": 0,
               "cacheWriteTokens": 0, "completionTokens": completion, "costUsd": cost})
    }

    #[test]
    fn parses_calls_in_beijing_time_and_skips_failures() {
        let body = json!({"success": true, "data": {"total": 3, "items": [
            call("m-haiku", "2026-11-20 15:10:15", 1899, 1, 0.000024),
            {"reTime": "2026-11-20 10:30:00", "model": "m-haiku", "status": "ERROR", "costUsd": 0.0},
            call("m-opus", "2026-11-20 10:28:23", 1899, 1, 0.000777),
        ]}});
        let page = parse_calls(&body).unwrap();
        assert_eq!((page.rows, page.calls.len()), (3, 2), "失败调用不参与对账，但计入分页条数");
        let expected = chrono::DateTime::parse_from_rfc3339("2026-11-20T10:28:23+08:00").unwrap().timestamp_millis();
        assert_eq!(page.calls[1].at_ms, expected);
        assert_eq!(page.oldest_ms, Some(expected));
        assert_eq!(console_date(expected), "2026-11-20");
        // 北京时间 0 点前后跨日
        let late = chrono::DateTime::parse_from_rfc3339("2026-11-20T23:59:00+08:00").unwrap().timestamp_millis();
        assert_eq!(console_date(late + 60_000), "2026-11-21");
        assert!(parse_calls(&json!({"success": true, "data": {}})).is_err());
    }

    #[test]
    fn settles_pending_requests_one_to_one_by_model_tokens_and_time() {
        let calls = parse_calls(&json!({"data": {"items": [
            call("m-haiku", "2026-11-20 15:10:15", 1899, 1, 0.000024),
            call("m-haiku", "2026-11-20 10:28:32", 1898, 1, 0.000023),
            call("m-opus", "2026-11-20 10:28:23", 1899, 1, 0.000777),
        ]}})).unwrap().calls;
        let at = |t: &str| chrono::DateTime::parse_from_rfc3339(t).unwrap().timestamp_millis();
        let usage = |input, output| Usage { input, output, ..Default::default() };
        let pending = vec![
            PendingRequest { id: 1, model: "m-opus".into(), usage: usage(1899, 1), at_ms: at("2026-11-20T10:28:26+08:00") },
            PendingRequest { id: 2, model: "m-haiku".into(), usage: usage(1898, 1), at_ms: at("2026-11-20T10:28:34+08:00") },
            // 时间差超过窗口：不对应
            PendingRequest { id: 3, model: "m-haiku".into(), usage: usage(1899, 1), at_ms: at("2026-11-20T16:00:00+08:00") },
            // 模型不同：不对应
            PendingRequest { id: 4, model: "m-sonnet".into(), usage: usage(1899, 1), at_ms: at("2026-11-20T15:10:16+08:00") },
        ];
        let mut used = vec![false; calls.len()];
        assert_eq!(match_pending(&pending, &calls, &mut used), vec![(1, 0.000777), (2, 0.000023)]);
        assert_eq!(used, [false, true, true], "每条官方调用只用一次");

        let rest: Vec<&OfficialCall> = calls.iter().zip(&used).filter(|(_, u)| !**u).map(|(c, _)| c).collect();
        assert_eq!(legacy_cost(1, &rest, &usage(1899, 1)), Some(0.000024));
        assert_eq!(legacy_cost(2, &rest, &usage(9999, 9)), None, "条数不等不补齐");
        assert_eq!(legacy_cost(1, &rest, &usage(100, 1)), None, "官方 token 超过本地累计不补齐");
    }
}
