//! Antigravity 账号池：选号、刷新 token、限流冷却、上游故障转移，以及 OAuth 登录会话

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::http::StatusCode;
use parking_lot::Mutex;
use reqwest::{Client, header};
use serde::Serialize;
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use super::client::{self, ForbiddenKind, OAuthClient, QuotaPool, RateLimitKind, UpstreamError};
use super::consts::{
    ACCOUNT_SWITCH_DELAY_MS, ACCOUNT_SWITCH_JITTER_MS, API_TIMEOUT_SECS,
    CAPACITY_COOLDOWN_SECS, COUNTS_FLUSH_SECS, DEFAULT_COOLDOWN_SECS, ENDPOINT_SWITCH_DELAY_MS,
    ENDPOINT_SWITCH_JITTER_MS, ENVELOPE_USER_AGENT, FAILURE_COUNT_TTL_SECS,
    FORBIDDEN_COOLDOWN_SECS, GENERATE_READ_IDLE_SECS, LAST_USED_FLUSH_SECS,
    MAX_ACCOUNT_ATTEMPTS, MIN_COOLDOWN_SECS, MODEL_NOT_FOUND_COOLDOWN_SECS, OAUTH_CALLBACK_PATH,
    OAUTH_SESSION_TIMEOUT_SECS, QUOTA_EXHAUSTED_COOLDOWN_SECS, QUOTA_REFRESH_SECS,
    RATE_LIMIT_COOLDOWN_SECS, RETRY_IN_PLACE_MAX_SECS, STICKY_SESSION_MAX, EMPTY_DUMP_DIR,
    STICKY_SESSION_TTL_SECS, STREAM_GENERATE_PATH, TOKEN_REFRESH_SKEW_MS, VERSION_REFRESH_SECS,
};
use super::converter::{to_aicode_request, upstream_session_id};
use super::{converter, models, signatures};
use super::store::{AgAccount, AgAccountView, AgCounter, AgStore, NewAccount};
use crate::http_client::{ProxyConfig, build_client, build_streaming_client};
use crate::kiro::account_store::now_ms;
use crate::model::config::TlsBackend;

const REAUTH_REQUIRED: &str = "refresh token 已失效，请重新登录";
const BANNED_PREFIX: &str = "上游判定账号违反条款，已自动停用";
/// 人工验证不会自愈：账号退出选号，等用户在浏览器完成验证后点「刷新」恢复
const VALIDATION_REQUIRED_PREFIX: &str = "上游要求人工验证，已暂停该账号；在浏览器完成验证后点「刷新」恢复";
const FORBIDDEN_PREFIX: &str = "上游拒绝访问（403），账号暂停";
const TIER_MISMATCH_PREFIX: &str = "上游档位与请求不符（403），已改用实际档位";

/// 冷却时长的中文描述：整分钟按分钟写，否则按秒
fn describe_secs(secs: f64) -> String {
    let secs = secs.round() as u64;
    if secs >= 60 && secs % 60 == 0 { format!("{} 分钟", secs / 60) } else { format!("{secs} 秒") }
}

/// 需要用户动手才能恢复的错误状态（重新登录 / 完成人工验证），期间不参与选号
fn needs_manual_action(last_error: Option<&str>) -> bool {
    last_error.is_some_and(|e| e == REAUTH_REQUIRED || e.starts_with(VALIDATION_REQUIRED_PREFIX))
}
const OAUTH_SUCCESS_HTML: &str = "<!doctype html><meta charset=utf-8><title>Antigravity</title>\
<p style=\"font:16px system-ui;margin:3em\">登录成功，可以关闭此页面。</p>";
const OAUTH_FAILURE_HTML: &str = "<!doctype html><meta charset=utf-8><title>Antigravity</title>\
<p style=\"font:16px system-ui;margin:3em\">登录失败，请回到管理页面查看原因。</p>";
/// 回调请求头最多读这么多字节
const CALLBACK_MAX_REQUEST_BYTES: usize = 16 * 1024;

/// 请求失败时返回给客户端的错误
#[derive(Debug)]
pub struct AgError {
    pub status: StatusCode,
    pub message: String,
}

impl AgError {
    fn new(status: StatusCode, message: impl Into<String>) -> Self {
        Self { status, message: message.into() }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum OAuthStatus {
    Pending,
    Success,
    Error,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthSessionView {
    pub status: OAuthStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthStart {
    pub session_id: String,
    pub auth_url: String,
}

/// 管理与公开接口共用的模型规格，容量优先采用上游 maxTokens。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogModel {
    pub id: String,
    /// 实际路由模型，供账号开关对齐已持久化的精确禁用 ID。
    pub upstream_model_id: String,
    pub display_name: String,
    pub context_window: i32,
    pub enabled: bool,
    pub module: Option<models::AgModule>,
    /// 当前模型列表里有这个模型的启用账号 id（仅管理接口展示用，公开接口不输出）
    pub account_ids: Vec<i64>,
}


/// 对外按基础型号聚合；能力与请求解析共用这些已启用的实际路由档位。
#[derive(Debug, Clone)]
pub struct PublishedModel {
    pub id: String,
    pub display_name: String,
    pub context_window: i32,
    pub reasoning_efforts: Vec<models::ReasoningEffort>,
    pub variants: Vec<CatalogModel>,
}

/// 一次扫描里单个账号的结果
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanResult {
    pub id: i64,
    pub email: String,
    pub ok: bool,
    pub error: Option<String>,
}

/// 同一 (账号, 模型) 连续 429 的次数，用于阶梯冷却
struct FailureStreak {
    kind: RateLimitKind,
    count: usize,
    last: Instant,
}

pub struct AntigravityProvider {
    store: Arc<AgStore>,
    api_client: Client,
    generate_client: Client,
    #[cfg(test)]
    generate_endpoints: HashMap<QuotaPool, String>,
    /// 登录与刷新 token 用的 OAuth 客户端，来自配置文件
    oauth: OAuthClient,
    /// (账号, 额度池, 模型) → 冷却到期时刻；额度按池、按模型计，一个池限流不影响同号的另一个池和其它模型
    cooldowns: Mutex<HashMap<(i64, QuotaPool, String), Instant>>,
    /// 账号 → 冷却到期时刻；403 这类账号级问题，所有模型一起停
    account_cooldowns: Mutex<HashMap<i64, Instant>>,
    /// (账号, 额度池, 模型) → 连续 429；两池各自阶梯递增
    failure_streaks: Mutex<HashMap<(i64, QuotaPool, String), FailureStreak>>,
    /// 账号 → (连续 403 次数, 最近一次)；用于 403 阶梯冷却，成功即清零
    forbidden_streaks: Mutex<HashMap<i64, (usize, Instant)>>,
    /// 会话指纹 → (账号, 最近使用)；同一会话尽量固定在一个账号上
    sticky_sessions: Mutex<HashMap<String, (i64, Instant)>>,
    /// 会话指纹 → 最近一次挪走系统提示后成功的时刻；上游拦的是整段系统提示，
    /// 同一会话后续 Gemini 请求（含空流重试、续跑）一开始就挪，省掉一次必被拦的无明细 429
    demoted_sessions: Mutex<HashMap<String, Instant>>,
    /// 账号 → 上次把 last_used_ms 写进库的时刻
    last_used_flushed: Mutex<HashMap<i64, Instant>>,
    /// 同一账号的刷新串行化，避免并发请求各自去刷
    refresh_locks: Mutex<HashMap<i64, Arc<tokio::sync::Mutex<()>>>>,
    oauth_sessions: Mutex<HashMap<String, OAuthSessionView>>,
}

/// 等 `base + 随机[0, jitter]` 毫秒，避免多次重试节奏固定
async fn jittered_sleep(base_ms: u64, jitter_ms: u64) {
    tokio::time::sleep(Duration::from_millis(base_ms + fastrand::u64(0..=jitter_ms))).await;
}

/// 阶梯冷却：第 n 次（从 0 起）取第 n 档，超出取末档
fn ladder_secs(ladder: &[u64], step: usize) -> f64 {
    ladder.get(step).or(ladder.last()).copied().unwrap_or(DEFAULT_COOLDOWN_SECS) as f64
}

/// 这个号的这个模型能不能走该额度池：以最近一次额度快照里该池的模型目录为准。
/// 没拉到该池目录（旧快照、拉取失败），或两池目录里都没有这个模型（别名、隐藏模型）时照常去试
fn pool_serves(account: &AgAccount, pool: QuotaPool, model: &str) -> bool {
    let Some(quota) = account.quota.as_ref() else { return true };
    let catalog_fetched = quota[client::QUOTA_POOL_CATALOGS_FIELD]
        .as_array()
        .is_some_and(|pools| pools.iter().any(|p| p.as_str() == Some(pool.key())));
    let pools = quota["models"]
        .as_array()
        .and_then(|models| models.iter().find(|m| m["id"].as_str() == Some(model)))
        .and_then(|m| m[client::QUOTA_POOLS_FIELD].as_object());
    match pools {
        Some(pools) if catalog_fetched => pools.contains_key(pool.key()),
        _ => true,
    }
}

impl AntigravityProvider {
    pub fn new(
        store: Arc<AgStore>,
        proxy: Option<&ProxyConfig>,
        tls_backend: TlsBackend,
        oauth: OAuthClient,
    ) -> anyhow::Result<Self> {
        Ok(Self {
            store,
            api_client: build_client(proxy, API_TIMEOUT_SECS, tls_backend)?,
            generate_client: build_streaming_client(proxy, GENERATE_READ_IDLE_SECS, tls_backend)?,
            #[cfg(test)]
            generate_endpoints: HashMap::new(),
            oauth,
            cooldowns: Mutex::new(HashMap::new()),
            account_cooldowns: Mutex::new(HashMap::new()),
            failure_streaks: Mutex::new(HashMap::new()),
            forbidden_streaks: Mutex::new(HashMap::new()),
            sticky_sessions: Mutex::new(HashMap::new()),
            demoted_sessions: Mutex::new(HashMap::new()),
            last_used_flushed: Mutex::new(HashMap::new()),
            refresh_locks: Mutex::new(HashMap::new()),
            oauth_sessions: Mutex::new(HashMap::new()),
        })
    }

    /// 后台定时刷新上报的客户端版本（本机 App / 官方更新清单），在运行时里调用一次即可
    pub fn start_background_tasks(self: &Arc<Self>) {
        let this = self.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(VERSION_REFRESH_SECS));
            loop {
                tick.tick().await;
                client::refresh_client_version(&this.api_client).await;
            }
        });
        // 定时拉额度：首个 tick 立即触发，启动后马上有一份新数据
        let this = self.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(QUOTA_REFRESH_SECS));
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tick.tick().await;
                this.refresh_all_quotas().await;
            }
        });
        // 定时把内存里的计数增量落盘；首个 tick 立即触发，此时没有增量，直接跳过
        let this = self.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(COUNTS_FLUSH_SECS));
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tick.tick().await;
                let store = this.store.clone();
                match tokio::task::spawn_blocking(move || store.flush_counts()).await {
                    Ok(Ok(_)) => {}
                    Ok(Err(e)) => tracing::warn!("Antigravity 计数落盘失败，下次重试: {e}"),
                    Err(e) => tracing::warn!("Antigravity 计数落盘任务异常: {e}"),
                }
            }
        });
    }

    /// 退出前把未落盘的计数写掉
    pub fn flush_counts(&self) {
        if let Err(e) = self.store.flush_counts() {
            tracing::warn!("Antigravity 退出前计数落盘失败: {e}");
        }
    }

    /// 逐个拉启用账号的额度；单号失败只记日志，不影响其它账号，也不改账号错误状态
    async fn refresh_all_quotas(&self) {
        let accounts = match self.store.list() {
            Ok(list) => list,
            Err(e) => {
                tracing::warn!("定时刷新 Antigravity 额度：读取账号失败: {e}");
                return;
            }
        };
        for account in accounts.iter().filter(|a| !a.disabled) {
            if let Err(e) = self.refresh_quota(account).await {
                tracing::warn!("定时刷新 Antigravity 额度失败 #{}: {e}", account.id);
            }
        }
    }

    async fn refresh_quota(&self, account: &AgAccount) -> anyhow::Result<()> {
        let token = self.ensure_token(account, false).await?;
        let (project, _) = self.ensure_project(account, &token).await;
        let quota = client::fetch_quota(&self.api_client, &token, project.as_deref()).await?;
        self.store.update_quota(account.id, &quota)?;
        Ok(())
    }

    pub fn store(&self) -> &AgStore {
        &self.store
    }

    /// 空流转储目录：账号库旁的诊断目录存在才返回；每个请求查一次，删掉目录即关闭
    pub fn empty_dump_dir(&self) -> Option<std::path::PathBuf> {
        let dir = self.store.path().parent()?.join(EMPTY_DUMP_DIR);
        dir.is_dir().then_some(dir)
    }

    pub fn accounts(&self) -> anyhow::Result<Vec<AgAccountView>> {
        Ok(self.store.list()?.iter().map(AgAccountView::from).collect())
    }

    /// 所有启用账号的公开模型并集；无目录时兜底，再标记用户的目录选择。
    pub fn model_catalog(&self) -> anyhow::Result<Vec<CatalogModel>> {
        let accounts = self.store.snapshot()?;
        let enabled = self.store.enabled_model_ids()?.map(|ids| ids.into_iter().collect::<HashSet<_>>());
        // (最小上下文窗口, 显示名, 拥有该模型的账号 id)
        type CatalogEntry = (Option<i64>, Option<String>, Vec<i64>);
        let mut entries: HashMap<String, CatalogEntry> = HashMap::new();
        for account in accounts.iter().filter(|a| !a.disabled) {
            let Some(list) = account.quota.as_ref().and_then(|q| q.get("models")).and_then(Value::as_array) else {
                continue;
            };
            for info in list {
                let Some(id) = info.get("id").and_then(Value::as_str) else { continue };
                if !models::is_public(id) {
                    continue;
                }
                let context = info.get("maxTokens").and_then(Value::as_i64).filter(|c| *c > 0);
                let display_name = info.get("displayName").and_then(Value::as_str)
                    .filter(|name| !name.trim().is_empty()).map(str::to_string);
                let entry = entries.entry(id.to_string()).or_default();
                // 多账号规格不一致时采用较小容量，避免夸大当前池的可用上下文。
                entry.0 = match (entry.0, context) {
                    (Some(a), Some(b)) => Some(a.min(b)),
                    (a, b) => a.or(b),
                };
                entry.1 = entry.1.take().or(display_name);
                if !entry.2.contains(&account.id) {
                    entry.2.push(account.id);
                }
            }
        }
        if entries.is_empty() {
            entries.extend(models::PUBLIC_MODELS.iter().map(|(id, _)| (id.to_string(), (None, None, Vec::new()))));
        } else {
            for &(synthetic_id, fallback_id, label) in models::SYNTHETIC_MAX_MODELS {
                if !entries.contains_key(synthetic_id)
                    && let Some((context, _, account_ids)) = entries.get(fallback_id).cloned()
                {
                    entries.insert(synthetic_id.to_string(), (context, Some(label.to_string()), account_ids));
                }
            }
        }
        let native_listed = |target: &str| {
            accounts.iter().filter(|a| !a.disabled).any(|a| {
                a.quota.as_ref().and_then(|q| q.get("models")).and_then(Value::as_array)
                    .is_some_and(|list| list.iter().any(|m| m.get("id").and_then(Value::as_str) == Some(target)))
            })
        };
        let resolve_upstream = |id: &str| {
            let mapped = models::map_model(id);
            match models::fallback_tier_model(&mapped) {
                Some(fallback) if !native_listed(&mapped) => fallback.to_string(),
                _ => mapped,
            }
        };
        let mut catalog: Vec<_> = entries.into_iter().map(|(id, (context, display_name, account_ids))| {
            let upstream_model_id = resolve_upstream(&id);
            let module = models::module_of(&upstream_model_id);
            CatalogModel {
                upstream_model_id,
                display_name: display_name.unwrap_or_else(|| models::display_name(&id)),
                context_window: context.map_or_else(|| models::context_window(&id), |c| c.min(i32::MAX as i64) as i32),
                enabled: enabled.as_ref().is_none_or(|ids| ids.contains(&id)),
                module,
                account_ids,
                id,
            }
        }).collect();
        catalog.sort_by(|a, b| a.id.cmp(&b.id));
        Ok(catalog)
    }

    /// 手动扫描：逐个刷新启用账号的模型列表，返回每个号的结果。只在用户点「扫描账号」时调用。
    pub async fn scan_accounts(&self) -> anyhow::Result<Vec<ScanResult>> {
        let mut results = Vec::new();
        for account in self.store.list()?.iter().filter(|a| !a.disabled) {
            let outcome = self.refresh_quota(account).await;
            if let Err(e) = &outcome {
                tracing::warn!("扫描 Antigravity 账号 #{} 失败: {e}", account.id);
            }
            results.push(ScanResult {
                id: account.id,
                email: account.email.clone(),
                ok: outcome.is_ok(),
                error: outcome.err().map(|e| e.to_string()),
            });
        }
        Ok(results)
    }

    /// 保存对外提供的模型勾选。
    pub fn save_model_selection(&self, ids: &[String]) -> anyhow::Result<()> {
        let catalog = self.model_catalog()?;
        for id in ids.iter().map(String::as_str) {
            if !catalog.iter().any(|model| model.id == id) {
                anyhow::bail!("模型不在当前目录中: {id}");
            }
        }
        self.store.set_enabled_model_ids(ids)
    }

    pub fn available_models(&self) -> anyhow::Result<Vec<CatalogModel>> {
        let mut catalog = self.model_catalog()?;
        catalog.retain(|model| model.enabled);
        Ok(catalog)
    }

    pub fn published_models(&self) -> anyhow::Result<Vec<PublishedModel>> {
        let mut published: Vec<PublishedModel> = Vec::new();
        for entry in self.available_models()? {
            let base = models::split_reasoning_variant(&entry.id).0;
            let effort = models::fixed_reasoning_effort(&entry.upstream_model_id);
            if let Some(group) = published.iter_mut().find(|group| group.id == base) {
                group.context_window = group.context_window.min(entry.context_window);
                if let Some(effort) = effort {
                    if !group.reasoning_efforts.contains(&effort) {
                        group.reasoning_efforts.push(effort);
                        group.reasoning_efforts.sort_unstable();
                    }
                }
                group.variants.push(entry);
            } else {
                published.push(PublishedModel {
                    id: base.to_string(),
                    display_name: models::base_display_name(&entry.id, &entry.display_name),
                    context_window: entry.context_window,
                    reasoning_efforts: effort.into_iter().collect(),
                    variants: vec![entry],
                });
            }
        }
        Ok(published)
    }

    /// 带档位的历史 ID 原样兼容；基础型号只会解析到本次公布的已选档位。
    pub fn resolve_published_model(&self, model: &str, effort: Option<&str>) -> anyhow::Result<String> {
        let published = self.published_models()?;
        let Some(group) = published.iter().find(|group| group.id == model) else {
            return Ok(model.to_string());
        };
        let requested = effort.and_then(models::ReasoningEffort::parse);
        let level = |variant: &CatalogModel| models::fixed_reasoning_effort(&variant.upstream_model_id);
        let variant = requested.and_then(|wanted| group.variants.iter().find(|entry| {
            level(entry).is_some_and(|actual| actual == wanted || matches!((actual, wanted),
                (models::ReasoningEffort::XHigh, models::ReasoningEffort::Max)
                | (models::ReasoningEffort::Max, models::ReasoningEffort::XHigh)))
        }))
            .or_else(|| group.variants.iter().find(|entry| level(entry) == Some(models::ReasoningEffort::High)))
            .or_else(|| group.variants.iter().max_by_key(|entry| level(entry)))
            .expect("公布的模型至少包含一个实际路由档位");
        Ok(variant.upstream_model_id.clone())
    }

    /// 整号冷却中（403 这类账号级问题）
    fn account_cooling(&self, id: i64) -> bool {
        let mut accounts = self.account_cooldowns.lock();
        match accounts.get(&id) {
            Some(until) if *until > Instant::now() => true,
            Some(_) => {
                accounts.remove(&id);
                false
            }
            None => false,
        }
    }

    /// 这个号的这个模型在该额度池上是否在冷却
    fn pool_cooling(&self, id: i64, pool: QuotaPool, model: &str) -> bool {
        let mut map = self.cooldowns.lock();
        let key = (id, pool, model.to_string());
        match map.get(&key) {
            Some(until) if *until > Instant::now() => true,
            Some(_) => {
                map.remove(&key);
                false
            }
            None => false,
        }
    }

    /// 这个号的这个模型此刻能走的额度池，按选池顺序；整号冷却时为空
    fn ready_pools(&self, account: &AgAccount, model: &str) -> Vec<QuotaPool> {
        if self.account_cooling(account.id) {
            return Vec::new();
        }
        QuotaPool::ORDER
            .into_iter()
            .filter(|pool| pool_serves(account, *pool, model) && !self.pool_cooling(account.id, *pool, model))
            .collect()
    }

    fn cool_down(&self, id: i64, pool: QuotaPool, model: &str, secs: f64) {
        let until = Instant::now() + Duration::from_secs_f64(secs.max(MIN_COOLDOWN_SECS));
        self.cooldowns.lock().insert((id, pool, model.to_string()), until);
    }

    fn cool_down_account(&self, id: i64, secs: f64) {
        let until = Instant::now() + Duration::from_secs_f64(secs.max(MIN_COOLDOWN_SECS));
        self.account_cooldowns.lock().insert(id, until);
    }

    /// 429 的冷却秒数：上游给了等待时间就用它，否则按原因与连续次数阶梯递增；两个额度池分开计
    fn rate_limit_cooldown(&self, id: i64, pool: QuotaPool, model: &str, kind: RateLimitKind, hinted: Option<f64>) -> f64 {
        let now = Instant::now();
        let mut streaks = self.failure_streaks.lock();
        let streak = streaks
            .entry((id, pool, model.to_string()))
            .or_insert(FailureStreak { kind, count: 0, last: now });
        if streak.kind != kind || now.duration_since(streak.last) > Duration::from_secs(FAILURE_COUNT_TTL_SECS) {
            streak.kind = kind;
            streak.count = 0;
        }
        let step = streak.count;
        streak.count += 1;
        streak.last = now;
        hinted.unwrap_or_else(|| match kind {
            RateLimitKind::QuotaExhausted => ladder_secs(QUOTA_EXHAUSTED_COOLDOWN_SECS, step),
            RateLimitKind::RateLimited => ladder_secs(RATE_LIMIT_COOLDOWN_SECS, step),
            RateLimitKind::Capacity => ladder_secs(CAPACITY_COOLDOWN_SECS, step),
            RateLimitKind::Unknown => DEFAULT_COOLDOWN_SECS as f64,
        })
    }

    fn clear_failures(&self, id: i64, pool: QuotaPool, model: &str) {
        self.failure_streaks.lock().remove(&(id, pool, model.to_string()));
        self.forbidden_streaks.lock().remove(&id);
    }

    /// 其它 403 的冷却秒数：按该账号连续 403 次数阶梯递增，久未再犯从第一档算
    fn forbidden_cooldown(&self, id: i64) -> f64 {
        let now = Instant::now();
        let mut streaks = self.forbidden_streaks.lock();
        let (count, last) = streaks.entry(id).or_insert((0, now));
        if now.duration_since(*last) > Duration::from_secs(FAILURE_COUNT_TTL_SECS) {
            *count = 0;
        }
        let step = *count;
        *count += 1;
        *last = now;
        ladder_secs(FORBIDDEN_COOLDOWN_SECS, step)
    }

    /// 其它 403：账号级阶梯冷却，返回写进错误状态的提示
    fn forbidden_with_cooldown(&self, id: i64, detail: &UpstreamError) -> String {
        let secs = self.forbidden_cooldown(id);
        self.cool_down_account(id, secs);
        format!("{FORBIDDEN_PREFIX} {}：{detail}", describe_secs(secs))
    }

    /// 403：封号直接停用；要求人工验证的账号退出选号并把验证地址写进错误（不会自愈，冷却没有意义）；
    /// 其它原因整个账号冷却一段时间
    fn handle_forbidden(&self, account: &AgAccount, detail: &UpstreamError) {
        let reason = client::classify_forbidden(&detail.body);
        let message = match reason {
            ForbiddenKind::Banned => {
                if let Err(e) = self.store.set_disabled(account.id, true) {
                    tracing::warn!("停用 Antigravity 账号 #{} 失败: {e}", account.id);
                }
                format!("{BANNED_PREFIX}：{detail}")
            }
            ForbiddenKind::ValidationRequired => match client::validation_url(&detail.body) {
                Some(url) => format!("{VALIDATION_REQUIRED_PREFIX}；验证地址：{url}"),
                None => format!("{VALIDATION_REQUIRED_PREFIX}：{detail}"),
            },
            ForbiddenKind::TierMismatch => match client::resolved_tier(&detail.body) {
                // 写回实际档位后下次请求即带正确的 userTier，不冷却
                Some(tier) => {
                    if let Err(e) = self.store.update_project(account.id, None, Some(&tier)) {
                        tracing::warn!("更新 Antigravity 账号 #{} 档位失败: {e}", account.id);
                    }
                    format!("{TIER_MISMATCH_PREFIX} {tier}：{detail}")
                }
                None => self.forbidden_with_cooldown(account.id, detail),
            },
            ForbiddenKind::Other => self.forbidden_with_cooldown(account.id, detail),
        };
        tracing::warn!("Antigravity 账号 #{}（{}）{message}", account.id, account.email);
        if let Err(e) = self.store.set_error(account.id, Some(&message)) {
            tracing::warn!("记录 Antigravity 账号 #{} 错误状态失败: {e}", account.id);
        }
    }

    /// 会话最近一次成功的账号（过期的顺手清掉）；只用于维护记录，不参与选号
    fn sticky_account(&self, session_key: &str) -> Option<i64> {
        let mut map = self.sticky_sessions.lock();
        match map.get(session_key) {
            Some((id, last)) if last.elapsed() < Duration::from_secs(STICKY_SESSION_TTL_SECS) => Some(*id),
            Some(_) => {
                map.remove(session_key);
                None
            }
            None => None,
        }
    }

    fn bind_session(&self, session_key: &str, id: i64) {
        // 清理已过期的会话记录，但不再用粘着账号覆盖用户拖动后的顺序
        let _ = self.sticky_account(session_key);
        let mut map = self.sticky_sessions.lock();
        if map.len() >= STICKY_SESSION_MAX && !map.contains_key(session_key) {
            let ttl = Duration::from_secs(STICKY_SESSION_TTL_SECS);
            map.retain(|_, (_, last)| last.elapsed() < ttl);
            if map.len() >= STICKY_SESSION_MAX {
                if let Some(oldest) = map.iter().min_by_key(|(_, last)| *last).map(|(k, _)| k.clone()) {
                    map.remove(&oldest);
                }
            }
        }
        map.insert(session_key.to_string(), (id, Instant::now()));
    }

    /// 本会话近期是否已确认要把系统提示挪进 user（过期的顺手清掉）
    fn session_demoted(&self, session_key: &str) -> bool {
        let mut map = self.demoted_sessions.lock();
        match map.get(session_key) {
            Some(at) if at.elapsed() < Duration::from_secs(STICKY_SESSION_TTL_SECS) => true,
            Some(_) => {
                map.remove(session_key);
                false
            }
            None => false,
        }
    }

    fn remember_demoted(&self, session_key: &str) {
        let mut map = self.demoted_sessions.lock();
        if map.len() >= STICKY_SESSION_MAX && !map.contains_key(session_key) {
            let ttl = Duration::from_secs(STICKY_SESSION_TTL_SECS);
            map.retain(|_, at| at.elapsed() < ttl);
            if map.len() >= STICKY_SESSION_MAX
                && let Some(oldest) = map.iter().min_by_key(|(_, at)| **at).map(|(k, _)| k.clone())
            {
                map.remove(&oldest);
            }
        }
        map.insert(session_key.to_string(), Instant::now());
    }

    /// 成功后记录使用时间：同一账号一分钟内只落一次盘，避免每个请求都 fsync
    fn record_used(&self, id: i64) {
        let due = {
            let mut flushed = self.last_used_flushed.lock();
            let due = flushed
                .get(&id)
                .is_none_or(|t| t.elapsed() >= Duration::from_secs(LAST_USED_FLUSH_SECS));
            if due {
                flushed.insert(id, Instant::now());
            }
            due
        };
        if due
            && let Err(e) = self.store.touch_used(id)
        {
            tracing::warn!("记录 Antigravity 账号 #{id} 使用时间失败: {e}");
        }
    }

    /// 累计计数 +1：只在内存累加，后台定时批量落盘，请求路径不写库
    fn count(&self, id: i64, counter: AgCounter) {
        self.store.increment(id, counter);
    }

    fn refresh_lock(&self, id: i64) -> Arc<tokio::sync::Mutex<()>> {
        self.refresh_locks.lock().entry(id).or_default().clone()
    }

    /// 拿到可用的 access token；临近过期或 `force` 时先刷新
    async fn ensure_token(&self, account: &AgAccount, force: bool) -> anyhow::Result<String> {
        let fresh = |a: &AgAccount| {
            a.access_token.clone().filter(|_| {
                a.expires_at_ms.is_some_and(|exp| exp - TOKEN_REFRESH_SKEW_MS > now_ms())
            })
        };
        if !force
            && let Some(token) = fresh(account) {
                return Ok(token);
            }
        let lock = self.refresh_lock(account.id);
        let _guard = lock.lock().await;
        // 等锁期间可能已被别的请求刷新
        let current = self.store.get(account.id)?.unwrap_or_else(|| account.clone());
        if (!force || current.access_token != account.access_token)
            && let Some(token) = fresh(&current) {
                return Ok(token);
            }
        match client::refresh_access_token(&self.api_client, &self.oauth, &current.refresh_token).await {
            Ok(t) => {
                let expires_at = now_ms() + t.expires_in * 1000;
                self.store
                    .update_tokens(current.id, &t.access_token, expires_at, t.refresh_token.as_deref())?;
                Ok(t.access_token)
            }
            Err(e) => {
                let reauth = e.downcast_ref::<UpstreamError>().is_some_and(UpstreamError::is_invalid_grant);
                let msg = if reauth { REAUTH_REQUIRED.to_string() } else { format!("刷新 token 失败: {e}") };
                self.count(current.id, AgCounter::RefreshFailure);
                self.store.set_error(current.id, Some(&msg))?;
                Err(anyhow::anyhow!(msg))
            }
        }
    }

    async fn ensure_project(&self, account: &AgAccount, token: &str) -> (Option<String>, String) {
        if account.project_id.is_some() && account.tier.is_some() {
            return (
                account.project_id.clone(),
                client::normalize_user_tier(account.tier.as_deref()),
            );
        }
        match client::load_code_assist(&self.api_client, token).await {
            Ok(info) => {
                if let Err(e) = self.store.update_project(account.id, info.project_id.as_deref(), info.tier.as_deref()) {
                    tracing::warn!("保存 Antigravity projectId 失败: {e}");
                }
                let project = info.project_id.or_else(|| account.project_id.clone());
                let tier = client::normalize_user_tier(info.tier.as_deref().or(account.tier.as_deref()));
                (project, tier)
            }
            Err(e) => {
                tracing::warn!("Antigravity 账号 #{} loadCodeAssist 失败: {e}", account.id);
                (
                    account.project_id.clone(),
                    client::normalize_user_tier(account.tier.as_deref()),
                )
            }
        }
    }

    /// 本轮候选账号按拖动后的顺序排列；不可用账号跳过，失败时依次回退。
    /// 会话粘着不再覆盖用户排序，账号读内存快照，不碰 SQLite。
    fn candidates(&self, model: &str, _session_key: Option<&str>) -> Result<Vec<Arc<AgAccount>>, AgError> {
        let all = self
            .store
            .snapshot()
            .map_err(|e| AgError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        let enabled: Vec<Arc<AgAccount>> = all
            .iter()
            .filter(|a| !a.disabled && !needs_manual_action(a.last_error.as_deref()))
            .cloned()
            .collect();
        if enabled.is_empty() {
            return Err(AgError::new(StatusCode::SERVICE_UNAVAILABLE, "没有可用的 Antigravity 账号"));
        }
        // 账号卡片上单独关掉的模块：该号不接这类模型
        let module = models::module_of(model);
        let enabled: Vec<Arc<AgAccount>> = enabled
            .into_iter()
            .filter(|a| !a.disabled_models.iter().any(|id| id == model)
                && module.is_none_or(|m| !a.disabled_modules.contains(&m)))
            .collect();
        if enabled.is_empty() {
            return Err(AgError::new(
                StatusCode::SERVICE_UNAVAILABLE,
                format!("所有可用账号都关掉了 {model} 或其所属模块"),
            ));
        }
        // 按各账号最近一次拉到的模型列表实时挑：列表里有该模型的号优先；
        // 还没拉过列表的号视为可能支持。没有任何号列出该模型（别名、隐藏模型）时照常全部试。
        let lists = |a: &AgAccount| a.quota.as_ref().and_then(|q| q.get("models")).and_then(Value::as_array).cloned();
        let listed = |a: &AgAccount| {
            lists(a).is_some_and(|list| list.iter().any(|m| m.get("id").and_then(Value::as_str) == Some(model)))
        };
        let pool: Vec<Arc<AgAccount>> = if enabled.iter().any(|a| listed(a)) {
            enabled.into_iter().filter(|a| listed(a) || lists(a).is_none()).collect()
        } else {
            enabled
        };
        let mut ready: Vec<Arc<AgAccount>> = pool.into_iter().filter(|a| !self.ready_pools(a, model).is_empty()).collect();
        if ready.is_empty() {
            return Err(AgError::new(
                StatusCode::TOO_MANY_REQUESTS,
                format!("所有 Antigravity 账号在 {model} 上都已限流，请稍后再试"),
            ));
        }
        ready.sort_by_key(|a| (a.sort_order, a.id));
        Ok(ready)
    }

    pub async fn stream_generate(
        &self,
        envelope: &Value,
        model: &str,
        session_key: Option<&str>,
        original_request: &crate::anthropic::types::MessagesRequest,
        raw: &Value,
        avoid: &[i64],
    ) -> Result<(reqwest::Response, Option<signatures::SignatureContext>, i64), AgError> {
        let mut candidates = self.candidates(model, session_key)?;
        candidates.sort_by_key(|account| avoid.contains(&account.id));
        let mut last_error = AgError::new(StatusCode::BAD_GATEWAY, "Antigravity 上游调用失败");
        // 失败全是 429（夹着某池没有这个模型的 404 也算）时整体按限流返回，客户端会退避重试
        let mut all_rate_limited = true;
        let mut rate_limited: Option<String> = None;
        let user_agent = client::user_agent();
        let mut thinking_recovery = Some(());
        // 上游疑似按整句拉黑了系统提示时置位：本请求后续所有账号都改用「指令挪进 user」的形态；
        // 本会话之前已确认要挪的请求一开始就挪，不再先吃一次无明细 429。
        // Gemini 与 Claude 都会被拦：CCPA 对 Claude 5.5 拒收 Claude Code 的身份声明（实测 2026-11-23）
        let mut demote_system = session_key.is_some_and(|key| self.session_demoted(key));
        if demote_system {
            tracing::info!(model, "Antigravity 本会话已确认系统提示会被上游拦截，直接挪进 user 消息");
        }
        // 本请求里已经不能再用的号（token 刷新失败、403）：后面的池也跳过
        let mut skipped: HashSet<i64> = HashSet::new();
        // 同一个号换池时复用 token、project 与档位，不重复刷新
        let mut prepared: HashMap<i64, (String, Option<String>, String)> = HashMap::new();
        let mut attempt = 0usize;

        for pool in QuotaPool::ORDER {
            let bases = self.generate_bases(pool);
            if bases.is_empty() {
                continue;
            }
            let accounts: Vec<Arc<AgAccount>> = candidates
                .iter()
                .filter(|a| !skipped.contains(&a.id) && pool_serves(a, pool, model) && !self.pool_cooling(a.id, pool, model))
                .take(MAX_ACCOUNT_ATTEMPTS)
                .cloned()
                .collect();
            for account in &accounts {
                if skipped.contains(&account.id) {
                    continue;
                }
                if attempt > 0 {
                    jittered_sleep(ACCOUNT_SWITCH_DELAY_MS, ACCOUNT_SWITCH_JITTER_MS).await;
                }
                attempt += 1;
                let cached = prepared.get(&account.id).cloned();
                let (mut token, project, user_tier) = match cached {
                    Some(ready) => ready,
                    None => {
                        let token = match self.ensure_token(account, false).await {
                            Ok(t) => t,
                            Err(e) => {
                                all_rate_limited = false;
                                skipped.insert(account.id);
                                last_error = AgError::new(StatusCode::BAD_GATEWAY, format!("{}: {e}", account.email));
                                continue;
                            }
                        };
                        let (project, user_tier) = self.ensure_project(account, &token).await;
                        prepared.insert(account.id, (token.clone(), project.clone(), user_tier.clone()));
                        (token, project, user_tier)
                    }
                };
                let session_id = upstream_session_id(account.id, session_key);
                let mut restored = envelope.clone();
                let mut signature_context = signatures::prepare(&mut restored, model, account.id, pool, session_key);
                converter::restore_thinking_config(&mut restored, original_request, raw, model);
                if demote_system {
                    converter::demote_system_instruction(&mut restored);
                }
                let mut ccpa_body = restored.clone();
                if let Some(p) = &project {
                    ccpa_body["project"] = Value::String(p.clone());
                }
                ccpa_body["userAgent"] = Value::String(ENVELOPE_USER_AGENT.to_string());
                ccpa_body["request"]["sessionId"] = Value::String(session_id.clone());
                let mut aicode_body = to_aicode_request(&restored, model, &user_tier, &session_id);
                let aicode = pool == QuotaPool::Aicode;

                let mut retried_auth = false;
                let mut retried_in_place = false;
                let mut not_found_everywhere = true;
                'endpoints: for (endpoint_index, base) in bases.iter().enumerate() {
                    if endpoint_index > 0 {
                        jittered_sleep(ENDPOINT_SWITCH_DELAY_MS, ENDPOINT_SWITCH_JITTER_MS).await;
                    }
                    loop {
                        let url = format!("{base}{STREAM_GENERATE_PATH}");
                        let req_body = if aicode { &aicode_body } else { &ccpa_body };
                        let sent = self
                            .generate_client
                            .post(&url)
                            .bearer_auth(&token)
                            .header(header::USER_AGENT, &user_agent)
                            .json(req_body)
                            .send()
                            .await;
                        let resp = match sent {
                            Ok(r) => r,
                            Err(e) => {
                                tracing::warn!("Antigravity {base} 请求失败: {e}");
                                if !e.is_connect() {
                                    // 请求可能已送达上游：不换端点重发，避免重复扣额度
                                    self.count(account.id, AgCounter::Failure);
                                    return Err(AgError::new(StatusCode::BAD_GATEWAY, e.to_string()));
                                }
                                all_rate_limited = false;
                                not_found_everywhere = false;
                                last_error = AgError::new(StatusCode::BAD_GATEWAY, e.to_string());
                                continue 'endpoints;
                            }
                        };
                        let status = resp.status();
                        if status.is_success() {
                            self.count(account.id, AgCounter::Success);
                            self.record_used(account.id);
                            self.clear_failures(account.id, pool, model);
                            if let Some(key) = session_key {
                                self.bind_session(key, account.id);
                                if demote_system {
                                    self.remember_demoted(key);
                                }
                            }
                            if account.last_error.is_some()
                                && let Err(e) = self.store.set_error(account.id, None)
                            {
                                tracing::warn!("清除 Antigravity 账号 #{} 错误状态失败: {e}", account.id);
                            }
                            tracing::info!("Antigravity 账号 #{}（{}）经 {} 池处理 {model}", account.id, account.email, pool.key());
                            return Ok((resp, signature_context, account.id));
                        }
                        let text = resp.text().await.unwrap_or_default();
                        let detail = UpstreamError { status: status.as_u16(), body: text };
                        tracing::warn!("Antigravity 账号 #{} {model}（{} 池）失败: {detail}", account.id, pool.key());
                        if status != StatusCode::NOT_FOUND {
                            not_found_everywhere = false;
                        }
                        match status {
                            StatusCode::TOO_MANY_REQUESTS => {
                                let suspected_block = client::is_suspected_prompt_block(&detail.body);
                                // 无明细的 RESOURCE_EXHAUSTED 多半是上游按整句拉黑了系统提示，和账号额度无关：
                                // 不冷却账号，把客户端指令挪进首条 user 消息后原号重试一次
                                if suspected_block && !demote_system && converter::demote_system_instruction(&mut ccpa_body) {
                                    demote_system = true;
                                    aicode_body = to_aicode_request(&ccpa_body, model, &user_tier, &session_id);
                                    tracing::warn!(account_id = account.id, model,
                                        "Antigravity 疑似系统提示含上游拦截句（无明细 429），客户端指令挪进 user 消息后原号重试");
                                    continue;
                                }
                                if suspected_block && demote_system {
                                    tracing::warn!(account_id = account.id, model,
                                        "Antigravity 系统提示挪走后仍回无明细 429，按普通限流处理");
                                }
                                let hinted = client::parse_retry_delay_secs(&detail.body);
                                // 很快就能恢复：原号等一下再试，比换号更像真人，也保住前缀缓存
                                if let Some(wait) = hinted.filter(|s| !retried_in_place && *s <= RETRY_IN_PLACE_MAX_SECS) {
                                    retried_in_place = true;
                                    tokio::time::sleep(Duration::from_secs_f64(wait.max(0.5))).await;
                                    continue;
                                }
                                let kind = client::classify_rate_limit(&detail.body);
                                let secs = self.rate_limit_cooldown(account.id, pool, model, kind, hinted);
                                tracing::info!("Antigravity 账号 #{} {model} 在 {} 池限流（{kind:?}），该池冷却 {secs:.0}s", account.id, pool.key());
                                self.cool_down(account.id, pool, model, secs);
                                rate_limited = Some(detail.to_string());
                                last_error = AgError::new(StatusCode::TOO_MANY_REQUESTS, detail.to_string());
                                break 'endpoints;
                            }
                            StatusCode::FORBIDDEN => {
                                all_rate_limited = false;
                                skipped.insert(account.id);
                                self.handle_forbidden(account, &detail);
                                last_error = AgError::new(StatusCode::BAD_GATEWAY, detail.to_string());
                                break 'endpoints;
                            }
                            StatusCode::NOT_FOUND => {
                                // 可能只是该端点没有这个模型，先试下一个端点；不算账号故障，不影响整体按限流返回
                                last_error = AgError::new(StatusCode::BAD_GATEWAY, detail.to_string());
                                continue 'endpoints;
                            }
                            StatusCode::UNAUTHORIZED if !retried_auth => {
                                retried_auth = true;
                                all_rate_limited = false;
                                match self.ensure_token(account, true).await {
                                    Ok(t) => {
                                        token = t;
                                        if let Some(ready) = prepared.get_mut(&account.id) {
                                            ready.0 = token.clone();
                                        }
                                        continue;
                                    }
                                    Err(e) => {
                                        skipped.insert(account.id);
                                        last_error = AgError::new(StatusCode::BAD_GATEWAY, e.to_string());
                                        break 'endpoints;
                                    }
                                }
                            }
                            StatusCode::BAD_REQUEST => {
                                let missing_signature = (models::is_claude(model)
                                    && client::is_missing_thinking_signature(&detail.body))
                                    || (models::is_gemini(model)
                                        && client::is_missing_function_call_signature(&detail.body));
                                if missing_signature && thinking_recovery.take().is_some()
                                {
                                    let mut repaired = envelope.clone();
                                    signature_context = signatures::prepare_without_thinking(
                                        &mut repaired, model, account.id, pool, session_key,
                                    );
                                    converter::restore_thinking_config(&mut repaired, original_request, raw, model);
                                    if let Some(p) = &project { repaired["project"] = Value::String(p.clone()); }
                                    repaired["userAgent"] = Value::String(ENVELOPE_USER_AGENT.to_string());
                                    repaired["request"]["sessionId"] = Value::String(session_id.clone());
                                    aicode_body = to_aicode_request(&repaired, model, &user_tier, &session_id);
                                    ccpa_body = repaired;
                                    tracing::warn!(account_id = account.id, model,
                                        "Antigravity 历史思考签名缺失，保留正文和工具、修复缓存后原号重试一次");
                                    continue;
                                }
                                return Err(AgError::new(StatusCode::BAD_REQUEST, detail.to_string()));
                            }
                            s if s.is_server_error() => {
                                all_rate_limited = false;
                                last_error = AgError::new(StatusCode::BAD_GATEWAY, detail.to_string());
                                continue 'endpoints;
                            }
                            _ => {
                                all_rate_limited = false;
                                if let Err(e) = self.store.set_error(account.id, Some(&detail.to_string())) {
                                    tracing::warn!("记录 Antigravity 账号 #{} 错误状态失败: {e}", account.id);
                                }
                                last_error = AgError::new(StatusCode::BAD_GATEWAY, detail.to_string());
                                break 'endpoints;
                            }
                        }
                    }
                }
                // 走到这里说明这个号在这个池本轮没成功（400 已提前返回，属于请求本身的问题，不计）
                self.count(account.id, AgCounter::Failure);
                if not_found_everywhere {
                    // 该池每个端点都说没有这个模型：只停这个号在这个池的这个模型，不连坐另一个池和其它模型
                    self.cool_down(account.id, pool, model, MODEL_NOT_FOUND_COOLDOWN_SECS);
                }
            }
        }
        match rate_limited {
            Some(detail) if all_rate_limited => Err(AgError::new(StatusCode::TOO_MANY_REQUESTS, detail)),
            _ => Err(last_error),
        }
    }

    /// 该额度池的生成接口基址，按顺序尝试；测试只走注入的本地地址，没注入的池视为没有端点
    fn generate_bases(&self, pool: QuotaPool) -> Vec<String> {
        #[cfg(test)]
        {
            if !self.generate_endpoints.is_empty() {
                return self.generate_endpoints.get(&pool).cloned().into_iter().collect();
            }
        }
        pool.generate_bases().iter().map(|base| (*base).to_string()).collect()
    }

    // === 管理操作 ===

    /// 强制刷新 token，并重新拉 projectId 与额度
    pub async fn refresh_account(&self, id: i64) -> anyhow::Result<Option<AgAccountView>> {
        let Some(account) = self.store.get(id)? else {
            return Ok(None);
        };
        let token = self.ensure_token(&account, true).await?;
        let info = client::load_code_assist(&self.api_client, &token).await?;
        self.store.update_project(id, info.project_id.as_deref(), info.tier.as_deref())?;
        let project = info.project_id.or(account.project_id);
        let quota = client::fetch_quota(&self.api_client, &token, project.as_deref()).await?;
        self.store.update_quota(id, &quota)?;
        self.store.set_error(id, None)?;
        // 手动刷新说明用户想立即重试，清掉该号的限流冷却
        self.forget_account_state(id);
        Ok(self.store.get(id)?.as_ref().map(AgAccountView::from))
    }

    pub fn set_display_name(&self, id: i64, display_name: Option<&str>) -> anyhow::Result<bool> {
        self.store.set_display_name(id, display_name)
    }

    pub fn set_account_order(&self, ids: &[i64]) -> anyhow::Result<()> {
        self.store.set_account_order(ids)
    }

    pub fn set_metadata(&self, id: i64, priority: u32, remark: Option<&str>) -> anyhow::Result<bool> {
        self.store.set_metadata(id, priority, remark)
    }

    /// 将模型名解析为当前账号池实际可调度的上游模型 id：
    /// 合成 Max 档位若尚未被任何启用账号原生下发，自动落到对应的 High 档位。
    pub fn resolve_upstream_model(&self, model: &str) -> anyhow::Result<String> {
        let mapped = models::map_model(model);
        let Some(fallback) = models::fallback_tier_model(&mapped) else {
            return Ok(mapped);
        };
        let accounts = self.store.snapshot()?;
        let native_available = accounts.iter().filter(|a| !a.disabled).any(|a| {
            a.quota
                .as_ref()
                .and_then(|q| q.get("models"))
                .and_then(Value::as_array)
                .is_some_and(|list| list.iter().any(|m| m.get("id").and_then(Value::as_str) == Some(mapped.as_str())))
        });
        Ok(if native_available { mapped } else { fallback.to_string() })
    }

    pub fn set_model_disabled(&self, id: i64, model: &str, disabled: bool) -> anyhow::Result<bool> {
        self.set_models_disabled(id, &[model.to_string()], disabled)
    }

    pub fn set_models_disabled(&self, id: i64, requested: &[String], disabled: bool) -> anyhow::Result<bool> {
        if requested.is_empty() {
            anyhow::bail!("模型不在当前目录中: 空列表");
        }
        let catalog = self.model_catalog()?;
        let mut upstreams = Vec::new();
        for model in requested {
            let Some(entry) = catalog.iter().find(|entry| entry.id == *model) else {
                anyhow::bail!("模型不在当前目录中: {model}");
            };
            if !upstreams.contains(&entry.upstream_model_id) {
                upstreams.push(entry.upstream_model_id.clone());
            }
        }
        self.store.set_models_disabled(id, &upstreams, disabled)
    }

    pub fn set_disabled(&self, id: i64, disabled: bool) -> anyhow::Result<bool> {
        self.store.set_disabled(id, disabled)
    }

    pub fn set_module_disabled(&self, id: i64, module: models::AgModule, disabled: bool) -> anyhow::Result<bool> {
        self.store.set_module_disabled(id, module, disabled)
    }

    /// 失败计数清零，同时清掉该号的限流冷却，下次请求可以立即用它
    pub fn reset_failures(&self, id: i64) -> anyhow::Result<bool> {
        let found = self.store.reset_failures(id)?;
        if found {
            self.forget_account_state(id);
        }
        Ok(found)
    }

    pub fn delete(&self, id: i64) -> anyhow::Result<bool> {
        self.forget_account_state(id);
        self.sticky_sessions.lock().retain(|_, (aid, _)| *aid != id);
        self.last_used_flushed.lock().remove(&id);
        self.store.delete(id)
    }

    /// 清掉某账号在内存里的冷却与失败计数
    fn forget_account_state(&self, id: i64) {
        self.cooldowns.lock().retain(|(aid, _, _), _| *aid != id);
        self.account_cooldowns.lock().remove(&id);
        self.failure_streaks.lock().retain(|(aid, _, _), _| *aid != id);
        self.forbidden_streaks.lock().remove(&id);
    }

    pub fn oauth_status(&self, session_id: &str) -> Option<OAuthSessionView> {
        self.oauth_sessions.lock().get(session_id).cloned()
    }

    fn set_oauth_status(&self, session_id: &str, view: OAuthSessionView) {
        self.oauth_sessions.lock().insert(session_id.to_string(), view);
    }

    /// 开始一次 OAuth 登录：在本机回环地址上监听回调，返回需要在浏览器里打开的授权地址
    pub async fn start_oauth(self: &Arc<Self>) -> anyhow::Result<OAuthStart> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();
        let redirect_uri = format!("http://127.0.0.1:{port}{OAUTH_CALLBACK_PATH}");
        let session_id = uuid::Uuid::new_v4().simple().to_string();
        let state = uuid::Uuid::new_v4().simple().to_string();
        let auth_url = client::auth_url(&self.oauth, &redirect_uri, &state);
        self.set_oauth_status(
            &session_id,
            OAuthSessionView { status: OAuthStatus::Pending, email: None, error: None },
        );

        let this = self.clone();
        let sid = session_id.clone();
        tokio::spawn(async move {
            let timeout = Duration::from_secs(OAUTH_SESSION_TIMEOUT_SECS);
            let result = match tokio::time::timeout(timeout, this.await_callback(listener, &state, &redirect_uri)).await {
                Ok(r) => r,
                Err(_) => Err(anyhow::anyhow!("等待登录超时")),
            };
            let view = match result {
                Ok(email) => OAuthSessionView { status: OAuthStatus::Success, email: Some(email), error: None },
                Err(e) => {
                    tracing::warn!("Antigravity OAuth 登录失败: {e}");
                    OAuthSessionView { status: OAuthStatus::Error, email: None, error: Some(e.to_string()) }
                }
            };
            this.set_oauth_status(&sid, view);
        });
        Ok(OAuthStart { session_id, auth_url })
    }

    /// 等浏览器带着授权码回调；与回调路径无关的请求（如 favicon）直接 404 后继续等
    async fn await_callback(&self, listener: TcpListener, state: &str, redirect_uri: &str) -> anyhow::Result<String> {
        loop {
            let (mut sock, _) = listener.accept().await?;
            let mut buf = vec![0u8; CALLBACK_MAX_REQUEST_BYTES];
            let n = sock.read(&mut buf).await?;
            let request = String::from_utf8_lossy(&buf[..n]);
            let target = request.split_whitespace().nth(1).unwrap_or_default().to_string();
            let Some(query) = target.strip_prefix(OAUTH_CALLBACK_PATH).and_then(|r| r.strip_prefix('?')) else {
                let _ = sock.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
                continue;
            };
            let params: HashMap<String, String> = query
                .split('&')
                .filter_map(|kv| kv.split_once('='))
                .map(|(k, v)| (k.to_string(), urlencoding::decode(&v.replace('+', " ")).map(|s| s.into_owned()).unwrap_or_default()))
                .collect();
            // state 不匹配的请求不是本次登录的回调，拒绝后继续等，避免被无关请求打断登录
            if params.get("state").map(String::as_str) != Some(state) {
                let _ = sock.write_all(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
                continue;
            }
            let result = self.finish_oauth(&params, redirect_uri).await;
            let html = if result.is_ok() { OAUTH_SUCCESS_HTML } else { OAUTH_FAILURE_HTML };
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{html}",
                html.len()
            );
            let _ = sock.write_all(response.as_bytes()).await;
            return result;
        }
    }

    async fn finish_oauth(&self, params: &HashMap<String, String>, redirect_uri: &str) -> anyhow::Result<String> {
        if let Some(err) = params.get("error") {
            anyhow::bail!("Google 拒绝授权: {err}");
        }
        let code = params.get("code").filter(|c| !c.is_empty()).ok_or_else(|| anyhow::anyhow!("回调缺少授权码"))?;
        let tokens = client::exchange_code(&self.api_client, &self.oauth, code, redirect_uri).await?;
        let refresh_token = tokens
            .refresh_token
            .clone()
            .ok_or_else(|| anyhow::anyhow!("Google 未返回 refresh token"))?;
        let user = client::user_info(&self.api_client, &tokens.access_token).await?;
        let project = match client::load_code_assist(&self.api_client, &tokens.access_token).await {
            Ok(info) => Some(info),
            Err(e) => {
                tracing::warn!("登录后 loadCodeAssist 失败（可稍后刷新）: {e}");
                None
            }
        };
        let id = self.store.upsert(&NewAccount {
            email: &user.email,
            name: user.name.as_deref(),
            refresh_token: &refresh_token,
            access_token: &tokens.access_token,
            expires_at_ms: now_ms() + tokens.expires_in * 1000,
            project_id: project.as_ref().and_then(|p| p.project_id.as_deref()),
            tier: project.as_ref().and_then(|p| p.tier.as_deref()),
        })?;
        let project_id = project.and_then(|p| p.project_id);
        match client::fetch_quota(&self.api_client, &tokens.access_token, project_id.as_deref()).await {
            Ok(q) => self.store.update_quota(id, &q)?,
            Err(e) => tracing::warn!("登录后拉取额度失败: {e}"),
        }
        tracing::info!("Antigravity 账号已登录: #{id} {}", user.email);
        Ok(user.email)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 临时账号库，测试结束后移到废纸篓
    struct TempDb(std::path::PathBuf);

    impl Drop for TempDb {
        fn drop(&mut self) {
            let trash = std::path::PathBuf::from(std::env::var_os("HOME").unwrap()).join(".Trash");
            let _ = std::fs::create_dir_all(&trash);
            let _ = std::fs::rename(&self.0, trash.join(self.0.file_name().unwrap()));
        }
    }

    fn provider_with_accounts(emails: &[&str]) -> (TempDb, AntigravityProvider, Vec<i64>) {
        let dir = std::env::temp_dir().join(format!("ag-provider-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let store = Arc::new(AgStore::open_or_create(&dir.join("ag.sqlite3")).unwrap());
        let ids = emails
            .iter()
            .map(|email| {
                store
                    .upsert(&NewAccount {
                        email,
                        name: None,
                        refresh_token: "r",
                        access_token: "a",
                        expires_at_ms: i64::MAX,
                        project_id: Some("p"),
                        tier: None,
                    })
                    .unwrap()
            })
            .collect();
        let provider = AntigravityProvider::new(store, None, TlsBackend::Rustls, OAuthClient::for_tests()).unwrap();
        (TempDb(dir), provider, ids)
    }

    #[tokio::test]
    async fn missing_thinking_signature_recovers_once_and_repairs_cached_history() {
        use axum::{Json, Router, response::IntoResponse};
        use crate::anthropic::types::MessagesRequest;

        for (missing_signature, succeeds_after_retry) in [(true, true), (true, false), (false, true)] {
            let (_db, mut provider, ids) = provider_with_accounts(&["signature-recovery@test.invalid"]);
            provider.store.update_project(ids[0], Some("p"), Some("g1-ultra-tier")).unwrap();
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            provider.generate_endpoints.insert(QuotaPool::Aicode, format!("http://{}/v1alpha", listener.local_addr().unwrap()));
            provider.generate_client = Client::builder().no_proxy().build().unwrap();
            let requests = Arc::new(Mutex::new(Vec::<Value>::new()));
            let captured = requests.clone();
            let app = Router::new().fallback(move |Json(body): Json<Value>| {
                let captured = captured.clone();
                async move {
                    let mut requests = captured.lock();
                    requests.push(body);
                    if requests.len() > 1 && succeeds_after_retry {
                        return (StatusCode::OK, "ok").into_response();
                    }
                    let message = if missing_signature {
                        "messages.55.content.1.thinking.signature: Field required"
                    } else { "messages.55.content.1.tool_use.id: Field required" };
                    let native = serde_json::json!({ "type": "error", "error": {
                        "type": "invalid_request_error", "message": message
                    } });
                    (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": {
                        "code": 400, "status": "INVALID_ARGUMENT", "message": native.to_string()
                    } }))).into_response()
                }
            });
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
            let mut raw = serde_json::json!({
                "model": "claude-opus-5-5-high", "max_tokens": 4096,
                "thinking": { "type": "adaptive" },
                "metadata": { "user_id": format!("user_test_session_{}", uuid::Uuid::new_v4()) },
                "tools": [{ "name": "probe", "input_schema": { "type": "object" } }],
                "messages": [{ "role": "user", "content": "signature recovery test" }]
            });
            let req: MessagesRequest = serde_json::from_value(raw.clone()).unwrap();
            let mut initial = converter::convert(&req, &raw);
            signatures::prepare(&mut initial.envelope, &initial.model, ids[0], QuotaPool::Aicode, initial.session_key.as_deref()).unwrap()
                .remember(&[
                    serde_json::json!({ "text": "answer", "thoughtSignature": "private-text" }),
                    serde_json::json!({ "text": "", "thought": true, "thoughtSignature": "opaque-carrier" }),
                    serde_json::json!({ "functionCall": { "name": "probe", "args": {}, "id": "toolu_recovery" }, "thoughtSignature": "private-tool" }),
                ]);
            raw["messages"].as_array_mut().unwrap().extend([
                serde_json::json!({ "role": "assistant", "content": [
                    { "type": "text", "text": "answer" },
                    { "type": "tool_use", "id": "toolu_recovery", "name": "probe", "input": {} }
                ] }),
                serde_json::json!({ "role": "user", "content": [
                    { "type": "tool_result", "tool_use_id": "toolu_recovery", "content": "ok" }
                ] }),
            ]);
            let req: MessagesRequest = serde_json::from_value(raw.clone()).unwrap();
            let converted = converter::convert(&req, &raw);
            let result = provider.stream_generate(&converted.envelope, &converted.model, converted.session_key.as_deref(), &req, &raw, &[]).await;
            if missing_signature && succeeds_after_retry {
                let (response, context, _) = result.unwrap();
                assert!(context.is_some());
                assert_eq!(response.text().await.unwrap(), "ok");
            } else { assert_eq!(result.err().unwrap().status, StatusCode::BAD_REQUEST); }
            server.abort();
            let _ = server.await;
            let requests = requests.lock();
            assert_eq!(requests.len(), if missing_signature { 2 } else { 1 });
            // 首次请求：缓存里的 thought 已按 Claude 规则合并成一个块并放在正文前。
            assert_eq!(requests[0]["contents"][1]["parts"][0]["thought"], true);
            assert_eq!(requests[0]["contents"][1]["parts"][0]["thoughtSignature"], "opaque-carrier");
            assert_eq!(requests[0]["contents"][1]["parts"][1]["text"], "answer");
            if missing_signature {
                let parts = requests[1]["contents"][1]["parts"].as_array().unwrap();
                assert_eq!(parts.len(), 2);
                assert_eq!(parts[0], serde_json::json!({ "text": "answer" }));
                assert_eq!(parts[1]["functionCall"]["id"], "toolu_recovery");
                assert_eq!(parts[1]["thoughtSignature"], super::super::consts::PLACEHOLDER_THOUGHT_SIGNATURE);
                assert_eq!(requests[0]["contents"][2], requests[1]["contents"][2]);
                let mut later = converted.envelope.clone();
                signatures::prepare(&mut later, &converted.model, ids[0], QuotaPool::Aicode, converted.session_key.as_deref());
                assert_eq!(&later["request"]["contents"][1]["parts"], &serde_json::json!(parts));
            }
        }
    }

    #[tokio::test]
    async fn gemini_missing_function_call_signature_recovers_once_with_placeholder() {
        use axum::{Json, Router, response::IntoResponse};
        use crate::anthropic::types::MessagesRequest;

        let (_db, mut provider, ids) = provider_with_accounts(&["gemini-signature@test.invalid"]);
        provider.store.update_project(ids[0], Some("p"), Some("g1-ultra-tier")).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        provider.generate_endpoints.insert(QuotaPool::Ccpa, format!("http://{}/v1alpha", listener.local_addr().unwrap()));
        provider.generate_client = Client::builder().no_proxy().build().unwrap();
        let requests = Arc::new(Mutex::new(Vec::<Value>::new()));
        let captured = requests.clone();
        let app = Router::new().fallback(move |Json(body): Json<Value>| {
            let captured = captured.clone();
            async move {
                let mut requests = captured.lock();
                requests.push(body);
                if requests.len() > 1 {
                    return (StatusCode::OK, "ok").into_response();
                }
                (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": {
                    "code": 400, "status": "INVALID_ARGUMENT",
                    "message": "Function call is missing a thought_signature in functionCall parts. Additional data, function call `default_api:probe` , position 2."
                } }))).into_response()
            }
        });
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
        let mut raw = serde_json::json!({
            "model": "gemini-4-neon", "max_tokens": 4096,
            "metadata": { "user_id": format!("user_test_session_{}", uuid::Uuid::new_v4()) },
            "tools": [{ "name": "probe", "input_schema": { "type": "object" } }],
            "messages": [{ "role": "user", "content": "gemini signature recovery" }]
        });
        let req: MessagesRequest = serde_json::from_value(raw.clone()).unwrap();
        let mut initial = converter::convert(&req, &raw);
        // 缓存里存着一份工具调用无签名的历史，命中后会覆盖 converter 补的占位签名。
        signatures::prepare(&mut initial.envelope, &initial.model, ids[0], QuotaPool::Ccpa, initial.session_key.as_deref()).unwrap()
            .remember(&[
                serde_json::json!({ "text": "answer", "thoughtSignature": "private-text" }),
                serde_json::json!({ "functionCall": { "name": "probe", "args": {}, "id": "call_gemini" } }),
            ]);
        raw["messages"].as_array_mut().unwrap().extend([
            serde_json::json!({ "role": "assistant", "content": [
                { "type": "text", "text": "answer" },
                { "type": "tool_use", "id": "call_gemini", "name": "probe", "input": {} }
            ] }),
            serde_json::json!({ "role": "user", "content": [
                { "type": "tool_result", "tool_use_id": "call_gemini", "content": "ok" }
            ] }),
        ]);
        let req: MessagesRequest = serde_json::from_value(raw.clone()).unwrap();
        let converted = converter::convert(&req, &raw);
        let (response, _, _) = provider
            .stream_generate(&converted.envelope, &converted.model, converted.session_key.as_deref(), &req, &raw, &[])
            .await.unwrap();
        assert_eq!(response.text().await.unwrap(), "ok");
        server.abort();
        let _ = server.await;
        let requests = requests.lock();
        assert_eq!(requests.len(), 2);
        let call = |body: &Value| {
            let contents = body.get("contents").unwrap_or(&body["request"]["contents"]);
            contents[1]["parts"].as_array().unwrap().iter()
                .find(|part| part.get("functionCall").is_some()).cloned().unwrap()
        };
        assert!(call(&requests[0]).get("thoughtSignature").is_none());
        assert_eq!(call(&requests[1])["thoughtSignature"], super::super::consts::PLACEHOLDER_THOUGHT_SIGNATURE);
    }

    fn first_candidate(p: &AntigravityProvider, session: Option<&str>) -> i64 {
        p.candidates("m", session).unwrap()[0].id
    }

    /// 这个号此刻接不了该模型：整号冷却，或能走的额度池都在冷却
    fn cooling(p: &AntigravityProvider, id: i64, model: &str) -> bool {
        p.ready_pools(&p.store.get(id).unwrap().unwrap(), model).is_empty()
    }

    fn cool_all_pools(p: &AntigravityProvider, id: i64, model: &str) {
        for pool in QuotaPool::ORDER {
            p.cool_down(id, pool, model, 60.0);
        }
    }

    /// 无明细 429 = 疑似系统提示被拦截：挪走系统提示原号重试一次，成功则不冷却；
    /// 挪走后仍失败按普通限流冷却；带明细的真实额度 429 不触发兜底。Gemini 与 Claude 一样处理
    #[tokio::test]
    async fn prompt_block_429_demotes_system_once_without_penalizing_account() {
        use axum::{Json, Router, response::IntoResponse};
        use crate::anthropic::types::MessagesRequest;

        const MARKER: &str = "BLOCKED-PHRASE-MARKER";
        // (模型, 上游行为, 期望请求次数, 期望成功, 期望冷却)
        for (model, behavior, expected_requests, succeeds, cooling) in [
            ("gemini-4-carbon-high", "block_system", 2, true, false),
            ("gemini-4-carbon-high", "always_block", 2, false, true),
            ("gemini-4-carbon-high", "real_quota", 1, false, true),
            ("claude-opus-5-5-high", "block_system", 2, true, false),
            ("claude-opus-5-5-high", "always_block", 2, false, true),
            ("claude-opus-5-5-high", "real_quota", 1, false, true),
        ] {
            let (_db, mut provider, ids) = provider_with_accounts(&["prompt-block@test.invalid"]);
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            provider.generate_endpoints.insert(QuotaPool::Ccpa, format!("http://{}/v1internal", listener.local_addr().unwrap()));
            provider.generate_client = Client::builder().no_proxy().build().unwrap();
            let requests = Arc::new(Mutex::new(Vec::<Value>::new()));
            let captured = requests.clone();
            let app = Router::new().fallback(move |Json(body): Json<Value>| {
                let captured = captured.clone();
                async move {
                    let system = body["request"]["systemInstruction"]["parts"][0]["text"].as_str().unwrap_or("").to_string();
                    captured.lock().push(body);
                    let blocked = serde_json::json!({ "error": {
                        "code": 429, "message": "Resource has been exhausted (e.g. check quota).", "status": "RESOURCE_EXHAUSTED"
                    } });
                    match behavior {
                        "block_system" if !system.contains(MARKER) => (StatusCode::OK, "ok").into_response(),
                        "real_quota" => (StatusCode::TOO_MANY_REQUESTS, Json(serde_json::json!({ "error": {
                            "code": 429, "message": "Individual quota reached.", "status": "RESOURCE_EXHAUSTED",
                            "details": [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", "reason": "QUOTA_EXHAUSTED",
                                "metadata": { "quotaResetDelay": "3600s" } }]
                        } }))).into_response(),
                        _ => (StatusCode::TOO_MANY_REQUESTS, Json(blocked)).into_response(),
                    }
                }
            });
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
            let raw = serde_json::json!({
                "model": model, "max_tokens": 4096,
                "system": format!("Keep answers short. {MARKER}"),
                "messages": [{ "role": "user", "content": "hello" }]
            });
            let req: MessagesRequest = serde_json::from_value(raw.clone()).unwrap();
            let converted = converter::convert(&req, &raw);
            let result = provider.stream_generate(&converted.envelope, &converted.model, None, &req, &raw, &[]).await;
            server.abort();
            let _ = server.await;

            assert_eq!(result.is_ok(), succeeds, "{behavior}");
            if !succeeds {
                assert_eq!(result.err().unwrap().status, StatusCode::TOO_MANY_REQUESTS, "{behavior}");
            }
            assert_eq!(provider.pool_cooling(ids[0], QuotaPool::Ccpa, &converted.model), cooling, "{behavior}");
            let requests = requests.lock();
            assert_eq!(requests.len(), expected_requests, "{behavior}");
            if expected_requests == 2 {
                let retry = &requests[1]["request"];
                assert_eq!(retry["systemInstruction"]["parts"][0]["text"], super::super::consts::DEFAULT_IDENTITY);
                let preamble = retry["contents"][0]["parts"][0]["text"].as_str().unwrap();
                assert!(preamble.starts_with("<system_instructions>") && preamble.contains(MARKER));
                assert_eq!(retry["contents"][0]["parts"][1]["text"], "hello");
            }
        }
    }

    /// 同一会话挪走系统提示成功后，后续请求（Gemini 与 Claude 都一样）一开始就挪，不再先吃一次无明细 429；
    /// 记录按会话隔离
    #[tokio::test]
    async fn prompt_block_demotion_is_remembered_per_session() {
        use axum::{Json, Router, response::IntoResponse};
        use crate::anthropic::types::MessagesRequest;

        const MARKER: &str = "BLOCKED-PHRASE-MARKER";
        let (_db, mut provider, _ids) = provider_with_accounts(&["prompt-block-session@test.invalid"]);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        provider.generate_endpoints.insert(QuotaPool::Ccpa, format!("http://{}/v1internal", listener.local_addr().unwrap()));
        provider.generate_client = Client::builder().no_proxy().build().unwrap();
        let requests = Arc::new(Mutex::new(Vec::<Value>::new()));
        let captured = requests.clone();
        // 上游只拦系统提示里带 MARKER 的请求
        let app = Router::new().fallback(move |Json(body): Json<Value>| {
            let captured = captured.clone();
            async move {
                let blocked = body["request"]["systemInstruction"]["parts"][0]["text"]
                    .as_str().is_some_and(|text| text.contains(MARKER));
                captured.lock().push(body);
                if blocked {
                    (StatusCode::TOO_MANY_REQUESTS, Json(serde_json::json!({ "error": {
                        "code": 429, "message": "Resource has been exhausted (e.g. check quota).", "status": "RESOURCE_EXHAUSTED"
                    } }))).into_response()
                } else {
                    (StatusCode::OK, "ok").into_response()
                }
            }
        });
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
        let request = |model: &str| {
            let raw = serde_json::json!({
                "model": model, "max_tokens": 4096,
                "system": format!("Keep answers short. {MARKER}"),
                "messages": [{ "role": "user", "content": "hello" }]
            });
            let req: MessagesRequest = serde_json::from_value(raw.clone()).unwrap();
            let converted = converter::convert(&req, &raw);
            (raw, req, converted)
        };

        // (会话, 期望上游请求次数)：首次先被拦一次再挪；同会话再来直接挪；换个会话重新试
        let (raw, req, converted) = request("gemini-4-carbon-high");
        let mut demoted = Vec::new();
        for (session, expected_requests) in [("session-a", 2), ("session-a", 1), ("session-b", 2)] {
            requests.lock().clear();
            let result = provider.stream_generate(&converted.envelope, &converted.model, Some(session), &req, &raw, &[]).await;
            assert!(result.is_ok(), "{session}");
            let requests = requests.lock();
            assert_eq!(requests.len(), expected_requests, "{session}");
            let sent = &requests[expected_requests - 1]["request"];
            assert_eq!(sent["systemInstruction"]["parts"][0]["text"], super::super::consts::DEFAULT_IDENTITY, "{session}");
            assert!(sent["contents"][0]["parts"][0]["text"].as_str().unwrap().contains(MARKER), "{session}");
            demoted.push(requests[expected_requests - 1].clone());
        }
        // 直接挪与先被拦再挪，发给上游的请求体完全一致
        assert_eq!(demoted[0], demoted[1]);

        // Claude 同样记住：已确认要挪的会话直接挪，一次请求就成功；新会话先被拦一次再挪
        let (raw, req, converted) = request("claude-opus-5-5-high");
        for (session, expected_requests) in [("session-a", 1), ("session-c", 2), ("session-c", 1)] {
            requests.lock().clear();
            let result = provider.stream_generate(&converted.envelope, &converted.model, Some(session), &req, &raw, &[]).await;
            assert!(result.is_ok(), "{session}");
            let requests = requests.lock();
            assert_eq!(requests.len(), expected_requests, "{session}");
            let sent = requests[expected_requests - 1].to_string();
            assert!(sent.contains("<system_instructions>") && sent.contains(MARKER), "{session}");
        }
        server.abort();
        let _ = server.await;
    }

    /// 空流换号：avoid 里的号挪到最后；全在 avoid 里时仍按原顺序回退
    #[tokio::test]
    async fn stream_generate_moves_avoided_accounts_last() {
        use axum::{Router, response::IntoResponse};
        use crate::anthropic::types::MessagesRequest;

        let (_db, mut provider, ids) = provider_with_accounts(&["avoid-a@test.invalid", "avoid-b@test.invalid"]);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        provider.generate_endpoints.insert(QuotaPool::Ccpa, format!("http://{}/v1internal", listener.local_addr().unwrap()));
        provider.generate_client = Client::builder().no_proxy().build().unwrap();
        let app = Router::new().fallback(|| async { (StatusCode::OK, "ok").into_response() });
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
        let raw = serde_json::json!({ "model": "gemini-4-carbon-high", "max_tokens": 64,
            "messages": [{ "role": "user", "content": "hello" }] });
        let req: MessagesRequest = serde_json::from_value(raw.clone()).unwrap();
        let converted = converter::convert(&req, &raw);
        for (avoid, expected) in [(vec![], ids[0]), (vec![ids[0]], ids[1]), (vec![ids[0], ids[1]], ids[0])] {
            let (_, _, account) = provider
                .stream_generate(&converted.envelope, &converted.model, None, &req, &raw, &avoid)
                .await.unwrap();
            assert_eq!(account, expected, "{avoid:?}");
        }
        server.abort();
        let _ = server.await;
    }

    /// 本地起一个同时冒充两个池的上游：路径以 `/v1alpha` 开头算 AICode，其余算 CCPA。
    /// `reply` 按池返回（状态码, 响应体）；返回服务句柄与按顺序记下的 (池, 请求体)
    async fn two_pool_upstream(
        provider: &mut AntigravityProvider,
        reply: fn(QuotaPool) -> (StatusCode, Value),
    ) -> (tokio::task::JoinHandle<()>, Arc<Mutex<Vec<(QuotaPool, Value)>>>) {
        use axum::{Json, Router, extract::OriginalUri, response::IntoResponse};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        provider.generate_endpoints.insert(QuotaPool::Ccpa, format!("http://{addr}/v1internal"));
        provider.generate_endpoints.insert(QuotaPool::Aicode, format!("http://{addr}/v1alpha"));
        provider.generate_client = Client::builder().no_proxy().build().unwrap();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let captured = requests.clone();
        let app = Router::new().fallback(move |OriginalUri(uri): OriginalUri, Json(body): Json<Value>| {
            let captured = captured.clone();
            async move {
                let pool = if uri.path().starts_with("/v1alpha") { QuotaPool::Aicode } else { QuotaPool::Ccpa };
                captured.lock().push((pool, body));
                let (status, body) = reply(pool);
                (status, Json(body)).into_response()
            }
        });
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
        (server, requests)
    }

    fn quota_exhausted_body() -> Value {
        serde_json::json!({ "error": {
            "code": 429, "message": "Individual quota reached.", "status": "RESOURCE_EXHAUSTED",
            "details": [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", "reason": "QUOTA_EXHAUSTED",
                "metadata": { "quotaResetDelay": "3600s" } }]
        } })
    }

    /// 先在每个号上用共享的 CCPA，都用完才按账号顺序用各号的 AICode；某池 429 只冷却该池，号仍可接这个模型
    #[tokio::test]
    async fn ccpa_runs_on_every_account_before_aicode_and_cools_per_pool() {
        use crate::anthropic::types::MessagesRequest;

        let (_db, mut provider, ids) = provider_with_accounts(&["pool-a@test.invalid", "pool-b@test.invalid"]);
        let (server, requests) = two_pool_upstream(&mut provider, |pool| match pool {
            QuotaPool::Ccpa => (StatusCode::TOO_MANY_REQUESTS, quota_exhausted_body()),
            QuotaPool::Aicode => (StatusCode::OK, serde_json::json!({})),
        }).await;
        let raw = serde_json::json!({ "model": "claude-opus-5-5-high", "max_tokens": 64,
            "messages": [{ "role": "user", "content": "hello" }] });
        let req: MessagesRequest = serde_json::from_value(raw.clone()).unwrap();
        let converted = converter::convert(&req, &raw);
        let session = "meta:pool-order";
        let model = converted.model.as_str();

        let (_, _, account) = provider
            .stream_generate(&converted.envelope, model, Some(session), &req, &raw, &[])
            .await.unwrap();
        assert_eq!(account, ids[0]);
        {
            let requests = requests.lock();
            let order: Vec<(QuotaPool, String)> = requests.iter().map(|(pool, body)| {
                let session_id = if *pool == QuotaPool::Aicode { &body["sessionId"] } else { &body["request"]["sessionId"] };
                (*pool, session_id.as_str().unwrap().to_string())
            }).collect();
            let sid = |id: i64| upstream_session_id(id, Some(session));
            assert_eq!(order, vec![
                (QuotaPool::Ccpa, sid(ids[0])),
                (QuotaPool::Ccpa, sid(ids[1])),
                (QuotaPool::Aicode, sid(ids[0])),
            ]);
            assert_eq!(requests[2].1["aicode"]["experience"], model);
            assert_eq!(requests[0].1["model"], model);
        }
        for id in [ids[0], ids[1]] {
            assert!(provider.pool_cooling(id, QuotaPool::Ccpa, model));
            assert!(!provider.pool_cooling(id, QuotaPool::Aicode, model));
            assert!(!cooling(&provider, id, model), "CCPA 用完后该号仍能走 AICode");
        }

        // CCPA 冷却期间直接走 AICode，不再先撞一次 429
        requests.lock().clear();
        let (_, _, account) = provider
            .stream_generate(&converted.envelope, model, Some(session), &req, &raw, &[])
            .await.unwrap();
        assert_eq!(account, ids[0]);
        assert_eq!(requests.lock().iter().map(|(pool, _)| *pool).collect::<Vec<_>>(), vec![QuotaPool::Aicode]);
        server.abort();
        let _ = server.await;
    }

    /// 一池 429、另一池没有这个模型（404）时整体仍按限流返回；两池都不可用后该号退出选号
    #[tokio::test]
    async fn rate_limit_on_one_pool_and_missing_model_on_other_still_reports_429() {
        use crate::anthropic::types::MessagesRequest;

        let (_db, mut provider, ids) = provider_with_accounts(&["pool-404@test.invalid"]);
        let (server, requests) = two_pool_upstream(&mut provider, |pool| match pool {
            QuotaPool::Ccpa => (StatusCode::TOO_MANY_REQUESTS, quota_exhausted_body()),
            QuotaPool::Aicode => (StatusCode::NOT_FOUND, serde_json::json!({ "error": {
                "code": 404, "message": "Requested entity was not found.", "status": "NOT_FOUND" } })),
        }).await;
        let raw = serde_json::json!({ "model": "gemini-4-carbon-high", "max_tokens": 64,
            "messages": [{ "role": "user", "content": "hello" }] });
        let req: MessagesRequest = serde_json::from_value(raw.clone()).unwrap();
        let converted = converter::convert(&req, &raw);
        let model = converted.model.as_str();

        let err = provider.stream_generate(&converted.envelope, model, None, &req, &raw, &[]).await.err().unwrap();
        server.abort();
        let _ = server.await;
        assert_eq!(err.status, StatusCode::TOO_MANY_REQUESTS);
        assert!(err.message.contains("QUOTA_EXHAUSTED"), "{}", err.message);
        assert_eq!(requests.lock().len(), 2);
        assert!(provider.pool_cooling(ids[0], QuotaPool::Ccpa, model));
        assert!(provider.pool_cooling(ids[0], QuotaPool::Aicode, model), "该池没有这个模型，按未找到冷却");
        assert!(cooling(&provider, ids[0], model));
        assert_eq!(provider.candidates(model, None).err().unwrap().status, StatusCode::TOO_MANY_REQUESTS);
    }

    /// 额度快照拉到了哪个池的模型目录，就按目录判断该池能不能走；目录没拉到或两边都没有该模型时照常去试
    #[test]
    fn pool_serves_follows_fetched_catalogs() {
        let (_db, p, ids) = provider_with_accounts(&["catalog@test.invalid"]);
        let models = |catalogs: Value| serde_json::json!({
            "poolCatalogs": catalogs,
            "models": [
                { "id": "claude-opus-5-5-high", "pools": { "aicode": { "remainingFraction": 0.2, "resetTime": null } } },
                { "id": "gemini-4-carbon-high", "pools": { "ccpa": { "remainingFraction": 0.9, "resetTime": null } } },
                { "id": "legacy-model", "remainingFraction": 1.0 },
            ],
        });
        let account = |quota: Option<Value>| {
            if let Some(quota) = &quota {
                p.store.update_quota(ids[0], quota).unwrap();
            }
            p.store.get(ids[0]).unwrap().unwrap()
        };

        let none = account(None);
        assert!(pool_serves(&none, QuotaPool::Ccpa, "claude-opus-5-5-high"));
        assert!(pool_serves(&none, QuotaPool::Aicode, "gemini-4-carbon-high"));

        let both = account(Some(models(serde_json::json!(["ccpa", "aicode"]))));
        assert!(!pool_serves(&both, QuotaPool::Ccpa, "claude-opus-5-5-high"));
        assert!(pool_serves(&both, QuotaPool::Aicode, "claude-opus-5-5-high"));
        assert!(pool_serves(&both, QuotaPool::Ccpa, "gemini-4-carbon-high"));
        assert!(!pool_serves(&both, QuotaPool::Aicode, "gemini-4-carbon-high"));
        assert!(pool_serves(&both, QuotaPool::Aicode, "legacy-model"));
        assert!(pool_serves(&both, QuotaPool::Aicode, "hidden-alias"));
        // CCPA 冷却后，AICode 目录里没有的模型整号退出选号；AICode 有的模型照常可选
        for model in ["gemini-4-carbon-high", "claude-opus-5-5-high"] {
            p.cool_down(ids[0], QuotaPool::Ccpa, model, 60.0);
        }
        assert!(p.ready_pools(&both, "gemini-4-carbon-high").is_empty());
        assert_eq!(p.ready_pools(&both, "claude-opus-5-5-high"), vec![QuotaPool::Aicode]);

        // 只拉到 CCPA 目录（AICode 拉取失败）：AICode 情况未知，照常去试
        let ccpa_only = account(Some(models(serde_json::json!(["ccpa"]))));
        assert!(pool_serves(&ccpa_only, QuotaPool::Aicode, "gemini-4-carbon-high"));
        assert!(!pool_serves(&ccpa_only, QuotaPool::Ccpa, "claude-opus-5-5-high"));
    }

    /// 某个号对同一请求必现空流时，空流重试换到下一个号拿到正文，而不是原号重试到 502
    #[tokio::test]
    async fn empty_stream_retry_switches_to_next_account() {
        use axum::{Json, Router, extract::State, http::header::CONTENT_TYPE, response::IntoResponse};
        use super::super::handlers::{AgState, post_messages};

        const EMPTY: &str = concat!(
            r#"data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"","thoughtSignature":"sig"}]}}],"#,
            r#""usageMetadata":{"promptTokenCount":12}}}"#, "\n\n");
        const ANSWER: &str = concat!(
            r#"data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"from next account"}]},"#,
            r#""finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":12,"candidatesTokenCount":3}}}"#, "\n\n");
        let (db, mut provider, _ids) = provider_with_accounts(&["empty-a@test.invalid", "empty-b@test.invalid"]);
        assert!(provider.empty_dump_dir().is_none(), "诊断目录不存在时不转储");
        let dump_dir = db.0.join(super::super::consts::EMPTY_DUMP_DIR);
        std::fs::create_dir(&dump_dir).unwrap();
        assert_eq!(provider.empty_dump_dir().as_deref(), Some(dump_dir.as_path()));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        provider.generate_endpoints.insert(QuotaPool::Ccpa, format!("http://{}/v1internal", listener.local_addr().unwrap()));
        provider.generate_client = Client::builder().no_proxy().build().unwrap();
        // 上游 sessionId 按「账号 + 会话」生成：第一个见到的（第一个号）永远回空流，其它号正常作答
        let sessions = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen = sessions.clone();
        let app = Router::new().fallback(move |Json(body): Json<Value>| {
            let seen = seen.clone();
            async move {
                let session = body["request"]["sessionId"].as_str().unwrap_or_default().to_string();
                let mut list = seen.lock();
                list.push(session.clone());
                let frame = if list[0] == session { EMPTY } else { ANSWER };
                ([(CONTENT_TYPE, "text/event-stream")], frame).into_response()
            }
        });
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
        let state = AgState { api_key: String::new(), provider: Arc::new(provider), websearch: None };
        let raw = serde_json::json!({ "model": "gemini-4-carbon-high", "max_tokens": 256, "stream": false,
            "messages": [{ "role": "user", "content": "hello" }] });
        let response = post_messages(State(state), Json(raw)).await;
        server.abort();
        let _ = server.await;

        assert_eq!(response.status(), StatusCode::OK);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
        assert!(String::from_utf8_lossy(&body).contains("from next account"));
        let sessions = sessions.lock();
        assert_eq!(sessions.len(), 2, "空流后应只换号重试一次");
        assert_ne!(sessions[0], sessions[1]);

        // 发生过空流：结束时转储客户端原始请求与每次尝试的原始帧，仅当前用户可读
        let dumps: Vec<_> = std::fs::read_dir(&dump_dir).unwrap().map(|e| e.unwrap().path()).collect();
        assert_eq!(dumps.len(), 1, "{dumps:?}");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&dumps[0]).unwrap().permissions().mode() & 0o777, 0o600);
        }
        let dump: Value = serde_json::from_slice(&std::fs::read(&dumps[0]).unwrap()).unwrap();
        assert_eq!(dump["request"]["messages"][0]["content"], "hello");
        assert_eq!(dump["hasContent"], true);
        let attempts = dump["attempts"].as_array().unwrap();
        assert_eq!(attempts.len(), 2);
        assert_eq!(attempts[0][0]["response"]["candidates"][0]["content"]["parts"][0]["thoughtSignature"], "sig");
        assert_eq!(attempts[1][0]["response"]["candidates"][0]["content"]["parts"][0]["text"], "from next account");
    }

    #[test]
    fn saved_model_groups_limit_candidates_until_next_save() {
        // pro 没有 argon、ultra 有
        let (_db, p, ids) = provider_with_accounts(&["pro@x", "ultra@x"]);
        let argon = "gemini-4-argon-high";
        p.store.update_quota(ids[0], &serde_json::json!({ "models": [{ "id": "gemini-3-flash" }] })).unwrap();
        p.store.update_quota(ids[1], &serde_json::json!({ "models": [
            { "id": "gemini-3-flash" }, { "id": argon }
        ] })).unwrap();
        let ids_for = |model: &str| -> Vec<i64> {
            let mut v: Vec<i64> = p.candidates(model, None).unwrap().iter().map(|a| a.id).collect();
            v.sort();
            v
        };
        // 只发给列表里有该模型的号，不用保存
        assert_eq!(ids_for(argon), vec![ids[1]]);
        assert_eq!(ids_for("gemini-3-flash"), vec![ids[0], ids[1]]);
        let catalog = p.model_catalog().unwrap();
        assert_eq!(catalog.iter().find(|m| m.id == argon).unwrap().account_ids, vec![ids[1]]);
        // 没有任何号列出的模型（别名、隐藏模型）不受限制
        assert_eq!(ids_for("gemini-pro-agent"), vec![ids[0], ids[1]]);

        // 列表一变立即生效
        p.store.update_quota(ids[0], &serde_json::json!({ "models": [{ "id": argon }] })).unwrap();
        assert_eq!(ids_for(argon), vec![ids[0], ids[1]]);
        assert_eq!(ids_for("gemini-3-flash"), vec![ids[1]]);

        // 新加的号还没拉过列表：视为可能支持，一起参与
        let (_db2, p2, ids2) = provider_with_accounts(&["old@x", "new@x"]);
        p2.store.update_quota(ids2[0], &serde_json::json!({ "models": [{ "id": argon }] })).unwrap();
        let mut v: Vec<i64> = p2.candidates(argon, None).unwrap().iter().map(|a| a.id).collect();
        v.sort();
        assert_eq!(v, vec![ids2[0], ids2[1]]);

        // 支持该模型的号都停用：退回全部启用号，由上游决定
        p.store.set_disabled(ids[1], true).unwrap();
        p.store.update_quota(ids[0], &serde_json::json!({ "models": [{ "id": "gemini-3-flash" }] })).unwrap();
        assert_eq!(ids_for(argon), vec![ids[0]]);
        // 保存时校验目录
        assert!(p.save_model_selection(&["not-in-catalog".to_string()]).is_err());
    }

    #[test]
    fn disabled_modules_skip_account_for_that_module_only() {
        let (_db, p, ids) = provider_with_accounts(&["a@x", "b@x"]);
        let ids_for = |model: &str| -> Vec<i64> {
            let mut v: Vec<i64> = p.candidates(model, None).unwrap().iter().map(|a| a.id).collect();
            v.sort();
            v
        };
        p.set_module_disabled(ids[0], models::AgModule::Claude, true).unwrap();
        assert_eq!(ids_for("claude-opus-5-5-high"), vec![ids[1]]);
        assert_eq!(ids_for("gemini-3.8-flash"), vec![ids[0], ids[1]]);
        assert_eq!(ids_for("gemini-4-argon-high"), vec![ids[0], ids[1]]);
        p.set_module_disabled(ids[1], models::AgModule::Claude, true).unwrap();
        assert_eq!(p.candidates("claude-opus-5-5-high", None).unwrap_err().status, StatusCode::SERVICE_UNAVAILABLE);
        p.set_module_disabled(ids[1], models::AgModule::Flash, true).unwrap();
        assert_eq!(ids_for("gemini-3.8-flash"), vec![ids[0]]);
    }

    #[test]
    fn model_catalog_shares_fallback_and_preserves_empty_selection() {
        let (_db, p, _) = provider_with_accounts(&[]);
        let catalog = p.model_catalog().unwrap();
        assert_eq!(catalog.len(), models::PUBLIC_MODELS.len());
        assert!(catalog.iter().all(|m| m.enabled));
        assert_eq!(p.available_models().unwrap().len(), catalog.len());
        let opus = catalog.iter().find(|m| m.id == models::CLAUDE_OPUS).unwrap();
        assert_eq!(opus.context_window, models::CLAUDE_CONTEXT_WINDOW);
        p.store.set_enabled_model_ids(&[]).unwrap();
        assert!(p.available_models().unwrap().is_empty());
        assert!(p.model_catalog().unwrap().iter().all(|m| !m.enabled));
    }

    #[test]
    fn published_models_group_only_selected_efforts_and_resolve_the_same_variants() {
        let (_db, p, ids) = provider_with_accounts(&["a@x"]);
        p.store.update_quota(ids[0], &serde_json::json!({ "models": [
            {"id": "gemini-4-hydrogen-low", "displayName": "Gemini 4 Hydrogen (Low)", "maxTokens": 1_000_000},
            {"id": "gemini-4-hydrogen-medium", "displayName": "Gemini 4 Hydrogen (Medium)", "maxTokens": 1_000_000},
            {"id": "gemini-4-hydrogen-high", "displayName": "Gemini 4 Hydrogen (High)", "maxTokens": 1_000_000},
            {"id": "gemini-4-hydrogen-xhigh", "displayName": "Gemini 4 Hydrogen (XHigh)", "maxTokens": 1_000_000}
        ]})).unwrap();
        p.save_model_selection(&["gemini-4-hydrogen-low".into(), "gemini-4-hydrogen-high".into()]).unwrap();
        let public = p.published_models().unwrap();
        assert_eq!(public.len(), 1);
        let hydrogen = public.iter().find(|entry| entry.id == "gemini-4-hydrogen").unwrap();
        assert_eq!(hydrogen.display_name, "Gemini 4 Hydrogen");
        assert_eq!(hydrogen.reasoning_efforts, vec![models::ReasoningEffort::Low, models::ReasoningEffort::High]);
        assert_eq!(p.resolve_published_model("gemini-4-hydrogen", Some("low")).unwrap(), "gemini-4-hydrogen-low");
        assert_eq!(p.resolve_published_model("gemini-4-hydrogen", Some("high")).unwrap(), "gemini-4-hydrogen-high");
        assert_eq!(p.resolve_published_model("gemini-4-hydrogen", None).unwrap(), "gemini-4-hydrogen-high");
        // 客户端遗留的未勾选 effort 使用已公布的默认档位，不越过目录选择。
        assert_eq!(p.resolve_published_model("gemini-4-hydrogen", Some("medium")).unwrap(), "gemini-4-hydrogen-high");
        p.save_model_selection(&["gemini-4-hydrogen-xhigh".into()]).unwrap();
        assert_eq!(p.resolve_published_model("gemini-4-hydrogen", Some("max")).unwrap(), "gemini-4-hydrogen-xhigh");
    }

    #[test]
    fn exact_model_switches_do_not_disable_other_tiers_or_accounts() {
        let (_db, p, ids) = provider_with_accounts(&["a@x", "b@x"]);
        let high = models::CLAUDE_SONNET_5_5_HIGH;
        let low = models::CLAUDE_SONNET_5_5_LOW;
        for id in &ids {
            p.store.update_quota(*id, &serde_json::json!({"models": [
                {"id": high}, {"id": low}, {"id": "gemini-3.8-flash-high"}
            ]})).unwrap();
        }
        let candidates = |model: &str| p.candidates(model, None).unwrap().iter().map(|account| account.id).collect::<Vec<_>>();
        p.set_model_disabled(ids[0], high, true).unwrap();
        assert_eq!(candidates(high), vec![ids[1]]);
        assert_eq!(candidates(low), ids);
        assert_eq!(candidates("gemini-3.8-flash-high"), ids);
        p.set_model_disabled(ids[1], high, true).unwrap();
        assert_eq!(p.candidates(high, None).unwrap_err().status, StatusCode::SERVICE_UNAVAILABLE);
        p.set_module_disabled(ids[0], models::AgModule::Claude, true).unwrap();
        p.set_model_disabled(ids[0], high, false).unwrap();
        assert_eq!(candidates(high), vec![ids[0]]);
        assert_eq!(candidates(low), vec![ids[1]]);
        assert!(p.store.get(ids[0]).unwrap().unwrap().disabled_modules.is_empty());
        assert_eq!(p.store.get(ids[0]).unwrap().unwrap().disabled_models, vec![low]);
    }

    #[test]
    fn catalog_alias_switch_reports_the_actual_disabled_model() {
        let (_db, p, ids) = provider_with_accounts(&["a@x"]);
        let alias = "gemini-3-flash-preview";
        let upstream = models::map_model(alias);
        p.store.update_quota(ids[0], &serde_json::json!({"models": [{"id": alias}]})).unwrap();
        let catalog = p.model_catalog().unwrap();
        let entry = catalog.iter().find(|model| model.id == alias).unwrap();
        assert_eq!(entry.upstream_model_id, upstream);
        assert_eq!(serde_json::to_value(entry).unwrap()["upstreamModelId"], upstream);
        p.set_model_disabled(ids[0], alias, true).unwrap();
        assert_eq!(p.store.get(ids[0]).unwrap().unwrap().disabled_models, vec![upstream.clone()]);
        assert_eq!(p.candidates(&upstream, None).unwrap_err().status, StatusCode::SERVICE_UNAVAILABLE);
        p.set_model_disabled(ids[0], alias, false).unwrap();
        assert_eq!(p.candidates(&upstream, None).unwrap()[0].id, ids[0]);
    }

    #[test]
    fn synthetic_claude_max_falls_back_to_high_until_natively_listed() {
        let (_db, p, ids) = provider_with_accounts(&["a@x", "b@x"]);
        p.store.update_quota(ids[0], &serde_json::json!({
            "models": [{"id": models::CLAUDE_OPUS_5_5_HIGH, "maxTokens": 1_000_000}]
        })).unwrap();
        let catalog = p.model_catalog().unwrap();
        let max_entry = catalog.iter().find(|m| m.id == models::CLAUDE_OPUS_5_5_MAX).unwrap();
        assert_eq!(max_entry.upstream_model_id, models::CLAUDE_OPUS_5_5_HIGH);
        assert_eq!(max_entry.account_ids, vec![ids[0]]);
        assert_eq!(p.resolve_upstream_model(models::CLAUDE_OPUS_5_5_MAX).unwrap(), models::CLAUDE_OPUS_5_5_HIGH);

        // 批量切换同款模型档位时原子写入实际路由 ID
        p.set_models_disabled(ids[0], &[models::CLAUDE_OPUS_5_5_HIGH.into(), models::CLAUDE_OPUS_5_5_MAX.into()], true).unwrap();
        assert_eq!(p.store.get(ids[0]).unwrap().unwrap().disabled_models, vec![models::CLAUDE_OPUS_5_5_HIGH]);

        // 一旦某个启用账号原生下发了 -max，立即直连 -max 不再降档
        p.store.update_quota(ids[1], &serde_json::json!({
            "models": [{"id": models::CLAUDE_OPUS_5_5_MAX, "maxTokens": 1_000_000}]
        })).unwrap();
        assert_eq!(p.resolve_upstream_model(models::CLAUDE_OPUS_5_5_MAX).unwrap(), models::CLAUDE_OPUS_5_5_MAX);
        let catalog = p.model_catalog().unwrap();
        assert_eq!(catalog.iter().find(|m| m.id == models::CLAUDE_OPUS_5_5_MAX).unwrap().upstream_model_id, models::CLAUDE_OPUS_5_5_MAX);
    }

    #[test]
    fn model_catalog_uses_quota_metadata_and_new_models_stay_disabled() {
        let (_db, p, ids) = provider_with_accounts(&["a@x", "b@x", "disabled@x"]);
        p.store.update_quota(ids[0], &serde_json::json!({ "models": [
            { "id": models::CLAUDE_OPUS, "maxTokens": 250_000, "displayName": "Upstream Opus" },
            { "id": "custom-model", "maxTokens": 0 },
            { "id": "no-capacity", "maxTokens": -1 },
            { "id": "tab_internal", "maxTokens": 999_999 }
        ] })).unwrap();
        p.store.update_quota(ids[1], &serde_json::json!({ "models": [
            { "id": models::CLAUDE_OPUS, "maxTokens": 300_000 },
            { "id": "custom-model", "maxTokens": 777_777 },
            { "id": "huge-model", "maxTokens": i64::MAX }
        ] })).unwrap();
        p.store.update_quota(ids[2], &serde_json::json!({ "models": [
            { "id": "disabled-only", "maxTokens": 100 }
        ] })).unwrap();
        p.store.set_disabled(ids[2], true).unwrap();
        let catalog = p.model_catalog().unwrap();
        assert_eq!(catalog.len(), 4);
        assert_eq!(catalog.iter().find(|m| m.id == "custom-model").unwrap().context_window, 777_777);
        assert_eq!(catalog.iter().find(|m| m.id == "no-capacity").unwrap().context_window, 0);
        assert_eq!(catalog.iter().find(|m| m.id == "huge-model").unwrap().context_window, i32::MAX);
        let opus = catalog.iter().find(|m| m.id == models::CLAUDE_OPUS).unwrap();
        assert_eq!(opus.context_window, 250_000);
        assert_eq!(opus.display_name, "Upstream Opus");
        p.store.set_enabled_model_ids(&[models::CLAUDE_OPUS.to_string()]).unwrap();
        p.store.update_quota(ids[1], &serde_json::json!({ "models": [
            { "id": "new-model", "maxTokens": 123_456 }
        ] })).unwrap();
        let catalog = p.model_catalog().unwrap();
        assert!(!catalog.iter().find(|m| m.id == "new-model").unwrap().enabled);
        assert_eq!(p.available_models().unwrap().iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), vec![models::CLAUDE_OPUS]);
    }

    #[test]
    fn drag_order_controls_candidates_and_falls_back_without_session_override() {
        let (_db, p, ids) = provider_with_accounts(&["a@x", "b@x", "c@x"]);
        p.store.set_account_order(&[ids[2], ids[0], ids[1]]).unwrap();
        p.bind_session("existing", ids[1]);
        for _ in 0..3 {
            assert_eq!(first_candidate(&p, Some("existing")), ids[2]);
            assert_eq!(first_candidate(&p, None), ids[2]);
        }
        cool_all_pools(&p, ids[2], "m");
        assert_eq!(first_candidate(&p, None), ids[0]);
        p.set_disabled(ids[0], true).unwrap();
        assert_eq!(first_candidate(&p, None), ids[1]);
        p.reset_failures(ids[2]).unwrap();
        p.store.set_account_order(&[ids[1], ids[2], ids[0]]).unwrap();
        assert_eq!(first_candidate(&p, Some("existing")), ids[1]);
        p.set_module_disabled(ids[1], models::AgModule::Claude, true).unwrap();
        assert_eq!(p.candidates(models::CLAUDE_OPUS, None).unwrap()[0].id, ids[2]);
    }

    #[test]
    fn default_order_is_stable_and_cooling_accounts_are_skipped() {
        let (_db, p, ids) = provider_with_accounts(&["a@x", "b@x", "c@x"]);
        p.bind_session("s1", ids[2]);
        assert_eq!(first_candidate(&p, Some("s1")), ids[0]);
        assert_eq!(first_candidate(&p, None), ids[0]);
        cool_all_pools(&p, ids[0], "m");
        assert_eq!(first_candidate(&p, Some("s1")), ids[1]);
    }

    #[test]
    fn rate_limit_cooldown_escalates_by_reason() {
        let (_db, p, ids) = provider_with_accounts(&["a@x"]);
        let id = ids[0];
        let quota: Vec<f64> = (0..5)
            .map(|_| p.rate_limit_cooldown(id, QuotaPool::Ccpa, "m", RateLimitKind::QuotaExhausted, None))
            .collect();
        assert_eq!(quota, vec![60.0, 300.0, 1800.0, 7200.0, 7200.0]);
        // 另一个额度池单独计，不跟着升档
        assert_eq!(p.rate_limit_cooldown(id, QuotaPool::Aicode, "m", RateLimitKind::QuotaExhausted, None), 60.0);
        // 原因变了重新从第一档算
        assert_eq!(p.rate_limit_cooldown(id, QuotaPool::Ccpa, "m", RateLimitKind::Capacity, None), 5.0);
        // 上游给了等待时间就以它为准
        assert_eq!(p.rate_limit_cooldown(id, QuotaPool::Ccpa, "m", RateLimitKind::Capacity, Some(42.0)), 42.0);
        p.clear_failures(id, QuotaPool::Ccpa, "m");
        assert_eq!(p.rate_limit_cooldown(id, QuotaPool::Ccpa, "m", RateLimitKind::RateLimited, None), 5.0);
    }

    #[test]
    fn forbidden_cools_account_or_disables_when_banned() {
        let (_db, p, ids) = provider_with_accounts(&["a@x", "b@x"]);
        let accounts = p.store.list().unwrap();
        let url = "https://accounts.google.com/signin/continue?sarp=1&continue=x";
        let validation = UpstreamError {
            status: 403,
            body: format!(r#"{{"error":{{"details":[{{"reason":"VALIDATION_REQUIRED","metadata":{{"validationUrl":"{url}"}}}}]}}}}"#),
        };
        p.handle_forbidden(&accounts[0], &validation);
        // 人工验证不会自愈：不停用、不用冷却，而是退出选号，错误里带上验证地址
        let a = p.store.get(ids[0]).unwrap().unwrap();
        assert!(!a.disabled);
        assert!(a.last_error.as_deref().unwrap().contains(url));
        assert!(!cooling(&p, ids[0], "m"));
        assert!(p.candidates("m", None).unwrap().iter().all(|c| c.id != ids[0]));

        let banned = UpstreamError {
            status: 403,
            body: "account has been disabled for violation of terms of service".into(),
        };
        p.handle_forbidden(&accounts[1], &banned);
        assert!(p.store.get(ids[1]).unwrap().unwrap().disabled);
        assert!(p.candidates("m", None).is_err());

        // 用户验证完点「刷新」会清掉错误，账号回到候选
        p.store.set_error(ids[0], None).unwrap();
        assert_eq!(p.candidates("m", None).unwrap()[0].id, ids[0]);
        // 其它 403 仍按账号级冷却
        p.handle_forbidden(&accounts[0], &UpstreamError { status: 403, body: "permission denied".into() });
        assert!(cooling(&p, ids[0], "m"));
        assert!(cooling(&p, ids[0], "other-model"));
        assert!(p.store.get(ids[0]).unwrap().unwrap().last_error.unwrap().contains("暂停 1 分钟"));
    }

    #[test]
    fn forbidden_cooldown_escalates_and_resets_on_success() {
        let (_db, p, ids) = provider_with_accounts(&["a@x"]);
        let id = ids[0];
        assert_eq!(p.forbidden_cooldown(id), 60.0);
        assert_eq!(p.forbidden_cooldown(id), 300.0);
        assert_eq!(p.forbidden_cooldown(id), 1800.0);
        assert_eq!(p.forbidden_cooldown(id), 1800.0);
        p.clear_failures(id, QuotaPool::Ccpa, "m");
        assert_eq!(p.forbidden_cooldown(id), 60.0);
    }

    #[test]
    fn tier_mismatch_rewrites_tier_without_cooldown() {
        let (_db, p, ids) = provider_with_accounts(&["a@x"]);
        p.store.update_project(ids[0], Some("p"), Some("g1-ultra-tier")).unwrap();
        let accounts = p.store.list().unwrap();
        let body = r#"{"error":{"code":403,"status":"PERMISSION_DENIED","details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"USER_TIER_NOT_ENTITLED","domain":"aicode.googleapis.com","metadata":{"claimed_tier":"g1-ultra-tier","resolved_tier":"g1-ultra-lite-tier"}}]}}"#;
        p.handle_forbidden(&accounts[0], &UpstreamError { status: 403, body: body.into() });
        let a = p.store.get(ids[0]).unwrap().unwrap();
        assert_eq!(a.tier.as_deref(), Some("g1-ultra-lite-tier"));
        assert!(!cooling(&p, ids[0], "m"));
        assert_eq!(p.candidates("m", None).unwrap()[0].id, ids[0]);
    }

    #[test]
    fn last_used_is_throttled() {
        let (_db, p, ids) = provider_with_accounts(&["a@x"]);
        p.record_used(ids[0]);
        let first = p.store.get(ids[0]).unwrap().unwrap().last_used_ms;
        assert!(first.is_some());
        std::thread::sleep(Duration::from_millis(5));
        p.record_used(ids[0]);
        assert_eq!(p.store.get(ids[0]).unwrap().unwrap().last_used_ms, first);
    }
}
