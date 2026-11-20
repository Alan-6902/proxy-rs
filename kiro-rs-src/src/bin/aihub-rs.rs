use std::sync::Arc;

use anyhow::Context;
use clap::Parser;
use kiro_rs::{
    aihub::{self, AihubProvider, AihubStore},
    model::{arg::AihubArgs, config::Config},
    runtime, token,
};

const LOOPBACK_HOST: &str = "127.0.0.1";

fn is_loopback(host: &str) -> bool {
    host.eq_ignore_ascii_case("localhost")
        || host.trim_matches(['[', ']']).parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let args = AihubArgs::parse();
    runtime::init_logging();
    let config_path = args.config.as_deref().unwrap_or(Config::default_config_path());
    let config = Config::load(config_path).context("加载 AIHub 配置失败")?;
    // 默认只听本机，要对外必须显式传 --host
    let host = args.host.as_deref().unwrap_or(LOOPBACK_HOST);
    if !is_loopback(host) {
        tracing::warn!("AIHub 监听非本机地址 {host}：局域网内拿到 apiKey 的人可以花你的 AIHub 额度");
    }
    let port = args.port.unwrap_or(config.aihub_port);
    config.validate_aihub_port(port)?;
    let api_key = config.api_key.as_deref().filter(|key| !key.trim().is_empty())
        .context("配置文件中未设置 apiKey（或为空）")?;
    // count_tokens 本地估算用
    token::init_config(token::CountTokensConfig {
        api_url: None,
        api_key: None,
        auth_type: config.count_tokens_auth_type.clone(),
        proxy: None,
        tls_backend: config.tls_backend,
    });

    // 先占用本服务端口，再打开 Key 库
    let addr = format!("{host}:{port}");
    let listener = tokio::net::TcpListener::bind(&addr).await
        .with_context(|| format!("AIHub 监听 {addr} 失败"))?;
    let db_path = std::path::absolute(&args.aihub_db).context("解析 AIHub Key 库路径失败")?;
    let vault = aihub::vault::system_vault(&db_path.display().to_string())?;
    let store = Arc::new(AihubStore::open_or_create(&args.aihub_db, Arc::from(vault))
        .context("打开 AIHub Key 库失败")?);
    let provider = Arc::new(AihubProvider::new(store).context("创建 AIHub Provider 失败")?);
    provider.start_background_tasks();
    let app = aihub::create_service_router(api_key, config.admin_api_key.as_deref(), provider);
    tracing::info!("aihub-rs 已启动，AIHub API 端点: {}", addr);
    tracing::info!("AIHub Key 库: {}", args.aihub_db.display());
    if config.admin_api_key.as_deref().is_some_and(|key| !key.trim().is_empty()) {
        tracing::info!("AIHub Admin UI 已启用: {}", aihub::ADMIN_UI_PATH);
    }
    axum::serve(listener, app)
        .with_graceful_shutdown(runtime::shutdown_signal(args.exit_on_stdin_eof))
        .await?;
    tracing::info!("aihub-rs 已退出");
    Ok(())
}
