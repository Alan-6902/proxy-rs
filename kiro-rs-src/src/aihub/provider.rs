//! AIHub 调度：Key 按顺序使用、出错切下一个；上游内网优先、连不上切外网；模型目录定时更新

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use parking_lot::{Mutex, RwLock};
use serde::Serialize;
use serde_json::Value;

use super::catalog::{self, CatalogModel, ModelMetadata, ModelTest, Usage};
use super::official::{self, OfficialError, OfficialKeyUsage};
use super::store::{AihubKey, AihubKeyView, AihubStore, CatalogCache, ModelOverride, ModelOverrides, RequestRecord};
use crate::kiro::account_store::now_ms;

/// 上游地址，按优先级排列：内网优先，外网备用（两者都是明文 HTTP）
const DEFAULT_UPSTREAMS: [(&str, &str); 2] = [
    ("内网", "http://10.61.111.72:80"),
    ("外网", "http://49.0.206.228:80"),
];
/// 内网连不上之后多久再试内网
const UPSTREAM_DOWN_SECS: i64 = 300;
const CONNECT_TIMEOUT_SECS: u64 = 5;
/// 两次读到数据之间的最长间隔；非流式请求等整段响应也受它约束
const READ_IDLE_TIMEOUT_SECS: u64 = 600;
const CATALOG_TIMEOUT_SECS: u64 = 30;
const MODEL_INFO_TIMEOUT: Duration = Duration::from_secs(8);
const MODEL_INFO_MAX_BYTES: usize = 2 * 1024 * 1024;
const UPSTREAM_MODELS_PATH: &str = "/v1/models";
/// 目录多久更新一次
const CATALOG_REFRESH_SECS: i64 = 6 * 3600;
/// 目录更新失败后多久重试
const CATALOG_RETRY_SECS: u64 = 600;
/// 官方用量多久同步一次
const OFFICIAL_SYNC_SECS: u64 = 600;
/// 启动后等多久做第一次同步（先让服务就绪）
const OFFICIAL_FIRST_SYNC_DELAY_SECS: u64 = 5;
/// 补齐本地估算时最多翻几页逐次调用明细（每页 100 条）
const MAX_CALL_PAGES: u32 = 10;
const KEY_INVALID_COOLDOWN_SECS: i64 = 1800;
const RATE_LIMIT_COOLDOWN_SECS: i64 = 60;
const CREDITS_COOLDOWN_SECS: i64 = 3600;
const MS_PER_SEC: i64 = 1000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Upstream {
    pub label: String,
    pub base_url: String,
}

pub fn default_upstreams() -> Vec<Upstream> {
    DEFAULT_UPSTREAMS.iter().map(|(label, url)| Upstream { label: label.to_string(), base_url: url.to_string() }).collect()
}

/// 一次上游调用失败的分类，决定是否换 Key、Key 冷却多久、回给客户端什么状态码
#[derive(Debug, Clone)]
pub enum Failure {
    /// 请求本身有问题（参数、模型名），换 Key 也没用
    Client { status: u16, message: String },
    /// Key 无效或被拒
    KeyInvalid(String),
    /// 限流（网关 429、上游限流、模型对账号限流）
    RateLimited { message: String, retry_after_secs: Option<u64> },
    /// 当日预算超额
    Budget(String),
    /// 积分不足
    Credits(String),
    /// 上游临时故障，换 Key 重试
    Upstream(String),
    /// 内网外网都连不上
    Network(String),
    /// 没有能用的 Key
    NoKeys { message: String, retry_after_secs: Option<u64> },
}

impl Failure {
    pub fn message(&self) -> &str {
        match self {
            Failure::Client { message, .. } | Failure::RateLimited { message, .. } | Failure::NoKeys { message, .. } => message,
            Failure::KeyInvalid(m) | Failure::Budget(m) | Failure::Credits(m) | Failure::Upstream(m) | Failure::Network(m) => m,
        }
    }

    /// 换下一个 Key 是否可能成功
    pub fn try_next_key(&self) -> bool {
        matches!(self, Failure::KeyInvalid(_) | Failure::RateLimited { .. } | Failure::Budget(_)
            | Failure::Credits(_) | Failure::Upstream(_))
    }

    /// 回给客户端的 HTTP 状态码
    pub fn status(&self) -> u16 {
        match self {
            Failure::Client { status, .. } => *status,
            Failure::RateLimited { .. } => 429,
            Failure::Budget(_) | Failure::Credits(_) => 402,
            Failure::NoKeys { .. } => 503,
            Failure::KeyInvalid(_) | Failure::Upstream(_) | Failure::Network(_) => 502,
        }
    }

    pub fn retry_after_secs(&self) -> Option<u64> {
        match self {
            Failure::RateLimited { retry_after_secs, .. } | Failure::NoKeys { retry_after_secs, .. } => *retry_after_secs,
            _ => None,
        }
    }
}

/// 从各种错误体里取 (code, message)：AIHub 业务错误、Anthropic、OpenAI 三种形态
fn error_parts(body: &Value) -> (Option<String>, Option<String>) {
    let text = |v: &Value| v.as_str().map(str::to_string).or_else(|| v.as_i64().map(|n| n.to_string()));
    if body["error"] == Value::Bool(true) {
        return (text(&body["code"]), text(&body["message"]));
    }
    let error = &body["error"];
    if error.is_object() {
        return (text(&error["code"]).or_else(|| text(&error["type"])), text(&error["message"]));
    }
    (None, text(&body["message"]))
}

/// 2xx 响应体是否其实是业务错误（AIHub 的对话等接口出错也回 200）
pub fn is_business_error(body: &Value) -> bool {
    body["error"] == Value::Bool(true) || body["type"] == "error" || body["error"].is_object()
}

const INSUFFICIENT_CREDITS: &str = "Insufficient credits";

/// 按 AIHub 文档的错误码与 HTTP 状态分类
pub fn classify(status: u16, body: &Value, raw: &str, retry_after_secs: Option<u64>) -> Failure {
    let (code, message) = error_parts(body);
    let message = message.unwrap_or_else(|| {
        let snippet: String = raw.chars().take(300).collect();
        if snippet.trim().is_empty() { format!("AIHub 返回 HTTP {status}") } else { snippet }
    });
    let message = match &code {
        Some(code) => format!("{message}（{code}）"),
        None => message,
    };
    if message.contains(INSUFFICIENT_CREDITS) {
        return Failure::Credits(message);
    }
    match code.as_deref() {
        Some("COST_ERROR") => return Failure::Budget(message),
        Some("MODEL_ERROR" | "RATE_LIMIT_EXCEEDED") => return Failure::RateLimited { message, retry_after_secs },
        Some("INVALID_ARGUMENT" | "INVALID_JSON" | "REQUEST_BODY_INCOMPLETE" | "INVALID_REQUEST" | "invalid_request_error") =>
            return Failure::Client { status: 400, message },
        Some("authentication_error" | "permission_error") => return Failure::KeyInvalid(message),
        Some("rate_limit_error") => return Failure::RateLimited { message, retry_after_secs },
        _ => {}
    }
    match status {
        401 | 403 => Failure::KeyInvalid(message),
        402 => Failure::Credits(message),
        429 => Failure::RateLimited { message, retry_after_secs },
        400 | 404 | 413 | 422 => Failure::Client { status, message },
        _ => Failure::Upstream(message),
    }
}

/// 下一个本地零点（毫秒）：当日预算超额后冷却到这个时间
fn next_local_midnight_ms() -> i64 {
    use chrono::{Local, TimeZone};
    let tomorrow = Local::now().date_naive().succ_opt().and_then(|d| d.and_hms_opt(0, 0, 0));
    tomorrow.and_then(|t| Local.from_local_datetime(&t).earliest())
        .map(|t| t.timestamp_millis())
        .unwrap_or_else(|| now_ms() + 24 * 3600 * MS_PER_SEC)
}

#[derive(Debug, Clone)]
struct Cooldown {
    until_ms: i64,
    reason: String,
}

/// `/v1/models` 与模型目录里的一项
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogEntry {
    #[serde(flatten)]
    pub model: CatalogModel,
    /// 自定义模型由用户添加，可以重新测试，也可以从本地目录移除。
    pub custom: bool,
    /// 自动获取的路由窗口，手动覆盖单独保存在 override 中。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_window: Option<i64>,
    pub has_upstream_price: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub test: Option<ModelTest>,
    #[serde(skip_serializing_if = "ModelOverride::is_empty")]
    pub r#override: ModelOverride,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogView {
    pub models: Vec<CatalogEntry>,
    pub fetched_ms: Option<i64>,
    /// 上次更新失败的原因（仍用缓存）
    pub last_error: Option<String>,
}

/// 官方用量的同步状态（落库，重启后先显示上次结果）
#[derive(Debug, Clone, Default, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficialStatus {
    pub email: Option<String>,
    pub credits_balance: Option<f64>,
    pub total_credits_used: Option<f64>,
    pub synced_ms: Option<i64>,
    /// 上次同步失败的原因；成功后清空
    pub last_error: Option<String>,
    /// Cookie 失效，需要重新粘贴
    pub expired: bool,
    /// 本地对上了几个 Key
    pub matched_keys: usize,
    /// 控制台里有、本地对不上的 Key（只展示）
    pub unmatched: Vec<OfficialKeyUsage>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficialView {
    pub cookie_set: bool,
    #[serde(flatten)]
    pub status: OfficialStatus,
}

/// 对外的一个模型
pub struct PublicModel {
    pub id: String,
    pub upstream: String,
    pub context_window: Option<i64>,
}

pub struct AihubProvider {
    store: Arc<AihubStore>,
    client: reqwest::Client,
    catalog_client: reqwest::Client,
    catalog: RwLock<Option<CatalogCache>>,
    catalog_error: Mutex<Option<String>>,
    cooldowns: Mutex<HashMap<i64, Cooldown>>,
    upstreams: Vec<Upstream>,
    /// 下标对应 `upstreams`：连不上后到这个时间之前排到后面
    upstream_down_until: Mutex<Vec<i64>>,
    official: Mutex<OfficialStatus>,
    /// 同一时间只跑一次同步
    official_sync: tokio::sync::Mutex<()>,
}

fn custom_model_pricing(name: &str, metadata: &ModelMetadata, overrides: Option<&ModelOverride>) -> CatalogModel {
    if let Some(overrides) = overrides
        && (overrides.input_price.is_some() || overrides.output_price.is_some())
    {
        return CatalogModel::custom(name, overrides.input_price, overrides.output_price);
    }
    metadata.pricing.clone().unwrap_or_else(|| CatalogModel::custom(name, None, None))
}

impl AihubProvider {
    pub fn new(store: Arc<AihubStore>) -> anyhow::Result<Self> {
        Self::with_upstreams(store, default_upstreams())
    }

    /// 测试用：指定上游地址
    pub fn with_upstreams(store: Arc<AihubStore>, upstreams: Vec<Upstream>) -> anyhow::Result<Self> {
        anyhow::ensure!(!upstreams.is_empty(), "至少需要一个 AIHub 上游地址");
        // AIHub 网关在公司网络里：不走系统代理，免得内网地址被代理软件转走
        let client = reqwest::Client::builder()
            .no_proxy()
            .connect_timeout(Duration::from_secs(CONNECT_TIMEOUT_SECS))
            .read_timeout(Duration::from_secs(READ_IDLE_TIMEOUT_SECS))
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        let catalog_client = reqwest::Client::builder()
            .timeout(Duration::from_secs(CATALOG_TIMEOUT_SECS))
            .build()?;
        let official = store.official_status().ok().flatten().unwrap_or_default();
        let catalog = store.catalog_cache().unwrap_or_else(|e| {
            tracing::warn!("读取 AIHub 模型目录缓存失败，等待重新拉取: {e}");
            None
        });
        Ok(Self {
            store,
            client,
            catalog_client,
            catalog: RwLock::new(catalog),
            catalog_error: Mutex::new(None),
            cooldowns: Mutex::new(HashMap::new()),
            upstream_down_until: Mutex::new(vec![0; upstreams.len()]),
            upstreams,
            official: Mutex::new(official),
            official_sync: tokio::sync::Mutex::new(()),
        })
    }

    pub fn store(&self) -> &AihubStore {
        &self.store
    }

    pub fn client(&self) -> &reqwest::Client {
        &self.client
    }

    pub fn upstreams(&self) -> &[Upstream] {
        &self.upstreams
    }

    /// 启动时目录缺失或过期就立刻拉取，之后定时更新；设置了控制台 Cookie 时定时同步官方用量
    pub fn start_background_tasks(self: &Arc<Self>) {
        let syncer = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(OFFICIAL_FIRST_SYNC_DELAY_SECS)).await;
            loop {
                if syncer.store.official_cookie().is_some()
                    && let Err(e) = syncer.sync_official().await
                {
                    tracing::warn!("同步 AIHub 官方用量失败: {e}");
                }
                tokio::time::sleep(Duration::from_secs(OFFICIAL_SYNC_SECS)).await;
            }
        });
        let provider = self.clone();
        tokio::spawn(async move {
            loop {
                let fetched = provider.catalog.read().as_ref().map(|c| c.fetched_ms);
                let due_in = fetched.map(|ms| ms + CATALOG_REFRESH_SECS * MS_PER_SEC - now_ms()).unwrap_or(0);
                if due_in > 0 {
                    tokio::time::sleep(Duration::from_millis(due_in as u64)).await;
                    continue;
                }
                if let Err(e) = provider.refresh_catalog().await {
                    tracing::warn!("更新 AIHub 模型目录失败，{CATALOG_RETRY_SECS} 秒后重试: {e}");
                    tokio::time::sleep(Duration::from_secs(CATALOG_RETRY_SECS)).await;
                }
            }
        });
    }

    pub async fn refresh_catalog(&self) -> anyhow::Result<usize> {
        let result = async {
            let body: Value = self.catalog_client.get(catalog::CATALOG_URL).send().await?
                .error_for_status()?.json().await?;
            catalog::parse_catalog(&body)
        }.await;
        match result {
            Ok(models) => {
                let count = models.len();
                let cache = CatalogCache { fetched_ms: now_ms(), models };
                if let Err(e) = self.store.set_catalog_cache(&cache) {
                    tracing::warn!("保存 AIHub 模型目录缓存失败: {e}");
                }
                *self.catalog.write() = Some(cache);
                *self.catalog_error.lock() = None;
                tracing::info!("AIHub 模型目录已更新：{count} 个模型");
                Ok(count)
            }
            Err(e) => {
                *self.catalog_error.lock() = Some(e.to_string());
                Err(e)
            }
        }
    }

    pub fn official_view(&self) -> OfficialView {
        OfficialView { cookie_set: self.store.official_cookie().is_some(), status: self.official.lock().clone() }
    }

    fn save_official_status(&self, status: OfficialStatus) {
        if let Err(e) = self.store.set_official_status(&status) {
            tracing::warn!("保存 AIHub 官方用量状态失败: {e}");
        }
        *self.official.lock() = status;
    }

    /// 用给定 Cookie 拉一次官方用量并写进各 Key；Cookie 无效时不改已有数据。
    /// `candidate` 为真表示在验证一个新粘贴的 Cookie：失败不影响已保存连接的状态，成功则重新取邮箱。
    /// 每个 Key 的官方金额从它加入本反代那天（控制台按 UTC 切日）算起，不含加入前的历史用量
    async fn sync_with(&self, cookie: &str, candidate: bool) -> Result<(), OfficialError> {
        let _running = self.official_sync.lock().await;
        let result = official::fetch_usage(&self.catalog_client, cookie).await;
        let mut status = self.official.lock().clone();
        let usage = match result {
            Ok(u) => u,
            Err(e) => {
                if !candidate {
                    status.expired = matches!(e, OfficialError::Unauthorized);
                    status.last_error = Some(e.to_string());
                    self.save_official_status(status);
                }
                return Err(e);
            }
        };
        if candidate {
            status.email = None;
        }
        if status.email.is_none() {
            status.email = official::fetch_email(&self.catalog_client, cookie).await;
        }
        let matched = self.matched_official_keys(&usage).map_err(|e| OfficialError::Other(e.to_string()))?;
        let today = official::console_today();
        // 同一天加入的 Key 共用一次区间查询
        let mut by_date: std::collections::BTreeMap<String, Vec<String>> = Default::default();
        for (key, row) in &matched {
            by_date.entry(official::console_date(key.created_ms)).or_default().push(row.id.clone());
        }
        let mut since_added = HashMap::new();
        for (date, ids) in by_date {
            match official::fetch_usage_between(&self.catalog_client, cookie, &date, &today).await {
                Ok(window) => since_added.extend(window.keys.into_iter()
                    .filter(|row| ids.contains(&row.id)).map(|row| (row.id, row.total_credits))),
                Err(e) => tracing::warn!("拉取 {date} 起的 AIHub 官方用量失败: {e}"),
            }
        }
        for (key, _) in &matched {
            if let Err(e) = self.settle_pending(key, cookie, &today).await {
                tracing::warn!("AIHub Key #{} 按官方扣费补齐本地估算失败: {e}", key.id);
            }
        }
        self.apply_official_usage(status, &usage, &since_added).map_err(|e| OfficialError::Other(e.to_string()))
    }

    /// 官方记录与本地 Key 的唯一对应（按 Key 片段）
    fn matched_official_keys(&self, usage: &official::OfficialUsage) -> anyhow::Result<Vec<(Arc<AihubKey>, OfficialKeyUsage)>> {
        let keys = self.store.snapshot()?;
        Ok(usage.keys.iter().filter_map(|row| {
            let id = official::match_prefix(&row.key_prefix, keys.iter().map(|k| (k.id, k.secret.as_str())))?;
            Some((keys.iter().find(|k| k.id == id)?.clone(), row.clone()))
        }).collect())
    }

    /// 没有公开单价的请求留了底：对上这个 Key 的官方逐次调用后，用官方扣费补齐本地估算。
    /// 留底之前的未计价请求只在条数与 token 都对得上时整体补齐
    async fn settle_pending(&self, key: &AihubKey, cookie: &str, today: &str) -> Result<(), OfficialError> {
        let other = |e: anyhow::Error| OfficialError::Other(e.to_string());
        let pending = self.store.pending_unpriced(key.id).map_err(other)?;
        let legacy = (key.unpriced_count - pending.len() as i64).max(0);
        if pending.is_empty() && legacy == 0 {
            return Ok(());
        }
        let earliest = if legacy > 0 { key.created_ms } else { pending.iter().map(|p| p.at_ms).min().unwrap_or(key.created_ms) };
        let floor_ms = earliest.max(key.created_ms) - official::MATCH_WINDOW_MS;
        let start = official::console_date(floor_ms);
        let mut calls = Vec::new();
        for page in 1..=MAX_CALL_PAGES {
            let batch = official::fetch_call_page(&self.catalog_client, cookie, &key.secret, &start, today, page).await?;
            let last = batch.rows < official::CALL_PAGE_SIZE as usize || batch.oldest_ms.is_some_and(|t| t < floor_ms);
            calls.extend(batch.calls);
            if last {
                break;
            }
        }
        let mut used = vec![false; calls.len()];
        let settled = official::match_pending(&pending, &calls, &mut used);
        self.store.settle_unpriced(key.id, &settled).map_err(other)?;
        if legacy > 0 {
            let ledger_since = self.store.unpriced_ledger_since().map_err(other)?.unwrap_or(0);
            let candidates: Vec<&official::OfficialCall> = calls.iter().zip(&used)
                .filter(|(c, taken)| !**taken && c.at_ms < ledger_since && c.at_ms >= key.created_ms - official::MATCH_WINDOW_MS
                    && !self.has_public_price(&c.model))
                .map(|(c, _)| c).collect();
            if let Some(cost) = official::legacy_cost(legacy, &candidates, &key.usage) {
                self.store.settle_legacy_unpriced(key.id, legacy, cost).map_err(other)?;
            }
        }
        if !settled.is_empty() {
            tracing::info!("AIHub Key #{} 按官方扣费补齐 {} 次未计价请求", key.id, settled.len());
        }
        Ok(())
    }

    fn has_public_price(&self, model: &str) -> bool {
        self.catalog.read().as_ref().is_some_and(|catalog| catalog.models.iter()
            .any(|m| (m.model_name == model || m.alias == model) && m.input_price.is_some() && m.output_price.is_some()))
    }

    /// 把一次官方结果对应到本地 Key 并落库。`since_added` 是各 Key 加入本反代以来的官方金额（按控制台 Key ID），
    /// 没拿到的 Key 保留上次的数据
    fn apply_official_usage(&self, mut status: OfficialStatus, usage: &official::OfficialUsage,
        since_added: &HashMap<String, f64>) -> anyhow::Result<()> {
        let now = now_ms();
        let matched = self.matched_official_keys(usage)?;
        let matched_ids: std::collections::HashSet<&str> = matched.iter().map(|(_, row)| row.id.as_str()).collect();
        let mut applied = 0;
        for (key, row) in &matched {
            if let Some(credits) = since_added.get(&row.id) {
                self.store.apply_official(key.id, *credits, now)?;
                applied += 1;
            }
        }
        status.credits_balance = Some(usage.credits_balance);
        status.total_credits_used = Some(usage.total_credits_used);
        status.synced_ms = Some(now);
        status.last_error = None;
        status.expired = false;
        status.matched_keys = applied;
        status.unmatched = usage.keys.iter().filter(|row| !matched_ids.contains(row.id.as_str())).cloned().collect();
        tracing::info!("AIHub 官方用量已同步：对上 {applied} 个 Key，余额 {:.4}", usage.credits_balance);
        self.save_official_status(status);
        Ok(())
    }

    /// 用已保存的 Cookie 同步
    pub async fn sync_official(&self) -> Result<(), OfficialError> {
        let cookie = self.store.official_cookie()
            .ok_or_else(|| OfficialError::Other("还没有设置 AIHub 控制台 Cookie".into()))?;
        self.sync_with(&cookie, false).await
    }

    /// 先用新 Cookie 实际同步一次，成功才保存，免得存进一个无效的
    pub async fn set_official_cookie(&self, raw: &str) -> Result<(), OfficialError> {
        let cookie = official::normalize_cookie(raw)
            .ok_or_else(|| OfficialError::Invalid("没有识别到 Cookie，请复制请求头里 Cookie 的整段值".into()))?;
        self.sync_with(&cookie, true).await?;
        self.store.set_official_cookie(Some(&cookie)).map_err(|e| OfficialError::Other(e.to_string()))
    }

    /// 清除 Cookie：已同步的官方数据保留，之后按本地增量继续累计
    pub fn clear_official_cookie(&self) -> anyhow::Result<()> {
        self.store.set_official_cookie(None)?;
        let mut status = self.official.lock().clone();
        status.expired = false;
        status.last_error = None;
        status.email = None;
        self.save_official_status(status);
        Ok(())
    }

    fn catalog_models(&self) -> Vec<CatalogModel> {
        self.catalog.read().as_ref().map(|c| c.models.clone()).unwrap_or_default()
    }

    /// 公开调用名和厂商别名都保留，避免自定义项占用它们。
    pub fn is_catalog_name(&self, name: &str) -> bool {
        self.catalog.read().as_ref().is_some_and(|catalog| {
            catalog.models.iter().any(|model| model.model_name == name || model.alias == name)
        })
    }

    /// 仅向现有 AIHub 上游发 GET，不执行模型生成。优先查详情，列表用于补齐缺失项。
    pub async fn fetch_model_metadata(&self, name: &str) -> Option<ModelMetadata> {
        let keys = self.candidates().ok()?;
        let key = keys.first()?;
        let fetch = async {
            for index in self.upstream_order() {
                let upstream = &self.upstreams[index];
                let list = reqwest::Url::parse(&format!("{}{UPSTREAM_MODELS_PATH}", upstream.base_url)).ok()?;
                let mut detail = list.clone();
                detail.path_segments_mut().ok()?.push(name);
                let response = match self.client.get(detail).bearer_auth(&key.secret).send().await {
                    Ok(response) => response,
                    Err(error) if error.is_connect() => continue,
                    Err(_) => return None,
                };
                let mut found = Self::read_model_metadata(response, name).await.unwrap_or_default();
                if (found.context_window.is_none() || found.pricing.is_none())
                    && let Ok(response) = self.client.get(list).bearer_auth(&key.secret).send().await
                    && let Some(listed) = Self::read_model_metadata(response, name).await
                {
                    found.context_window = found.context_window.or(listed.context_window);
                    found.pricing = found.pricing.or(listed.pricing);
                }
                return (found.context_window.is_some() || found.pricing.is_some()).then_some(found);
            }
            None
        };
        tokio::time::timeout(MODEL_INFO_TIMEOUT, fetch).await.ok().flatten()
    }

    async fn read_model_metadata(mut response: reqwest::Response, name: &str) -> Option<ModelMetadata> {
        if !response.status().is_success() {
            return None;
        }
        let mut data = Vec::new();
        while let Some(chunk) = response.chunk().await.ok()? {
            if chunk.len() > MODEL_INFO_MAX_BYTES - data.len() {
                return None;
            }
            data.extend_from_slice(&chunk);
        }
        catalog::gateway_model_metadata(&serde_json::from_slice(&data).ok()?, name)
    }

    /// 公开端点有同 ID 报价时优先采用；自定义模型默认使用其上游报价，也允许显式覆盖。
    pub fn priced_model(&self, upstream_model: &str) -> Option<CatalogModel> {
        let public = self.catalog.read().as_ref().and_then(|catalog| {
            catalog.models.iter().find(|m| m.model_name == upstream_model || m.alias == upstream_model).cloned()
        });
        if public.is_some() {
            return public;
        }
        if !self.store.has_custom_model(upstream_model).ok()? {
            return None;
        }
        let metadata = self.store.model_metadata(upstream_model).ok().flatten().unwrap_or_default();
        let overrides = self.store.model_overrides().ok()?;
        Some(custom_model_pricing(upstream_model, &metadata, overrides.get(upstream_model)))
    }

    /// 客户端请求的模型名换成 AIHub 调用名：命中本地别名就换，否则原样（AIHub 的短名和别名都能直接用）
    pub fn resolve_model(&self, requested: &str) -> String {
        let overrides = self.store.model_overrides().unwrap_or_default();
        overrides.iter()
            .find(|(_, o)| o.alias.as_deref() == Some(requested))
            .map(|(name, _)| name.clone())
            .unwrap_or_else(|| requested.to_string())
    }

    pub fn catalog_view(&self) -> anyhow::Result<CatalogView> {
        let enabled = self.store.enabled_model_ids()?;
        let overrides = self.store.model_overrides()?;
        let mut custom = self.store.custom_models()?;
        let metadata = self.store.custom_metadata()?;
        let (fetched_ms, mut models) = {
            let catalog = self.catalog.read();
            match catalog.as_ref() {
                Some(c) => (Some(c.fetched_ms), c.models.iter().filter(|m| m.is_chat()).cloned().collect()),
                None => (None, Vec::new()),
            }
        };
        let public_names: std::collections::HashSet<_> = models.iter().map(|m| m.model_name.clone()).collect();
        let no_metadata = ModelMetadata::default();
        models.extend(custom.keys().filter(|name| !public_names.contains(*name)).map(|name| {
            custom_model_pricing(name, metadata.get(name).unwrap_or(&no_metadata), overrides.get(name))
        }));
        let models = models.into_iter().map(|mut model| {
            let test = custom.remove(&model.model_name);
            let upstream_metadata = metadata.get(&model.model_name);
            let published = public_names.contains(&model.model_name);
            let context_window = upstream_metadata.and_then(|meta| meta.context_window)
                .into_iter().chain(test.as_ref().and_then(|t| t.as_ref())
                    .and_then(|t| t.info.as_ref()).and_then(|info| info.context_window)).min();
            let has_upstream_price = if published {
                model.input_price.is_some() && model.output_price.is_some()
            } else {
                upstream_metadata.is_some_and(|meta| meta.pricing.is_some())
            };
            let r#override = overrides.get(&model.model_name).cloned().unwrap_or_default();
            // 隐藏新加的内部模型，直到手动勾选。公开目录仍沿用全量展示的默认策略。
            model.enabled = enabled.as_ref().map_or(published, |ids| ids.contains(&model.model_name));
            CatalogEntry { model, custom: test.is_some(), context_window, has_upstream_price, test: test.flatten(), r#override }
        }).collect();
        Ok(CatalogView { models, fetched_ms, last_error: self.catalog_error.lock().clone() })
    }

    pub fn public_models(&self) -> Vec<PublicModel> {
        let Ok(view) = self.catalog_view() else { return Vec::new() };
        view.models.into_iter().filter(|e| e.model.enabled).map(|e| PublicModel {
            id: e.r#override.alias.unwrap_or_else(|| e.model.model_name.clone()),
            upstream: e.model.model_name,
            context_window: e.r#override.context_window.or(e.context_window),
        }).collect()
    }

    pub fn save_model_selection(&self, ids: &[String]) -> anyhow::Result<()> {
        self.store.set_enabled_model_ids(ids)
    }

    /// 别名不能重复，也不能和别的模型的调用名撞车（否则请求会被路由到错误的模型）
    pub fn save_model_overrides(&self, overrides: &ModelOverrides) -> Result<(), String> {
        let custom = self.store.custom_models().map_err(|e| e.to_string())?;
        let mut names: std::collections::HashSet<String> = self.catalog_models().into_iter().map(|model| model.model_name).collect();
        names.extend(custom.keys().cloned());
        let mut seen = std::collections::HashSet::new();
        let mut cleaned = ModelOverrides::new();
        for (name, o) in overrides {
            let alias = o.alias.as_deref().map(str::trim).filter(|a| !a.is_empty() && *a != name).map(str::to_string);
            if let Some(a) = &alias {
                if !seen.insert(a.clone()) {
                    return Err(format!("别名 {a} 重复"));
                }
                if names.contains(a) {
                    return Err(format!("别名 {a} 与已有模型的调用名相同"));
                }
            }
            if let Some(w) = o.context_window && w <= 0 {
                return Err(format!("{name} 的上下文窗口必须大于 0"));
            }
            if [o.input_price, o.output_price].into_iter().flatten().any(|p| !p.is_finite() || p < 0.0) {
                return Err(format!("{name} 的单价必须为非负数字"));
            }
            if (o.input_price.is_some() || o.output_price.is_some()) && !custom.contains_key(name) {
                return Err(format!("只有自定义模型可以配置本地计价单价：{name}"));
            }
            let o = ModelOverride { alias, ..o.clone() };
            if !o.is_empty() {
                cleaned.insert(name.clone(), o);
            }
        }
        self.store.set_model_overrides(&cleaned).map_err(|e| e.to_string())
    }

    pub fn key_views(&self) -> anyhow::Result<Vec<AihubKeyView>> {
        let now = now_ms();
        let cooldowns = self.cooldowns.lock();
        Ok(self.store.snapshot()?.iter().map(|k| {
            let mut view = AihubKeyView::from(k.as_ref());
            if let Some(c) = cooldowns.get(&k.id).filter(|c| c.until_ms > now) {
                view.cooldown_until_ms = Some(c.until_ms);
                view.cooldown_reason = Some(c.reason.clone());
            }
            view
        }).collect())
    }

    /// 按顺序可调度的 Key；一个都没有时说明原因
    pub fn candidates(&self) -> Result<Vec<Arc<AihubKey>>, Failure> {
        let keys = self.store.snapshot().map_err(|e| Failure::Upstream(format!("读取 Key 库失败: {e}")))?;
        let now = now_ms();
        let cooldowns = self.cooldowns.lock();
        let usable: Vec<Arc<AihubKey>> = keys.iter().filter(|k| k.schedulable()).cloned().collect();
        if usable.is_empty() {
            let message = if keys.is_empty() { "还没有添加 AIHub Key" } else { "所有 AIHub Key 都已禁用或达到消耗上限" };
            return Err(Failure::NoKeys { message: message.into(), retry_after_secs: None });
        }
        let ready: Vec<Arc<AihubKey>> = usable.iter()
            .filter(|k| cooldowns.get(&k.id).is_none_or(|c| c.until_ms <= now))
            .cloned().collect();
        if ready.is_empty() {
            let soonest = usable.iter().filter_map(|k| cooldowns.get(&k.id)).min_by_key(|c| c.until_ms);
            let (message, retry) = match soonest {
                Some(c) => (format!("所有 AIHub Key 都在冷却中：{}", c.reason), Some(((c.until_ms - now) / MS_PER_SEC).max(1) as u64)),
                None => ("所有 AIHub Key 都在冷却中".to_string(), None),
            };
            return Err(Failure::NoKeys { message, retry_after_secs: retry });
        }
        Ok(ready)
    }

    /// 本次请求按什么顺序试上游：最近连不上的排到后面
    pub fn upstream_order(&self) -> Vec<usize> {
        let now = now_ms();
        let down = self.upstream_down_until.lock();
        let mut order: Vec<usize> = (0..self.upstreams.len()).collect();
        order.sort_by_key(|&i| down[i] > now);
        order
    }

    pub fn mark_upstream_down(&self, index: usize) {
        self.upstream_down_until.lock()[index] = now_ms() + UPSTREAM_DOWN_SECS * MS_PER_SEC;
    }

    pub fn mark_upstream_up(&self, index: usize) {
        self.upstream_down_until.lock()[index] = 0;
    }

    /// Key 出错：按分类冷却、记错误；客户端错误和网络错误不算 Key 的问题
    pub fn penalize(self: &Arc<Self>, key_id: i64, failure: &Failure) {
        let now = now_ms();
        let until = match failure {
            Failure::KeyInvalid(_) => Some(now + KEY_INVALID_COOLDOWN_SECS * MS_PER_SEC),
            Failure::RateLimited { retry_after_secs, .. } => Some(now + retry_after_secs
                .map(|s| s as i64).unwrap_or(RATE_LIMIT_COOLDOWN_SECS) * MS_PER_SEC),
            Failure::Budget(_) => Some(next_local_midnight_ms()),
            Failure::Credits(_) => Some(now + CREDITS_COOLDOWN_SECS * MS_PER_SEC),
            Failure::Upstream(_) => None,
            Failure::Client { .. } | Failure::Network(_) | Failure::NoKeys { .. } => return,
        };
        if let Some(until_ms) = until {
            self.cooldowns.lock().insert(key_id, Cooldown { until_ms, reason: failure.message().to_string() });
        }
        tracing::warn!("AIHub Key #{key_id} 请求失败：{}", failure.message());
        let message = failure.message().to_string();
        self.record(key_id, RequestRecord { success: false, ..Default::default() }, Some(message));
    }

    /// 计数与费用落库（放到阻塞线程，不占异步调度）
    pub fn record(self: &Arc<Self>, key_id: i64, record: RequestRecord, error: Option<String>) {
        if record.success {
            self.cooldowns.lock().remove(&key_id);
        }
        let provider = self.clone();
        tokio::task::spawn_blocking(move || {
            if let Err(e) = provider.store.record(key_id, &record) {
                tracing::error!("AIHub Key #{key_id} 记账失败: {e}");
            }
            if let Some(message) = error
                && let Err(e) = provider.store.set_error(key_id, Some(&message))
            {
                tracing::error!("AIHub Key #{key_id} 记录错误失败: {e}");
            }
        });
    }

    pub fn usage_cost(&self, upstream_model: &str, usage: &Usage) -> Option<f64> {
        self.priced_model(upstream_model).and_then(|m| m.cost(usage))
    }

    /// 成功请求的记账：按目录单价估算费用
    pub fn settle(self: &Arc<Self>, key_id: i64, upstream_model: &str, usage: Usage, success: bool) {
        let cost = self.usage_cost(upstream_model, &usage);
        if cost.is_none() && !usage.is_empty() {
            tracing::warn!("AIHub 模型 {upstream_model} 没有公开单价，先记 token，同步官方用量时按逐次扣费补齐");
        }
        self.record(key_id, RequestRecord { success, usage, cost, model: Some(upstream_model.to_string()) }, None);
    }

    pub fn clear_cooldown(&self, key_id: i64) {
        self.cooldowns.lock().remove(&key_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn classifies_documented_errors() {
        let c = |status, body: Value| classify(status, &body, &body.to_string(), None);
        assert!(matches!(c(200, json!({"error":true,"code":"COST_ERROR","message":"今日预算使用超额"})), Failure::Budget(_)));
        assert!(matches!(c(200, json!({"error":true,"code":"NETWORK_ERROR","message":"Insufficient credits"})), Failure::Credits(_)));
        assert!(matches!(c(200, json!({"error":true,"code":"NETWORK_ERROR","message":"busy"})), Failure::Upstream(_)));
        assert!(matches!(c(200, json!({"error":true,"code":"MODEL_ERROR","message":"x"})), Failure::RateLimited { .. }));
        assert!(matches!(c(200, json!({"error":true,"code":"INVALID_ARGUMENT","message":"Unknown model"})), Failure::Client { status: 400, .. }));
        assert!(matches!(c(401, json!({})), Failure::KeyInvalid(_)));
        assert!(matches!(c(429, json!({})), Failure::RateLimited { .. }));
        assert!(matches!(c(500, json!({"type":"error","error":{"type":"api_error","message":"boom"}})), Failure::Upstream(_)));
        assert!(matches!(c(401, json!({"type":"error","error":{"type":"authentication_error","message":"bad"}})), Failure::KeyInvalid(_)));
        let f = c(200, json!({"error":true,"code":"COST_ERROR","message":"今日预算使用超额"}));
        assert_eq!(f.message(), "今日预算使用超额（COST_ERROR）");
        assert!(f.try_next_key());
        assert!(!c(400, json!({})).try_next_key());
        assert!(is_business_error(&json!({"error":true})));
        assert!(!is_business_error(&json!({"choices":[]})));
        assert!(next_local_midnight_ms() > now_ms());
    }

    #[test]
    fn official_usage_overrides_estimate_and_keeps_counting() {
        let dir = std::env::temp_dir().join(format!("aihub-official-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let store = Arc::new(AihubStore::open_or_create(&dir.join("aihub.sqlite3"),
            Arc::new(crate::aihub::vault::MemoryVault::default())).unwrap());
        let a = store.add("sk-alpha-0001", None).unwrap().unwrap();
        let b = store.add("sk-beta-0002", None).unwrap().unwrap();
        store.record(a, &RequestRecord { success: true, cost: Some(1.0), ..Default::default() }).unwrap();
        let provider = AihubProvider::new(store.clone()).unwrap();
        let usage = official::OfficialUsage { credits_balance: 40.0, total_credits_used: 9.0, keys: vec![
            OfficialKeyUsage { id: "c-alpha".into(), key_prefix: "sk-alpha…".into(), name: None, total_credits: 50.0, total_tokens: 0, total_requests: 0 },
            OfficialKeyUsage { id: "c-other".into(), key_prefix: "sk-other…".into(), name: Some("别处".into()), total_credits: 4.0, total_tokens: 0, total_requests: 0 },
        ]};
        // 历史总额 50 不计入；只用这个 Key 加入以来的 5
        let since = HashMap::from([("c-alpha".to_string(), 5.0)]);
        provider.apply_official_usage(OfficialStatus::default(), &usage, &since).unwrap();
        // 同步后又估算了 0.5
        store.record(a, &RequestRecord { success: true, cost: Some(0.5), ..Default::default() }).unwrap();
        let views = provider.key_views().unwrap();
        let va = views.iter().find(|v| v.id == a).unwrap();
        let vb = views.iter().find(|v| v.id == b).unwrap();
        assert!((va.consumed_usd - 5.5).abs() < 1e-9, "官方 5 + 同步后增量 0.5");
        assert!((va.estimated_usd - 1.5).abs() < 1e-9);
        assert_eq!(va.official_credits, Some(5.0));
        assert_eq!((vb.official_credits, vb.consumed_usd), (None, 0.0), "对不上的 Key 保持本地估算");
        let view = provider.official_view();
        assert_eq!((view.status.matched_keys, view.status.unmatched.len()), (1, 1));
        assert_eq!(view.status.credits_balance, Some(40.0));
        assert!(!view.cookie_set);
        drop(provider);
        drop(store);
        let bin = std::path::PathBuf::from(std::env::var_os("HOME").unwrap()).join(".Trash");
        std::fs::rename(&dir, bin.join(dir.file_name().unwrap())).unwrap();
    }
}
