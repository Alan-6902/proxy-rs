//! AIHub 管理接口（挂在 `/api/admin/aihub`，admin key 鉴权）

use std::sync::Arc;

use axum::{
    Json, Router,
    body::Body,
    extract::{Path, State},
    http::{Request, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{delete, get, post, put},
};
use serde::Deserialize;
use serde_json::json;

use super::catalog::{MAX_CUSTOM_MODEL_ID_BYTES, Protocol, valid_custom_model_id};
use super::handlers::test_model;
use super::provider::AihubProvider;
use super::store::ModelOverrides;
use crate::admin::types::{AdminErrorResponse, SuccessResponse};
use crate::common::auth;

/// Key 太短多半是粘贴错了
const MIN_KEY_CHARS: usize = 8;
const MAX_NAME_CHARS: usize = 64;

#[derive(Clone)]
struct AdminState {
    admin_api_key: String,
    provider: Arc<AihubProvider>,
}

#[derive(Deserialize)]
struct AddKeyRequest {
    key: String,
    #[serde(default)]
    name: Option<String>,
}

#[derive(Deserialize)]
struct RenameRequest {
    name: Option<String>,
}

#[derive(Deserialize)]
struct SetDisabledRequest {
    disabled: bool,
}

#[derive(Deserialize)]
struct SetLimitRequest {
    /// null 取消限额
    limit: Option<f64>,
}

#[derive(Deserialize)]
struct MoveRequest {
    offset: i64,
}

#[derive(Deserialize)]
struct SetCookieRequest {
    cookie: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetModelsRequest {
    enabled_model_ids: Vec<String>,
}

#[derive(Deserialize)]
struct SetOverridesRequest {
    overrides: ModelOverrides,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CustomModelRequest {
    model_name: String,
    #[serde(default)]
    protocol: Protocol,
}

async fn admin_auth(State(state): State<AdminState>, request: Request<Body>, next: Next) -> Response {
    auth::require_api_key(&state.admin_api_key, request, next, || {
        (StatusCode::UNAUTHORIZED, Json(AdminErrorResponse::authentication_error())).into_response()
    })
    .await
}

fn internal(e: impl std::fmt::Display) -> Response {
    (StatusCode::INTERNAL_SERVER_ERROR, Json(AdminErrorResponse::internal_error(e.to_string()))).into_response()
}

fn bad_request(message: impl Into<String>) -> Response {
    (StatusCode::BAD_REQUEST, Json(AdminErrorResponse::invalid_request(message))).into_response()
}

fn not_found(id: i64) -> Response {
    (StatusCode::NOT_FOUND, Json(AdminErrorResponse::not_found(format!("Key 不存在: {id}")))).into_response()
}

fn clean_name(name: Option<String>) -> Result<Option<String>, String> {
    let name = name.map(|n| n.trim().to_string()).filter(|n| !n.is_empty());
    if name.as_ref().is_some_and(|n| n.chars().count() > MAX_NAME_CHARS) {
        return Err(format!("名称不能超过 {MAX_NAME_CHARS} 个字符"));
    }
    Ok(name)
}

/// 返回更新后的单个 Key；不存在时 404
fn key_view(state: &AdminState, id: i64) -> Response {
    match state.provider.key_views() {
        Ok(views) => match views.into_iter().find(|k| k.id == id) {
            Some(view) => Json(view).into_response(),
            None => not_found(id),
        },
        Err(e) => internal(e),
    }
}

async fn service_info(State(state): State<AdminState>) -> Response {
    match state.provider.store().path().canonicalize() {
        Ok(path) => Json(json!({ "service": "aihub", "databasePath": path })).into_response(),
        Err(e) => internal(e),
    }
}

/// 只返回服务身份与 Key 库路径，供 App 验证独立进程
pub fn create_service_info_router(admin_api_key: impl Into<String>, provider: Arc<AihubProvider>) -> Router {
    let state = AdminState { admin_api_key: admin_api_key.into(), provider };
    Router::new()
        .route("/info", get(service_info))
        .layer(middleware::from_fn_with_state(state.clone(), admin_auth))
        .with_state(state)
}

async fn list_keys(State(state): State<AdminState>) -> Response {
    match state.provider.key_views() {
        Ok(keys) => Json(json!({
            "keys": keys,
            "dbPath": state.provider.store().path().display().to_string(),
            "upstreams": state.provider.upstreams(),
        })).into_response(),
        Err(e) => internal(e),
    }
}

async fn add_key(State(state): State<AdminState>, Json(p): Json<AddKeyRequest>) -> Response {
    let key = p.key.trim();
    if key.chars().count() < MIN_KEY_CHARS || key.chars().any(char::is_whitespace) {
        return bad_request("Key 格式不对：至少 8 个字符，且不能含空格或换行");
    }
    let name = match clean_name(p.name) {
        Ok(n) => n,
        Err(message) => return bad_request(message),
    };
    match state.provider.store().add(key, name.as_deref()) {
        Ok(Some(id)) => key_view(&state, id),
        Ok(None) => bad_request("这个 Key 已经添加过了"),
        Err(e) => internal(e),
    }
}

async fn rename_key(State(state): State<AdminState>, Path(id): Path<i64>, Json(p): Json<RenameRequest>) -> Response {
    let name = match clean_name(p.name) {
        Ok(n) => n,
        Err(message) => return bad_request(message),
    };
    match state.provider.store().rename(id, name.as_deref()) {
        Ok(true) => key_view(&state, id),
        Ok(false) => not_found(id),
        Err(e) => internal(e),
    }
}

async fn set_disabled(State(state): State<AdminState>, Path(id): Path<i64>, Json(p): Json<SetDisabledRequest>) -> Response {
    match state.provider.store().set_disabled(id, p.disabled) {
        Ok(true) => Json(SuccessResponse::new(if p.disabled { "已禁用" } else { "已启用" })).into_response(),
        Ok(false) => not_found(id),
        Err(e) => internal(e),
    }
}

async fn set_limit(State(state): State<AdminState>, Path(id): Path<i64>, Json(p): Json<SetLimitRequest>) -> Response {
    if p.limit.is_some_and(|l| !l.is_finite() || l < 0.0) {
        return bad_request("上限必须是不小于 0 的数字");
    }
    match state.provider.store().set_spend_limit(id, p.limit) {
        Ok(true) => key_view(&state, id),
        Ok(false) => not_found(id),
        Err(e) => internal(e),
    }
}

async fn reset_limit(State(state): State<AdminState>, Path(id): Path<i64>) -> Response {
    let store = state.provider.store();
    match store.reset_limit(id) {
        Ok(true) => key_view(&state, id),
        Ok(false) => match store.get(id) {
            Ok(Some(_)) => bad_request("还没有官方消耗，请同步后再清零"),
            Ok(None) => not_found(id),
            Err(e) => internal(e),
        },
        Err(e) => internal(e),
    }
}

async fn move_key(State(state): State<AdminState>, Path(id): Path<i64>, Json(p): Json<MoveRequest>) -> Response {
    match state.provider.store().move_key(id, p.offset) {
        Ok(true) => list_keys(State(state)).await,
        Ok(false) => not_found(id),
        Err(e) => internal(e),
    }
}

async fn clear_cooldown(State(state): State<AdminState>, Path(id): Path<i64>) -> Response {
    state.provider.clear_cooldown(id);
    key_view(&state, id)
}

async fn delete_key(State(state): State<AdminState>, Path(id): Path<i64>) -> Response {
    match state.provider.store().delete(id) {
        Ok(true) => {
            state.provider.clear_cooldown(id);
            Json(SuccessResponse::new("已删除")).into_response()
        }
        Ok(false) => not_found(id),
        Err(e) => internal(e),
    }
}

fn official_error(e: super::official::OfficialError) -> Response {
    let status = match e {
        super::official::OfficialError::Unauthorized | super::official::OfficialError::Invalid(_) => StatusCode::BAD_REQUEST,
        super::official::OfficialError::Other(_) => StatusCode::BAD_GATEWAY,
    };
    (status, Json(AdminErrorResponse::api_error(e.to_string()))).into_response()
}

async fn get_official(State(state): State<AdminState>) -> Response {
    Json(state.provider.official_view()).into_response()
}

async fn set_official_cookie(State(state): State<AdminState>, Json(p): Json<SetCookieRequest>) -> Response {
    match state.provider.set_official_cookie(&p.cookie).await {
        Ok(()) => get_official(State(state)).await,
        Err(e) => official_error(e),
    }
}

async fn clear_official_cookie(State(state): State<AdminState>) -> Response {
    match state.provider.clear_official_cookie() {
        Ok(()) => get_official(State(state)).await,
        Err(e) => internal(e),
    }
}

async fn sync_official(State(state): State<AdminState>) -> Response {
    match state.provider.sync_official().await {
        Ok(()) => get_official(State(state)).await,
        Err(e) => official_error(e),
    }
}

async fn list_models(State(state): State<AdminState>) -> Response {
    match state.provider.catalog_view() {
        Ok(view) => Json(view).into_response(),
        Err(e) => internal(e),
    }
}

async fn set_models(State(state): State<AdminState>, Json(p): Json<SetModelsRequest>) -> Response {
    match state.provider.save_model_selection(&p.enabled_model_ids) {
        Ok(()) => list_models(State(state)).await,
        Err(e) => internal(e),
    }
}

async fn set_model_overrides(State(state): State<AdminState>, Json(p): Json<SetOverridesRequest>) -> Response {
    match state.provider.save_model_overrides(&p.overrides) {
        Ok(()) => list_models(State(state)).await,
        Err(message) => bad_request(message),
    }
}

async fn add_custom_model(State(state): State<AdminState>, Json(p): Json<CustomModelRequest>) -> Response {
    let name = p.model_name.trim();
    if !valid_custom_model_id(name) {
        return bad_request(format!("模型 ID 必须为 1–{MAX_CUSTOM_MODEL_ID_BYTES} 个不含空白的 ASCII 字符"));
    }
    if state.provider.is_catalog_name(name) || state.provider.resolve_model(name) != name {
        return bad_request("目录中已有这个模型 ID 或别名");
    }
    match state.provider.store().add_custom_model(name) {
        Ok(true) => run_custom_model_test(state, name, p.protocol).await,
        Ok(false) => bad_request("这个自定义模型已经添加过了"),
        Err(e) => internal(e),
    }
}

async fn retest_custom_model(State(state): State<AdminState>, Json(p): Json<CustomModelRequest>) -> Response {
    let name = p.model_name.trim();
    match state.provider.store().has_custom_model(name) {
        Ok(true) => run_custom_model_test(state, name, p.protocol).await,
        Ok(false) => bad_request("请先添加这个自定义模型"),
        Err(e) => internal(e),
    }
}

async fn run_custom_model_test(state: AdminState, name: &str, protocol: Protocol) -> Response {
    if let Some(metadata) = state.provider.fetch_model_metadata(name).await {
        match state.provider.store().save_model_metadata(name, metadata) {
            Ok(true) => {}
            Ok(false) => return bad_request("这个自定义模型已移除"),
            Err(e) => return internal(e),
        }
    }
    let test = test_model(&state.provider, name, protocol).await;
    match state.provider.store().save_custom_model_test(name, &test) {
        Ok(true) => list_models(State(state)).await,
        Ok(false) => bad_request("这个自定义模型已移除"),
        Err(e) => internal(e),
    }
}

/// 为已添加的模型读取上游资料，无需重新发起收费测试。
async fn refresh_custom_model_metadata(State(state): State<AdminState>, Json(p): Json<CustomModelRequest>) -> Response {
    let name = p.model_name.trim();
    match state.provider.store().has_custom_model(name) {
        Ok(true) => {}
        Ok(false) => return bad_request("请先添加这个自定义模型"),
        Err(e) => return internal(e),
    }
    let Some(metadata) = state.provider.fetch_model_metadata(name).await else {
        return (StatusCode::BAD_GATEWAY, Json(AdminErrorResponse::api_error(
            "未从 AIHub 取得此模型的规格或报价，请检查可用 Key 和上游连接。",
        ))).into_response();
    };
    match state.provider.store().save_model_metadata(name, metadata) {
        Ok(true) => list_models(State(state)).await,
        Ok(false) => bad_request("这个自定义模型已移除"),
        Err(e) => internal(e),
    }
}

async fn remove_custom_model(State(state): State<AdminState>, Json(p): Json<CustomModelRequest>) -> Response {
    match state.provider.store().remove_custom_model(p.model_name.trim()) {
        Ok(true) => list_models(State(state)).await,
        Ok(false) => bad_request("没有这个自定义模型"),
        Err(e) => internal(e),
    }
}

async fn refresh_models(State(state): State<AdminState>) -> Response {
    match state.provider.refresh_catalog().await {
        Ok(_) => list_models(State(state)).await,
        Err(e) => (StatusCode::BAD_GATEWAY, Json(AdminErrorResponse::api_error(format!("拉取模型目录失败: {e}")))).into_response(),
    }
}

/// - `GET /keys` Key 列表（不含明文）、`POST /keys` 添加 `{ "key": "...", "name": "..." }`
/// - `PUT /keys/{id}/name`、`POST /keys/{id}/disabled`、`POST /keys/{id}/move` `{ "offset": -1 }`
/// - `PUT /keys/{id}/limit` `{ "limit": 10 }`（USD，`null` 取消）、`POST /keys/{id}/limit/reset`
/// - `POST /keys/{id}/cooldown/clear` 立即解除冷却、`DELETE /keys/{id}`
/// - `GET|PUT /models` 模型目录与勾选、`PUT /models/overrides` 别名与上下文、`POST /models/refresh`
/// - `GET /official` 官方用量状态、`PUT|DELETE /official/cookie` 设置（先验证）或清除控制台 Cookie、`POST /official/sync`
pub fn create_admin_router(admin_api_key: impl Into<String>, provider: Arc<AihubProvider>) -> Router {
    let state = AdminState { admin_api_key: admin_api_key.into(), provider };
    Router::new()
        .route("/keys", get(list_keys).post(add_key))
        .route("/keys/{id}", delete(delete_key))
        .route("/keys/{id}/name", put(rename_key))
        .route("/keys/{id}/disabled", post(set_disabled))
        .route("/keys/{id}/limit", put(set_limit))
        .route("/keys/{id}/limit/reset", post(reset_limit))
        .route("/keys/{id}/move", post(move_key))
        .route("/keys/{id}/cooldown/clear", post(clear_cooldown))
        .route("/models", get(list_models).put(set_models))
        .route("/models/overrides", put(set_model_overrides))
        .route("/models/refresh", post(refresh_models))
        .route("/models/custom", post(add_custom_model).delete(remove_custom_model))
        .route("/models/custom/test", post(retest_custom_model))
        .route("/models/custom/metadata", post(refresh_custom_model_metadata))
        .route("/official", get(get_official))
        .route("/official/cookie", put(set_official_cookie).delete(clear_official_cookie))
        .route("/official/sync", post(sync_official))
        .layer(middleware::from_fn_with_state(state.clone(), admin_auth))
        .with_state(state)
}
