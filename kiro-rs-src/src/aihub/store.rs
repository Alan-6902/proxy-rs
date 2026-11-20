//! AIHub Key 库：独立 SQLite 文件（aihub.sqlite3），与 Kiro / Antigravity / Qoder 互不相干
//!
//! Key 明文只在 [`KeyVault`]（生产为 macOS 钥匙串）里，库里只存 Key 的 SHA-256 与末 4 位；
//! 每次请求的 token 与估算费用直接累加进库，跨重启保留。
//!
//! 累计消耗以 AIHub 控制台的官方金额为准：同步时记下官方金额与当时的本地估算，
//! 实时值 = 官方金额 + 同步之后的本地估算增量；从没同步过就只用本地估算。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{Context, bail};
use parking_lot::Mutex;
use rusqlite::{Connection, OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};
use sha2::Digest;

use super::catalog::{CatalogModel, ModelMetadata, ModelTest, Usage};
use super::vault::{KeyMap, KeyVault};
use crate::common::sqlite;
use crate::kiro::account_store::now_ms;

const SCHEMA_VERSION: i64 = MIGRATIONS.len() as i64;
const ENABLED_MODEL_IDS_KEY: &str = "enabled_model_ids";
const MODEL_OVERRIDES_KEY: &str = "model_overrides";
const CUSTOM_MODEL_PREFIX: &str = "model.custom:";
const MODEL_METADATA_PREFIX: &str = "model.metadata:";
const CATALOG_CACHE_KEY: &str = "catalog_cache";
const OFFICIAL_STATUS_KEY: &str = "official_status";
/// 控制台 Cookie 和 Key 放在同一个钥匙串条目里；Key 的索引是 64 位十六进制哈希，不会撞名
const OFFICIAL_COOKIE_VAULT_KEY: &str = "__aihub_console_cookie__";
/// 父进程（proxy-rs）据这几行日志判断是否在等钥匙串授权，改名两边一起改
pub const KEYCHAIN_START_MARKER: &str = "[AihubStartup] keychain-access-start";
pub const KEYCHAIN_READY_MARKER: &str = "[AihubStartup] keychain-access-ready";
pub const KEYCHAIN_FAILED_MARKER: &str = "[AihubStartup] keychain-access-failed";
const KEY_TAIL_CHARS: usize = 4;
#[cfg(unix)]
const OWNER_ONLY_MODE: u32 = 0o600;

const MIGRATION_0001: &str = "
CREATE TABLE keys (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    key_hash            TEXT NOT NULL UNIQUE,
    key_tail            TEXT NOT NULL,
    name                TEXT,
    sort_order          INTEGER NOT NULL,
    disabled            INTEGER NOT NULL DEFAULT 0,
    last_error          TEXT,
    last_used_ms        INTEGER,
    success_count       INTEGER NOT NULL DEFAULT 0,
    failure_count       INTEGER NOT NULL DEFAULT 0,
    input_tokens        INTEGER NOT NULL DEFAULT 0,
    output_tokens       INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens   INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens  INTEGER NOT NULL DEFAULT 0,
    consumed_usd        REAL NOT NULL DEFAULT 0,
    unpriced_count      INTEGER NOT NULL DEFAULT 0,
    spend_limit         REAL,
    limit_base          REAL NOT NULL DEFAULT 0,
    created_ms          INTEGER NOT NULL,
    updated_ms          INTEGER NOT NULL
);
CREATE TABLE settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
";

/// v2：官方用量。`official_credits` 为上次同步的官方累计金额，`local_at_sync` 为当时的本地估算
const MIGRATION_0002: &str = "
ALTER TABLE keys ADD COLUMN official_credits REAL;
ALTER TABLE keys ADD COLUMN official_synced_ms INTEGER;
ALTER TABLE keys ADD COLUMN local_at_sync REAL NOT NULL DEFAULT 0;
";

/// v3：没有单价的请求逐条留底（带模型名），同步官方用量时按 AIHub 逐次扣费补齐本地估算。
/// 记下开始留底的时间：在此之前的未计价请求没有模型名，只能整体对账
const MIGRATION_0003: &str = "
CREATE TABLE unpriced_requests (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    key_id             INTEGER NOT NULL,
    model              TEXT NOT NULL,
    input_tokens       INTEGER NOT NULL,
    output_tokens      INTEGER NOT NULL,
    cache_read_tokens  INTEGER NOT NULL,
    cache_write_tokens INTEGER NOT NULL,
    at_ms              INTEGER NOT NULL
);
CREATE INDEX unpriced_requests_key ON unpriced_requests(key_id);
INSERT INTO settings (key, value) VALUES ('unpriced_ledger_since_ms', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
";

const MIGRATIONS: [&str; 3] = [MIGRATION_0001, MIGRATION_0002, MIGRATION_0003];
const UNPRICED_LEDGER_SINCE_KEY: &str = "unpriced_ledger_since_ms";

/// 实时累计消耗的 SQL 表达式，与 [`AihubKey::consumed`] 一致
const CONSUMED_SQL: &str = "CASE WHEN official_credits IS NULL THEN consumed_usd \
     ELSE official_credits + MAX(consumed_usd - local_at_sync, 0) END";

const SELECT_COLUMNS: &str = "id, key_hash, key_tail, name, sort_order, disabled, last_error, last_used_ms, \
     success_count, failure_count, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, \
     consumed_usd, unpriced_count, spend_limit, limit_base, created_ms, official_credits, official_synced_ms, local_at_sync";

/// 库里的一个 Key（`secret` 来自保险箱）
#[derive(Debug, Clone)]
pub struct AihubKey {
    pub id: i64,
    pub key_hash: String,
    pub key_tail: String,
    pub name: Option<String>,
    pub sort_order: i64,
    pub disabled: bool,
    pub last_error: Option<String>,
    pub last_used_ms: Option<i64>,
    pub success_count: i64,
    pub failure_count: i64,
    pub usage: Usage,
    /// 本地估算的累计费用（USD），只增不改
    pub consumed_usd: f64,
    /// 目录里查不到单价、没计费的请求数
    pub unpriced_count: i64,
    /// 消耗上限（USD）；None 表示不限
    pub spend_limit: Option<f64>,
    /// 上次清零时的实时累计消耗
    pub limit_base: f64,
    pub created_ms: i64,
    /// 上次同步到的官方累计金额；None 表示控制台里没对上或从没同步过
    pub official_credits: Option<f64>,
    pub official_synced_ms: Option<i64>,
    /// 同步那一刻的本地估算
    pub local_at_sync: f64,
    pub secret: String,
}

impl AihubKey {
    /// 实时累计消耗：官方金额 + 同步后的本地增量；没有官方数据时就是本地估算
    pub fn consumed(&self) -> f64 {
        match self.official_credits {
            Some(official) => official + (self.consumed_usd - self.local_at_sync).max(0.0),
            None => self.consumed_usd,
        }
    }

    pub fn limit_used(&self) -> f64 {
        (self.consumed() - self.limit_base).max(0.0)
    }

    pub fn limit_reached(&self) -> bool {
        self.spend_limit.is_some_and(|limit| self.limit_used() >= limit)
    }

    /// 没被手动禁用、没到限额、保险箱里有明文
    pub fn schedulable(&self) -> bool {
        !self.disabled && !self.limit_reached() && !self.secret.is_empty()
    }
}

/// 对外展示的摘要：不含 Key 明文
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AihubKeyView {
    pub id: i64,
    pub name: Option<String>,
    pub key_tail: String,
    pub disabled: bool,
    pub last_error: Option<String>,
    pub last_used_ms: Option<i64>,
    pub success_count: i64,
    pub failure_count: i64,
    pub usage: Usage,
    /// 实时累计消耗（官方为主，估算兜底）
    pub consumed_usd: f64,
    /// 纯本地估算的累计
    pub estimated_usd: f64,
    /// 上次同步的官方金额与时间；None 表示这个 Key 还没有官方数据
    pub official_credits: Option<f64>,
    pub official_synced_ms: Option<i64>,
    pub unpriced_count: i64,
    pub spend_limit: Option<f64>,
    pub limit_used: f64,
    pub limit_reached: bool,
    pub created_ms: i64,
    /// 临时冷却到期时间（限流、预算超额等），由 provider 填
    pub cooldown_until_ms: Option<i64>,
    pub cooldown_reason: Option<String>,
}

impl From<&AihubKey> for AihubKeyView {
    fn from(k: &AihubKey) -> Self {
        Self {
            id: k.id,
            name: k.name.clone(),
            key_tail: k.key_tail.clone(),
            disabled: k.disabled,
            last_error: if k.secret.is_empty() { Some("钥匙串里找不到这个 Key，请删除后重新添加".into()) } else { k.last_error.clone() },
            last_used_ms: k.last_used_ms,
            success_count: k.success_count,
            failure_count: k.failure_count,
            usage: k.usage,
            consumed_usd: k.consumed(),
            estimated_usd: k.consumed_usd,
            official_credits: k.official_credits,
            official_synced_ms: k.official_synced_ms,
            unpriced_count: k.unpriced_count,
            spend_limit: k.spend_limit,
            limit_used: k.limit_used(),
            limit_reached: k.limit_reached(),
            created_ms: k.created_ms,
            cooldown_until_ms: None,
            cooldown_reason: None,
        }
    }
}

/// 单个模型的本地配置
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelOverride {
    /// 对外模型名；客户端用这个名字请求时换成 AIHub 的调用名
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alias: Option<String>,
    /// `/v1/models` 里报告的上下文窗口（目录不提供，按需手填）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<i64>,
    /// 自定义模型没有官网单价时使用，单位 USD / 百万 token。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_price: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_price: Option<f64>,
}

impl ModelOverride {
    pub fn is_empty(&self) -> bool {
        self == &Self::default()
    }
}

/// 调用名 → 配置
pub type ModelOverrides = BTreeMap<String, ModelOverride>;

/// 落盘的目录缓存：启动时官网不可达也能计费
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogCache {
    pub fetched_ms: i64,
    pub models: Vec<CatalogModel>,
}

pub fn key_hash(secret: &str) -> String {
    hex::encode(sha2::Sha256::digest(secret.as_bytes()))
}

fn key_tail(secret: &str) -> String {
    let chars: Vec<char> = secret.chars().collect();
    chars[chars.len().saturating_sub(KEY_TAIL_CHARS)..].iter().collect()
}

#[cfg(unix)]
fn restrict_to_owner(path: &Path) -> anyhow::Result<()> {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    std::fs::OpenOptions::new().write(true).create(true).truncate(false).mode(OWNER_ONLY_MODE).open(path)
        .with_context(|| format!("创建 {}", path.display()))?;
    for file in [path.to_path_buf(), PathBuf::from(format!("{}-wal", path.display())),
                 PathBuf::from(format!("{}-shm", path.display()))] {
        if file.exists() {
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(OWNER_ONLY_MODE))
                .with_context(|| format!("收紧 {} 的权限", file.display()))?;
        }
    }
    Ok(())
}

#[cfg(not(unix))]
fn restrict_to_owner(_path: &Path) -> anyhow::Result<()> {
    Ok(())
}

fn row_to_key(row: &Row<'_>) -> rusqlite::Result<AihubKey> {
    Ok(AihubKey {
        id: row.get(0)?,
        key_hash: row.get(1)?,
        key_tail: row.get(2)?,
        name: row.get(3)?,
        sort_order: row.get(4)?,
        disabled: row.get::<_, i64>(5)? != 0,
        last_error: row.get(6)?,
        last_used_ms: row.get(7)?,
        success_count: row.get(8)?,
        failure_count: row.get(9)?,
        usage: Usage { input: row.get(10)?, output: row.get(11)?, cache_read: row.get(12)?, cache_write: row.get(13)? },
        consumed_usd: row.get(14)?,
        unpriced_count: row.get(15)?,
        spend_limit: row.get(16)?,
        limit_base: row.get(17)?,
        created_ms: row.get(18)?,
        official_credits: row.get(19)?,
        official_synced_ms: row.get(20)?,
        local_at_sync: row.get(21)?,
        secret: String::new(),
    })
}

/// 一次请求结束后的记账
#[derive(Debug, Clone, Default)]
pub struct RequestRecord {
    pub success: bool,
    pub usage: Usage,
    /// None：目录里查不到单价
    pub cost: Option<f64>,
    /// 上游模型名；没有单价时据此留底，等官方逐次扣费补齐
    pub model: Option<String>,
}

/// 一条等待按官方扣费补齐的未计价请求
#[derive(Debug, Clone, PartialEq)]
pub struct PendingRequest {
    pub id: i64,
    pub model: String,
    pub usage: Usage,
    pub at_ms: i64,
}

pub struct AihubStore {
    conn: Mutex<Connection>,
    path: PathBuf,
    vault: Arc<dyn KeyVault>,
    /// 保险箱内容的内存副本；只在持有连接锁时修改
    secrets: Mutex<KeyMap>,
    cache: Mutex<Option<Arc<[Arc<AihubKey>]>>>,
}

impl AihubStore {
    pub fn open_or_create(path: &Path, vault: Arc<dyn KeyVault>) -> anyhow::Result<Self> {
        let existed = path.exists();
        restrict_to_owner(path)?;
        let mut conn = Connection::open(path).with_context(|| format!("打开 {}", path.display()))?;
        sqlite::configure(&conn)?;
        let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if version == 0 {
            let empty: i64 = conn.query_row("SELECT count(*) FROM sqlite_master", [], |r| r.get(0))?;
            if existed && empty != 0 {
                bail!("{} 不是可识别的 AIHub Key 库（user_version=0 且非空）", path.display());
            }
        } else if version > SCHEMA_VERSION {
            bail!("{} 不是可识别的 AIHub Key 库（user_version={version}）", path.display());
        }
        if version < SCHEMA_VERSION {
            let tx = conn.transaction()?;
            for migration in &MIGRATIONS[version as usize..] {
                tx.execute_batch(migration)?;
            }
            tx.execute_batch(&format!("PRAGMA user_version = {SCHEMA_VERSION};"))?;
            tx.commit()?;
        }
        tracing::info!("{KEYCHAIN_START_MARKER}");
        let secrets = match vault.load() {
            Ok(secrets) => {
                tracing::info!("{KEYCHAIN_READY_MARKER}");
                secrets
            }
            Err(error) => {
                tracing::error!("{KEYCHAIN_FAILED_MARKER}");
                return Err(error);
            }
        };
        Ok(Self {
            conn: Mutex::new(conn),
            path: path.to_path_buf(),
            vault,
            secrets: Mutex::new(secrets),
            cache: Mutex::new(None),
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    fn write<T>(&self, f: impl FnOnce(&mut Connection) -> anyhow::Result<T>) -> anyhow::Result<T> {
        let mut conn = self.conn.lock();
        let result = f(&mut conn);
        *self.cache.lock() = None;
        result
    }

    /// 按调度顺序排好的内存快照
    pub fn snapshot(&self) -> anyhow::Result<Arc<[Arc<AihubKey>]>> {
        if let Some(keys) = self.cache.lock().as_ref() {
            return Ok(keys.clone());
        }
        let conn = self.conn.lock();
        let mut stmt = conn.prepare_cached(&format!("SELECT {SELECT_COLUMNS} FROM keys ORDER BY sort_order, id"))?;
        let secrets = self.secrets.lock();
        let keys: Arc<[Arc<AihubKey>]> = stmt.query_map([], row_to_key)?
            .map(|r| r.map(|mut k| {
                k.secret = secrets.get(&k.key_hash).cloned().unwrap_or_default();
                Arc::new(k)
            }))
            .collect::<rusqlite::Result<_>>()?;
        *self.cache.lock() = Some(keys.clone());
        Ok(keys)
    }

    pub fn get(&self, id: i64) -> anyhow::Result<Option<Arc<AihubKey>>> {
        Ok(self.snapshot()?.iter().find(|k| k.id == id).cloned())
    }

    fn update_secrets(&self, f: impl FnOnce(&mut KeyMap)) -> anyhow::Result<()> {
        let mut secrets = self.secrets.lock();
        let mut next = secrets.clone();
        f(&mut next);
        self.vault.save(&next)?;
        *secrets = next;
        Ok(())
    }

    /// 新增 Key；同一个 Key 重复添加返回 Ok(None)。明文先进保险箱，失败就不建记录
    pub fn add(&self, secret: &str, name: Option<&str>) -> anyhow::Result<Option<i64>> {
        let hash = key_hash(secret);
        let now = now_ms();
        self.write(|conn| {
            let exists: Option<i64> = conn.query_row("SELECT id FROM keys WHERE key_hash = ?1", [&hash], |r| r.get(0)).optional()?;
            if exists.is_some() {
                return Ok(None);
            }
            self.update_secrets(|m| { m.insert(hash.clone(), secret.to_string()); })?;
            let order: i64 = conn.query_row("SELECT COALESCE(MAX(sort_order), 0) + 1 FROM keys", [], |r| r.get(0))?;
            Ok(Some(conn.query_row(
                "INSERT INTO keys (key_hash, key_tail, name, sort_order, created_ms, updated_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?5) RETURNING id",
                params![hash, key_tail(secret), name, order, now],
                |r| r.get(0),
            )?))
        })
    }

    pub fn rename(&self, id: i64, name: Option<&str>) -> anyhow::Result<bool> {
        self.write(|conn| Ok(conn.execute(
            "UPDATE keys SET name = ?2, updated_ms = ?3 WHERE id = ?1", params![id, name, now_ms()])? > 0))
    }

    pub fn set_disabled(&self, id: i64, disabled: bool) -> anyhow::Result<bool> {
        self.write(|conn| Ok(conn.execute(
            "UPDATE keys SET disabled = ?2, updated_ms = ?3 WHERE id = ?1",
            params![id, disabled as i64, now_ms()])? > 0))
    }

    pub fn set_spend_limit(&self, id: i64, limit: Option<f64>) -> anyhow::Result<bool> {
        self.write(|conn| Ok(conn.execute(
            "UPDATE keys SET spend_limit = ?2, updated_ms = ?3 WHERE id = ?1", params![id, limit, now_ms()])? > 0))
    }

    /// 限额用量清零：基线拨到当前实时累计，累计本身不变
    pub fn reset_limit(&self, id: i64) -> anyhow::Result<bool> {
        self.write(|conn| Ok(conn.execute(
            &format!("UPDATE keys SET limit_base = {CONSUMED_SQL}, updated_ms = ?2 WHERE id = ?1"), params![id, now_ms()])? > 0))
    }

    /// 记下一次官方同步：官方金额与当时的本地估算
    pub fn apply_official(&self, id: i64, credits: f64, synced_ms: i64) -> anyhow::Result<()> {
        self.write(|conn| {
            conn.execute(
                "UPDATE keys SET official_credits = ?2, official_synced_ms = ?3, local_at_sync = consumed_usd WHERE id = ?1",
                params![id, credits, synced_ms])?;
            Ok(())
        })
    }

    /// 控制台 Cookie（钥匙串里）
    pub fn official_cookie(&self) -> Option<String> {
        self.secrets.lock().get(OFFICIAL_COOKIE_VAULT_KEY).cloned()
    }

    /// 保存或清除控制台 Cookie；清除不动已同步的官方数据（之后按本地增量继续累计）
    pub fn set_official_cookie(&self, cookie: Option<&str>) -> anyhow::Result<()> {
        let _conn = self.conn.lock();
        self.update_secrets(|m| match cookie {
            Some(c) => { m.insert(OFFICIAL_COOKIE_VAULT_KEY.to_string(), c.to_string()); }
            None => { m.remove(OFFICIAL_COOKIE_VAULT_KEY); }
        })
    }

    pub fn set_error(&self, id: i64, error: Option<&str>) -> anyhow::Result<()> {
        self.write(|conn| {
            conn.execute("UPDATE keys SET last_error = ?2 WHERE id = ?1", params![id, error])?;
            Ok(())
        })
    }

    /// 和相邻的 Key 交换顺序；`offset` 为负往前、为正往后。已在两端时不动
    pub fn move_key(&self, id: i64, offset: i64) -> anyhow::Result<bool> {
        self.write(|conn| {
            let tx = conn.transaction()?;
            let ids: Vec<(i64, i64)> = tx.prepare("SELECT id, sort_order FROM keys ORDER BY sort_order, id")?
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<_>>()?;
            let Some(index) = ids.iter().position(|(k, _)| *k == id) else { return Ok(false) };
            let target = index as i64 + offset.signum();
            if target < 0 || target >= ids.len() as i64 {
                return Ok(true);
            }
            let mut order: Vec<i64> = ids.iter().map(|(k, _)| *k).collect();
            order.swap(index, target as usize);
            for (position, key_id) in order.iter().enumerate() {
                tx.execute("UPDATE keys SET sort_order = ?2 WHERE id = ?1", params![key_id, position as i64 + 1])?;
            }
            tx.commit()?;
            Ok(true)
        })
    }

    /// 删除记录与保险箱里的明文
    pub fn delete(&self, id: i64) -> anyhow::Result<bool> {
        self.write(|conn| {
            let hash: Option<String> = conn.query_row("SELECT key_hash FROM keys WHERE id = ?1", [id], |r| r.get(0)).optional()?;
            let Some(hash) = hash else { return Ok(false) };
            self.update_secrets(|m| { m.remove(&hash); })?;
            conn.execute("DELETE FROM unpriced_requests WHERE key_id = ?1", [id])?;
            conn.execute("DELETE FROM keys WHERE id = ?1", [id])?;
            Ok(true)
        })
    }

    /// 一次请求的计数、token 与费用累加；成功时清掉上次错误。没有单价的请求另外逐条留底
    pub fn record(&self, id: i64, r: &RequestRecord) -> anyhow::Result<()> {
        let now = now_ms();
        let unpriced = r.cost.is_none() && !r.usage.is_empty();
        self.write(|conn| {
            let tx = conn.transaction()?;
            tx.execute(
                "UPDATE keys SET
                     success_count = success_count + ?2, failure_count = failure_count + ?3,
                     input_tokens = input_tokens + ?4, output_tokens = output_tokens + ?5,
                     cache_read_tokens = cache_read_tokens + ?6, cache_write_tokens = cache_write_tokens + ?7,
                     consumed_usd = consumed_usd + ?8, unpriced_count = unpriced_count + ?9,
                     last_used_ms = ?10,
                     last_error = CASE WHEN ?2 = 1 THEN NULL ELSE last_error END
                 WHERE id = ?1",
                params![id, r.success as i64, (!r.success) as i64,
                    r.usage.input, r.usage.output, r.usage.cache_read, r.usage.cache_write,
                    r.cost.unwrap_or(0.0), unpriced as i64, now],
            )?;
            if unpriced && let Some(model) = &r.model {
                tx.execute(
                    "INSERT INTO unpriced_requests (key_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    params![id, model, r.usage.input, r.usage.output, r.usage.cache_read, r.usage.cache_write, now],
                )?;
            }
            tx.commit()?;
            Ok(())
        })
    }

    /// 这个 Key 留底待补齐的未计价请求
    pub fn pending_unpriced(&self, id: i64) -> anyhow::Result<Vec<PendingRequest>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare(
            "SELECT id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, at_ms
             FROM unpriced_requests WHERE key_id = ?1 ORDER BY at_ms",
        )?;
        let rows = stmt.query_map([id], |r| Ok(PendingRequest {
            id: r.get(0)?,
            model: r.get(1)?,
            usage: Usage { input: r.get(2)?, output: r.get(3)?, cache_read: r.get(4)?, cache_write: r.get(5)? },
            at_ms: r.get(6)?,
        }))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// 开始逐条留底的时间；在此之前的未计价请求没有模型名
    pub fn unpriced_ledger_since(&self) -> anyhow::Result<Option<i64>> {
        self.setting(UNPRICED_LEDGER_SINCE_KEY)
    }

    /// 按官方扣费补齐本地估算。这些请求早于本次同步、官方金额里已包含，
    /// 所以同步基线一起上调，实时累计不变
    fn add_settled_cost(tx: &rusqlite::Transaction<'_>, id: i64, requests: i64, cost: f64) -> rusqlite::Result<usize> {
        tx.execute(
            "UPDATE keys SET consumed_usd = consumed_usd + ?2,
                 local_at_sync = local_at_sync + CASE WHEN official_credits IS NULL THEN 0 ELSE ?2 END,
                 unpriced_count = MAX(unpriced_count - ?3, 0)
             WHERE id = ?1",
            params![id, cost, requests],
        )
    }

    /// 留底的请求对上官方逐次扣费后补齐，并删掉留底
    pub fn settle_unpriced(&self, id: i64, settled: &[(i64, f64)]) -> anyhow::Result<()> {
        if settled.is_empty() {
            return Ok(());
        }
        self.write(|conn| {
            let tx = conn.transaction()?;
            let mut requests = 0;
            let mut cost = 0.0;
            for (row, row_cost) in settled {
                if tx.execute("DELETE FROM unpriced_requests WHERE id = ?1 AND key_id = ?2", params![row, id])? > 0 {
                    requests += 1;
                    cost += row_cost;
                }
            }
            Self::add_settled_cost(&tx, id, requests, cost)?;
            tx.commit()?;
            Ok(())
        })
    }

    /// 留底之前的未计价请求整体对上官方扣费后补齐
    pub fn settle_legacy_unpriced(&self, id: i64, requests: i64, cost: f64) -> anyhow::Result<()> {
        self.write(|conn| {
            let tx = conn.transaction()?;
            Self::add_settled_cost(&tx, id, requests, cost)?;
            tx.commit()?;
            Ok(())
        })
    }

    fn read_setting<T: serde::de::DeserializeOwned>(conn: &Connection, key: &str) -> anyhow::Result<Option<T>> {
        let value: Option<String> = conn
            .query_row("SELECT value FROM settings WHERE key = ?1", [key], |r| r.get(0))
            .optional()?;
        value.map(|json| serde_json::from_str(&json).with_context(|| format!("读取设置 {key}"))).transpose()
    }

    fn setting<T: serde::de::DeserializeOwned>(&self, key: &str) -> anyhow::Result<Option<T>> {
        Self::read_setting(&self.conn.lock(), key)
    }

    fn write_setting<T: Serialize>(conn: &Connection, key: &str, value: &T) -> anyhow::Result<()> {
        conn.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, serde_json::to_string(value)?],
        )?;
        Ok(())
    }

    fn set_setting<T: Serialize>(&self, key: &str, value: &T) -> anyhow::Result<()> {
        Self::write_setting(&self.conn.lock(), key, value)
    }

    fn prefixed_settings<T: serde::de::DeserializeOwned>(&self, prefix: &str) -> anyhow::Result<BTreeMap<String, T>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare("SELECT key, value FROM settings WHERE key GLOB ?1")?;
        let mut rows = stmt.query([format!("{prefix}*")])?;
        let mut values = BTreeMap::new();
        while let Some(row) = rows.next()? {
            let key: String = row.get(0)?;
            let value: String = row.get(1)?;
            let name = key.strip_prefix(prefix).context("模型设置键无效")?;
            values.insert(name.to_owned(), serde_json::from_str(&value).context("读取模型设置")?);
        }
        Ok(values)
    }

    pub fn custom_models(&self) -> anyhow::Result<BTreeMap<String, Option<ModelTest>>> {
        self.prefixed_settings(CUSTOM_MODEL_PREFIX)
    }

    pub fn custom_metadata(&self) -> anyhow::Result<BTreeMap<String, ModelMetadata>> {
        self.prefixed_settings(MODEL_METADATA_PREFIX)
    }

    pub fn model_metadata(&self, name: &str) -> anyhow::Result<Option<ModelMetadata>> {
        self.setting(&format!("{MODEL_METADATA_PREFIX}{name}"))
    }

    pub fn save_model_metadata(&self, name: &str, metadata: ModelMetadata) -> anyhow::Result<bool> {
        let conn = self.conn.lock();
        if Self::read_setting::<Option<ModelTest>>(&conn, &format!("{CUSTOM_MODEL_PREFIX}{name}"))?.is_none() {
            return Ok(false);
        }
        let key = format!("{MODEL_METADATA_PREFIX}{name}");
        let prior = Self::read_setting::<ModelMetadata>(&conn, &key)?.unwrap_or_default();
        let metadata = ModelMetadata {
            context_window: metadata.context_window.or(prior.context_window),
            pricing: metadata.pricing.or(prior.pricing),
        };
        Self::write_setting(&conn, &key, &metadata)?;
        Ok(true)
    }

    pub fn has_custom_model(&self, name: &str) -> anyhow::Result<bool> {
        Ok(self.setting::<Option<ModelTest>>(&format!("{CUSTOM_MODEL_PREFIX}{name}"))?.is_some())
    }

    pub fn add_custom_model(&self, name: &str) -> anyhow::Result<bool> {
        Ok(self.conn.lock().execute(
            "INSERT INTO settings (key, value) VALUES (?1, 'null') ON CONFLICT(key) DO NOTHING",
            [format!("{CUSTOM_MODEL_PREFIX}{name}")],
        )? > 0)
    }

    pub fn save_custom_model_test(&self, name: &str, test: &ModelTest) -> anyhow::Result<bool> {
        Ok(self.conn.lock().execute(
            "UPDATE settings SET value = ?2 WHERE key = ?1",
            params![format!("{CUSTOM_MODEL_PREFIX}{name}"), serde_json::to_string(test)?],
        )? > 0)
    }

    pub fn remove_custom_model(&self, name: &str) -> anyhow::Result<bool> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        if tx.execute("DELETE FROM settings WHERE key = ?1", [format!("{CUSTOM_MODEL_PREFIX}{name}")])? == 0 {
            return Ok(false);
        }
        tx.execute("DELETE FROM settings WHERE key = ?1", [format!("{MODEL_METADATA_PREFIX}{name}")])?;
        if let Some(mut ids) = Self::read_setting::<Vec<String>>(&tx, ENABLED_MODEL_IDS_KEY)? {
            ids.retain(|id| id != name);
            Self::write_setting(&tx, ENABLED_MODEL_IDS_KEY, &ids)?;
        }
        if let Some(mut overrides) = Self::read_setting::<ModelOverrides>(&tx, MODEL_OVERRIDES_KEY)? {
            overrides.remove(name);
            Self::write_setting(&tx, MODEL_OVERRIDES_KEY, &overrides)?;
        }
        tx.commit()?;
        Ok(true)
    }

    /// None：从没保存过勾选（全部文本模型都进 `/v1/models`）
    pub fn enabled_model_ids(&self) -> anyhow::Result<Option<Vec<String>>> {
        self.setting(ENABLED_MODEL_IDS_KEY)
    }

    pub fn set_enabled_model_ids(&self, ids: &[String]) -> anyhow::Result<()> {
        self.set_setting(ENABLED_MODEL_IDS_KEY, &ids)
    }

    pub fn model_overrides(&self) -> anyhow::Result<ModelOverrides> {
        Ok(self.setting(MODEL_OVERRIDES_KEY)?.unwrap_or_default())
    }

    pub fn set_model_overrides(&self, overrides: &ModelOverrides) -> anyhow::Result<()> {
        self.set_setting(MODEL_OVERRIDES_KEY, overrides)
    }

    /// 上次同步的账户级官方数据（余额、邮箱等），重启后页面也能先显示
    pub fn official_status<T: serde::de::DeserializeOwned>(&self) -> anyhow::Result<Option<T>> {
        self.setting(OFFICIAL_STATUS_KEY)
    }

    pub fn set_official_status<T: Serialize>(&self, status: &T) -> anyhow::Result<()> {
        self.set_setting(OFFICIAL_STATUS_KEY, status)
    }

    pub fn catalog_cache(&self) -> anyhow::Result<Option<CatalogCache>> {
        self.setting(CATALOG_CACHE_KEY)
    }

    pub fn set_catalog_cache(&self, cache: &CatalogCache) -> anyhow::Result<()> {
        self.set_setting(CATALOG_CACHE_KEY, cache)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::aihub::vault::MemoryVault;

    fn temp_store() -> (AihubStore, PathBuf) {
        let dir = std::env::temp_dir().join(format!("aihub-store-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        (AihubStore::open_or_create(&dir.join("aihub.sqlite3"), Arc::new(MemoryVault::default())).unwrap(), dir)
    }

    fn trash(dir: PathBuf) {
        let bin = PathBuf::from(std::env::var_os("HOME").unwrap()).join(".Trash");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::rename(&dir, bin.join(dir.file_name().unwrap())).unwrap();
    }

    #[test]
    fn keys_record_limits_and_order() {
        let (store, dir) = temp_store();
        let a = store.add("sk-aaaa1111", Some("主力")).unwrap().unwrap();
        let b = store.add("sk-bbbb2222", None).unwrap().unwrap();
        assert_eq!(store.add("sk-aaaa1111", None).unwrap(), None, "同一个 Key 不重复添加");
        let keys = store.snapshot().unwrap();
        assert_eq!(keys.iter().map(|k| k.id).collect::<Vec<_>>(), [a, b]);
        assert_eq!(keys[0].secret, "sk-aaaa1111");
        assert_eq!(keys[0].key_tail, "1111");

        store.record(a, &RequestRecord { success: true, usage: Usage { input: 10, output: 5, cache_read: 2, cache_write: 1 }, cost: Some(0.75), model: None }).unwrap();
        store.record(a, &RequestRecord { success: false, usage: Usage { input: 3, ..Default::default() }, cost: None, model: None }).unwrap();
        let k = store.get(a).unwrap().unwrap();
        assert_eq!((k.success_count, k.failure_count, k.unpriced_count), (1, 1, 1));
        assert_eq!(k.usage, Usage { input: 13, output: 5, cache_read: 2, cache_write: 1 });
        assert!((k.consumed_usd - 0.75).abs() < 1e-9);

        store.set_spend_limit(a, Some(0.5)).unwrap();
        assert!(!store.get(a).unwrap().unwrap().schedulable(), "到限额不再调度");
        store.reset_limit(a).unwrap();
        let k = store.get(a).unwrap().unwrap();
        assert!(k.schedulable() && k.limit_used() == 0.0 && (k.consumed_usd - 0.75).abs() < 1e-9);

        store.move_key(b, -1).unwrap();
        assert_eq!(store.snapshot().unwrap().iter().map(|k| k.id).collect::<Vec<_>>(), [b, a]);
        store.move_key(b, -1).unwrap();
        assert_eq!(store.snapshot().unwrap()[0].id, b, "已在最前不动");

        assert!(store.delete(a).unwrap());
        assert!(!store.delete(a).unwrap());
        assert_eq!(store.snapshot().unwrap().len(), 1);

        // 官方同步：之后本地再估算 0.25，实时值 = 官方 2.0 + 0.25
        let b_key = store.get(b).unwrap().unwrap();
        assert_eq!(b_key.consumed(), 0.0);
        store.record(b, &RequestRecord { success: true, cost: Some(0.5), ..Default::default() }).unwrap();
        store.apply_official(b, 2.0, 1).unwrap();
        store.record(b, &RequestRecord { success: true, cost: Some(0.25), ..Default::default() }).unwrap();
        let b_key = store.get(b).unwrap().unwrap();
        assert!((b_key.consumed() - 2.25).abs() < 1e-9 && (b_key.consumed_usd - 0.75).abs() < 1e-9);
        store.set_spend_limit(b, Some(2.0)).unwrap();
        assert!(store.get(b).unwrap().unwrap().limit_reached(), "限额按实时值判断");
        store.reset_limit(b).unwrap();
        assert!(store.get(b).unwrap().unwrap().limit_used().abs() < 1e-9);
        // Cookie 存进保险箱，不影响 Key 快照
        assert_eq!(store.official_cookie(), None);
        store.set_official_cookie(Some("a=1")).unwrap();
        assert_eq!(store.official_cookie().as_deref(), Some("a=1"));
        assert_eq!(store.snapshot().unwrap().len(), 1);
        store.set_official_cookie(None).unwrap();
        assert_eq!(store.official_cookie(), None);

        // 没有单价的请求逐条留底；对上官方扣费后补齐估算并删留底，实时累计不变
        assert!(store.unpriced_ledger_since().unwrap().is_some());
        let before = store.get(b).unwrap().unwrap();
        let usage = Usage { input: 1899, output: 1, ..Default::default() };
        store.record(b, &RequestRecord { success: true, usage, cost: None, model: Some("internal-opus".into()) }).unwrap();
        let pending = store.pending_unpriced(b).unwrap();
        assert_eq!((pending.len(), pending[0].model.as_str(), pending[0].usage), (1, "internal-opus", usage));
        assert_eq!(store.get(b).unwrap().unwrap().unpriced_count, before.unpriced_count + 1);
        let live = store.get(b).unwrap().unwrap().consumed();
        store.settle_unpriced(b, &[(pending[0].id, 0.0008)]).unwrap();
        let after = store.get(b).unwrap().unwrap();
        assert!(store.pending_unpriced(b).unwrap().is_empty());
        assert_eq!(after.unpriced_count, before.unpriced_count);
        assert!((after.consumed_usd - before.consumed_usd - 0.0008).abs() < 1e-12);
        assert!((after.consumed() - live).abs() < 1e-12, "已同步的 Key：补齐的是官方已含的用量，实时值不重复累加");
        store.settle_unpriced(b, &[(pending[0].id, 0.0008)]).unwrap();
        assert!((store.get(b).unwrap().unwrap().consumed_usd - after.consumed_usd).abs() < 1e-12, "同一条不会补两次");

        store.set_enabled_model_ids(&["qwen-plus".into()]).unwrap();
        assert_eq!(store.enabled_model_ids().unwrap(), Some(vec!["qwen-plus".to_string()]));
        drop(store);
        trash(dir);
    }
}
