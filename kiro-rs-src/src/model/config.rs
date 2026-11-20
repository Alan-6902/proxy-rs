use anyhow::Context;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

/// 触发端点降级前，在当前端点上允许的失败次数默认值
///
/// 取 2 而非 1：单次 429 往往是上游瞬时限流，退避重试即可恢复，
/// 立即切端点会把瞬时抖动放大成全端点扫描。
pub const DEFAULT_ENDPOINT_FALLBACK_AFTER_FAILURES: usize = 2;
pub const DEFAULT_ANTIGRAVITY_PORT: u16 = 12889;
pub const DEFAULT_QODER_PORT: u16 = 12890;
pub const DEFAULT_AIHUB_PORT: u16 = 12891;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
#[derive(Default)]
pub enum TlsBackend {
    #[default]
    Rustls,
    NativeTls,
}


/// KNA 应用配置
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    #[serde(default = "default_host")]
    pub host: String,

    #[serde(default = "default_port")]
    pub port: u16,

    /// Antigravity 独立监听端口，不能与 Kiro 相同
    #[serde(default = "default_antigravity_port")]
    pub antigravity_port: u16,

    /// Qoder 独立监听端口
    #[serde(default = "default_qoder_port")]
    pub qoder_port: u16,

    /// AIHub 独立监听端口
    #[serde(default = "default_aihub_port")]
    pub aihub_port: u16,

    /// Antigravity 桌面端的 OAuth Client ID（installed-app 类型）。
    /// 不内置在源码里，antigravity-rs 启动时必须提供
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub antigravity_oauth_client_id: Option<String>,

    /// Antigravity 桌面端的 OAuth Client Secret，与 `antigravity_oauth_client_id` 配对
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub antigravity_oauth_client_secret: Option<String>,

    #[serde(default = "default_region")]
    pub region: String,

    /// Auth Region（用于 Token 刷新），未配置时回退到 region
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_region: Option<String>,

    /// API Region（用于 API 请求），未配置时回退到 region
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_region: Option<String>,

    #[serde(default = "default_kiro_version")]
    pub kiro_version: String,

    #[serde(default)]
    pub machine_id: Option<String>,

    #[serde(default)]
    pub api_key: Option<String>,

    #[serde(default = "default_system_version")]
    pub system_version: String,

    #[serde(default = "default_node_version")]
    pub node_version: String,

    #[serde(default = "default_tls_backend")]
    pub tls_backend: TlsBackend,

    /// 外部 count_tokens API 地址（可选）
    #[serde(default)]
    pub count_tokens_api_url: Option<String>,

    /// count_tokens API 密钥（可选）
    #[serde(default)]
    pub count_tokens_api_key: Option<String>,

    /// count_tokens API 认证类型（可选，"x-api-key" 或 "bearer"，默认 "x-api-key"）
    #[serde(default = "default_count_tokens_auth_type")]
    pub count_tokens_auth_type: String,

    /// HTTP 代理地址（可选）
    /// 支持格式: http://host:port, https://host:port, socks5://host:port
    #[serde(default)]
    pub proxy_url: Option<String>,

    /// 代理认证用户名（可选）
    #[serde(default)]
    pub proxy_username: Option<String>,

    /// 代理认证密码（可选）
    #[serde(default)]
    pub proxy_password: Option<String>,

    /// Admin API 密钥（可选，启用 Admin API 功能）
    #[serde(default)]
    pub admin_api_key: Option<String>,

    /// 负载均衡模式（"priority" 或 "balanced"）
    #[serde(default = "default_load_balancing_mode")]
    pub load_balancing_mode: String,

    /// 是否开启非流式响应的 thinking 块提取（默认 true）
    ///
    /// 启用后，非流式响应中的 `<thinking>...</thinking>` 标签会被解析为
    /// 独立的 `{"type": "thinking", ...}` 内容块,与流式响应行为一致。
    #[serde(default = "default_extract_thinking")]
    pub extract_thinking: bool,

    /// 默认端点名称（凭据未显式指定 endpoint 时使用，默认 "ide"）
    #[serde(default = "default_endpoint")]
    pub default_endpoint: String,

    /// 端点降级顺序（可选）
    ///
    /// 当前端点在同一凭据上连续失败达到 [`Self::endpoint_fallback_after_failures`]
    /// 次后，按此列表顺序尝试下一个端点。留空表示禁用降级（保持单端点行为）。
    ///
    /// 列表中的端点名必须已注册，否则启动时报错退出。
    #[serde(default)]
    pub endpoint_fallback_order: Vec<String>,

    /// 触发端点降级前，在当前端点上允许的失败次数（默认 2）
    ///
    /// 设为 1 表示首次失败即切换端点；数值越大越保守，越不容易把瞬时
    /// 429 放大成全端点扫描。
    #[serde(default = "default_endpoint_fallback_after_failures")]
    pub endpoint_fallback_after_failures: usize,

    /// 是否启用会话粘性（默认 false）
    ///
    /// 启用后，同一会话（由 Kiro 请求体的 `conversationId` 标识）会尽量复用
    /// 同一凭据，以保留上游 prompt cache 命中、减少额度消耗。粘住的凭据
    /// 不可用（禁用 / 不支持当前模型）时自动回退到常规负载均衡选择。
    ///
    /// 与 `balanced` 负载均衡模式存在张力：粘性会让同一会话的请求集中在
    /// 单一凭据上，均衡性下降。长会话为主时建议开启，短请求为主时关闭。
    #[serde(default)]
    pub session_affinity_enabled: bool,

    /// 端点特定的配置
    ///
    /// 键为端点名（如 "ide" / "cli"），值为该端点自由定义的参数对象。
    /// 未在此表出现的端点沿用实现内置默认值。
    #[serde(default)]
    pub endpoints: HashMap<String, serde_json::Value>,

    /// 配置文件路径（运行时元数据，不写入 JSON）。
    /// `pub(crate)` 仅为让同 crate 的测试能用 `Config { .., ..Default::default() }` 构造。
    #[serde(skip)]
    pub(crate) config_path: Option<PathBuf>,
}

fn default_host() -> String {
    "127.0.0.1".to_string()
}

fn default_port() -> u16 {
    8080
}

fn default_antigravity_port() -> u16 {
    DEFAULT_ANTIGRAVITY_PORT
}

fn default_qoder_port() -> u16 {
    DEFAULT_QODER_PORT
}

fn default_aihub_port() -> u16 {
    DEFAULT_AIHUB_PORT
}

fn default_region() -> String {
    "us-east-1".to_string()
}

fn default_kiro_version() -> String {
    "1.4.215".to_string()
}

fn default_system_version() -> String {
    const SYSTEM_VERSIONS: &[&str] = &["darwin#24.6.0", "win32#10.0.22631"];
    SYSTEM_VERSIONS[fastrand::usize(..SYSTEM_VERSIONS.len())].to_string()
}

fn default_node_version() -> String {
    "22.22.0".to_string()
}

fn default_count_tokens_auth_type() -> String {
    "x-api-key".to_string()
}

fn default_tls_backend() -> TlsBackend {
    TlsBackend::Rustls
}

fn default_load_balancing_mode() -> String {
    "priority".to_string()
}

fn default_extract_thinking() -> bool {
    true
}

fn default_endpoint() -> String {
    crate::kiro::endpoint::ide::IDE_ENDPOINT_NAME.to_string()
}

fn default_endpoint_fallback_after_failures() -> usize {
    DEFAULT_ENDPOINT_FALLBACK_AFTER_FAILURES
}

impl Default for Config {
    fn default() -> Self {
        Self {
            host: default_host(),
            port: default_port(),
            antigravity_port: default_antigravity_port(),
            qoder_port: default_qoder_port(),
            aihub_port: default_aihub_port(),
            antigravity_oauth_client_id: None,
            antigravity_oauth_client_secret: None,
            region: default_region(),
            auth_region: None,
            api_region: None,
            kiro_version: default_kiro_version(),
            machine_id: None,
            api_key: None,
            system_version: default_system_version(),
            node_version: default_node_version(),
            tls_backend: default_tls_backend(),
            count_tokens_api_url: None,
            count_tokens_api_key: None,
            count_tokens_auth_type: default_count_tokens_auth_type(),
            proxy_url: None,
            proxy_username: None,
            proxy_password: None,
            admin_api_key: None,
            load_balancing_mode: default_load_balancing_mode(),
            extract_thinking: default_extract_thinking(),
            default_endpoint: default_endpoint(),
            endpoint_fallback_order: Vec::new(),
            endpoint_fallback_after_failures: default_endpoint_fallback_after_failures(),
            session_affinity_enabled: false,
            endpoints: HashMap::new(),
            config_path: None,
        }
    }
}

impl Config {
    pub fn validate_listener_ports(&self, antigravity_enabled: bool) -> anyhow::Result<()> {
        anyhow::ensure!(self.port != 0, "Kiro 监听端口不能为 0");
        if antigravity_enabled {
            anyhow::ensure!(self.antigravity_port != 0, "Antigravity 监听端口不能为 0");
            anyhow::ensure!(
                self.port != self.antigravity_port,
                "Antigravity 与 Kiro 必须使用不同的监听端口"
            );
        }
        Ok(())
    }

    /// qoder-rs 启动前调用：Qoder 端口不能为 0，也不能与 Kiro / Antigravity 端口相同
    pub fn validate_qoder_port(&self, port: u16) -> anyhow::Result<()> {
        anyhow::ensure!(port != 0, "Qoder 监听端口不能为 0");
        anyhow::ensure!(port != self.port, "Qoder 与 Kiro 必须使用不同的监听端口");
        anyhow::ensure!(port != self.antigravity_port, "Qoder 与 Antigravity 必须使用不同的监听端口");
        Ok(())
    }

    /// aihub-rs 启动前调用：AIHub 端口不能为 0，也不能与其它反代端口相同
    pub fn validate_aihub_port(&self, port: u16) -> anyhow::Result<()> {
        anyhow::ensure!(port != 0, "AIHub 监听端口不能为 0");
        anyhow::ensure!(port != self.port, "AIHub 与 Kiro 必须使用不同的监听端口");
        anyhow::ensure!(port != self.antigravity_port, "AIHub 与 Antigravity 必须使用不同的监听端口");
        anyhow::ensure!(port != self.qoder_port, "AIHub 与 Qoder 必须使用不同的监听端口");
        Ok(())
    }

    /// 获取默认配置文件路径
    pub fn default_config_path() -> &'static str {
        "config.json"
    }

    /// 获取有效的 Auth Region（用于 Token 刷新）
    /// 优先使用 auth_region，未配置时回退到 region
    pub fn effective_auth_region(&self) -> &str {
        self.auth_region.as_deref().unwrap_or(&self.region)
    }

    /// 获取有效的 API Region（用于 API 请求）
    /// 优先使用 api_region，未配置时回退到 region
    pub fn effective_api_region(&self) -> &str {
        self.api_region.as_deref().unwrap_or(&self.region)
    }

    /// 从文件加载配置
    pub fn load<P: AsRef<Path>>(path: P) -> anyhow::Result<Self> {
        let path = path.as_ref();
        if !path.exists() {
            // 配置文件不存在，返回默认配置
            let config = Self {
                config_path: Some(path.to_path_buf()),
                ..Default::default()
            };
            return Ok(config);
        }

        let content = fs::read_to_string(path)?;
        let mut config: Config = serde_json::from_str(&content)?;
        config.config_path = Some(path.to_path_buf());
        Ok(config)
    }

    /// 获取配置文件路径（如果有）
    pub fn config_path(&self) -> Option<&Path> {
        self.config_path.as_deref()
    }

    /// 将当前配置写回原始配置文件
    pub fn save(&self) -> anyhow::Result<()> {
        let path = self
            .config_path
            .as_deref()
            .ok_or_else(|| anyhow::anyhow!("配置文件路径未知，无法保存配置"))?;

        let content = serde_json::to_string_pretty(self).context("序列化配置失败")?;
        fs::write(path, content)
            .with_context(|| format!("写入配置文件失败: {}", path.display()))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn antigravity_port_defaults_and_round_trips() {
        let config: Config = serde_json::from_str("{}").unwrap();
        assert_eq!(config.antigravity_port, DEFAULT_ANTIGRAVITY_PORT);
        assert_eq!(Config::default().port, 8080);
        let configured: Config = serde_json::from_str(r#"{"port":12888,"antigravityPort":12901}"#).unwrap();
        assert_eq!(configured.antigravity_port, 12901);
        assert_eq!(serde_json::to_value(configured).unwrap()["antigravityPort"], 12901);
        assert_eq!(config.qoder_port, DEFAULT_QODER_PORT);
        let qoder: Config = serde_json::from_str(r#"{"qoderPort":12999}"#).unwrap();
        assert_eq!(serde_json::to_value(qoder).unwrap()["qoderPort"], 12999);
    }

    #[test]
    fn antigravity_rejects_shared_and_ephemeral_ports() {
        let mut config = Config::default();
        config.port = config.antigravity_port;
        assert!(config.validate_listener_ports(true).is_err());
        assert!(config.validate_listener_ports(false).is_ok());
        config.port = 12888;
        config.antigravity_port = 0;
        assert!(config.validate_listener_ports(true).is_err());
        config.antigravity_port = DEFAULT_ANTIGRAVITY_PORT;
        assert!(config.validate_listener_ports(true).is_ok());
        assert!(config.validate_qoder_port(DEFAULT_QODER_PORT).is_ok());
        assert!(config.validate_qoder_port(0).is_err());
        assert!(config.validate_qoder_port(config.port).is_err());
        assert!(config.validate_qoder_port(config.antigravity_port).is_err());
        assert!(config.validate_aihub_port(DEFAULT_AIHUB_PORT).is_ok());
        assert!(config.validate_aihub_port(config.qoder_port).is_err());
        assert!(config.validate_aihub_port(0).is_err());
    }
}
