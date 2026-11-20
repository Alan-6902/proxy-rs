//! AIHub 反代：Anthropic / OpenAI / Responses 请求原样转发到 AIHub 网关
//!
//! 独立进程 `aihub-rs`、独立端口（默认 12891）、独立 Key 库 `aihub.sqlite3`。
//! 多个 Key 按顺序使用、出错切下一个，模型目录取自官网公开模型页。
//! 设置控制台 Cookie 后定时同步官方用量，累计消耗和限额均以官方金额为准。

mod admin;
pub mod catalog;
mod handlers;
mod images;
mod official;
mod provider;
mod store;
pub mod vault;

use std::sync::Arc;

use axum::{
    Router,
    body::Body,
    extract::{DefaultBodyLimit, State},
    http::{Request, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Json, Response},
    routing::{get, post},
};

pub use admin::create_admin_router;
pub use provider::{AihubProvider, Upstream};
pub use store::AihubStore;

use crate::anthropic::types::ErrorResponse;
use crate::anthropic::{access_log_middleware, cors_layer};
use crate::common::auth;
use handlers::{AihubState, count_tokens, get_models, post_chat_completions, post_messages, post_responses};

pub const DEFAULT_DB_FILE_NAME: &str = "aihub.sqlite3";
pub const ADMIN_UI_PATH: &str = "/admin/aihub";
const MAX_BODY_SIZE: usize = 50 * 1024 * 1024;

async fn auth_middleware(State(state): State<AihubState>, request: Request<Body>, next: Next) -> Response {
    auth::require_api_key(&state.api_key, request, next, || {
        (StatusCode::UNAUTHORIZED, Json(ErrorResponse::authentication_error())).into_response()
    })
    .await
}

/// `/v1` 业务路由，客户端鉴权与 Kiro 共用同一个 apiKey
pub fn create_router(api_key: impl Into<String>, provider: Arc<AihubProvider>) -> Router {
    let state = AihubState { api_key: api_key.into(), provider };
    let v1 = Router::new()
        .route("/models", get(get_models))
        .route("/messages", post(post_messages))
        .route("/messages/count_tokens", post(count_tokens))
        .route("/chat/completions", post(post_chat_completions))
        .route("/responses", post(post_responses))
        .layer(middleware::from_fn_with_state(state.clone(), auth_middleware));
    Router::new()
        .nest("/v1", v1)
        .layer(middleware::from_fn(access_log_middleware))
        .layer(cors_layer())
        .layer(DefaultBodyLimit::max(MAX_BODY_SIZE))
        .with_state(state)
}

/// 独立监听：业务接口 + 管理接口 + 管理页面
pub fn create_service_router(api_key: &str, admin_key: Option<&str>, provider: Arc<AihubProvider>) -> Router {
    let app = create_router(api_key, provider.clone());
    match admin_key.filter(|key| !key.trim().is_empty()) {
        Some(key) => app
            .nest("/api/admin/service", admin::create_service_info_router(key, provider.clone()))
            .nest("/api/admin/aihub", create_admin_router(key, provider))
            .route("/admin/", get(|| async { axum::response::Redirect::temporary(ADMIN_UI_PATH) }))
            .nest("/admin", crate::admin_ui::create_admin_ui_router_redirecting_to(ADMIN_UI_PATH)),
        None => app,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderMap;
    use serde_json::{Value, json};

    const INTERNAL_MODEL: &str = "team/private-chat:canary";
    const REPORTED_MODEL: &str = "upstream/private-chat-2026";
    const INTERNAL_CONTEXT: i64 = 32_768;

    /// 假 AIHub：按请求里的 Key 决定行为，记录收到的模型名
    async fn fake_aihub() -> (String, tokio::task::JoinHandle<()>, Arc<parking_lot::Mutex<Vec<String>>>) {
        let seen: Arc<parking_lot::Mutex<Vec<String>>> = Arc::default();
        let log = seen.clone();
        let chat = move |headers: HeaderMap, Json(body): Json<Value>| {
            let log = log.clone();
            async move {
                let key = headers["authorization"].to_str().unwrap().trim_start_matches("Bearer ").to_string();
                log.lock().push(format!("{key}:{}", body["model"].as_str().unwrap()));
                if key == "sk-budget-0000" {
                    return Json(json!({"error":true,"code":"COST_ERROR","message":"今日预算使用超额"})).into_response();
                }
                if body["model"] == "bad-model" {
                    return Json(json!({"error":true,"code":"INVALID_ARGUMENT","message":"Unknown model"})).into_response();
                }
                if body["model"] == INTERNAL_MODEL {
                    if body["messages"][0]["content"] == "Reply OK." {
                        assert_eq!(body["max_tokens"], 16);
                        assert_eq!(body["stream"], false);
                    }
                    return Json(json!({"model":REPORTED_MODEL,
                        "choices":[{"message":{"content":"ok"}}],
                        "usage":{"prompt_tokens":6,"completion_tokens":2}})).into_response();
                }
                if body["stream"] == true {
                    assert!(body.get("stream_options").is_none(), "代理不主动要求用量数据");
                    let sse = "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n\
                               data: {\"choices\":[],\"usage\":{\"prompt_tokens\":1000000,\"completion_tokens\":1000000}}\n\ndata: [DONE]\n\n";
                    return ([("content-type", "text/event-stream")], sse).into_response();
                }
                Json(json!({"choices":[{"message":{"content":"ok"}}],
                    "usage":{"prompt_tokens":1000000,"completion_tokens":0}})).into_response()
            }
        };
        let messages = |headers: HeaderMap, Json(body): Json<Value>| async move {
            assert_eq!(headers["x-api-key"], "sk-good-1111");
            assert_eq!(headers["anthropic-version"], "2023-06-01");
            if body["model"] == INTERNAL_MODEL {
                assert_eq!(body["max_tokens"], 16);
                return Json(json!({"model":REPORTED_MODEL,"context_length":INTERNAL_CONTEXT,
                    "content":[{"type":"text","text":"OK"}],
                    "usage":{"input_tokens":6,"output_tokens":2}})).into_response();
            }
            let sse = format!("event: message_start\ndata: {{\"type\":\"message_start\",\"message\":{{\"model\":{},\"usage\":{{\"input_tokens\":1000000,\"output_tokens\":1}}}}}}\n\n\
                event: message_delta\ndata: {{\"type\":\"message_delta\",\"usage\":{{\"output_tokens\":1000000}}}}\n\n\
                event: message_stop\ndata: {{\"type\":\"message_stop\"}}\n\n", body["model"]);
            ([("content-type", "text/event-stream")], sse).into_response()
        };
        let list_models = |headers: HeaderMap| async move {
            assert_eq!(headers["authorization"], "Bearer sk-good-1111");
            Json(json!({"object":"list","data":[
                {"id": INTERNAL_MODEL, "max_input_tokens": INTERNAL_CONTEXT, "currency": "USD", "chargingMethod": "TOKEN", "inputPrice": 3, "outputPrice": 15},
                {"id": "public/other", "max_input_tokens": 1000000}
            ]}))
        };
        let app = Router::new()
            .route("/v1/models", get(list_models))
            .route("/v1/chat/completions", post(chat))
            .route("/v1/messages", post(messages));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        (url, tokio::spawn(async move { axum::serve(listener, app).await.unwrap() }), seen)
    }

    fn catalog() -> store::CatalogCache {
        let model = json!({"modelName":"qwen-plus","alias":"alibaba/qwen-plus","modelType":"LLM","channel":"QWEN",
            "inputPrice":1.0,"outputPrice":2.0});
        let other = json!({"modelName":"wan-video","alias":"alibaba/wan-video","modelType":"VIDEO","channel":"QWEN"});
        store::CatalogCache { fetched_ms: crate::kiro::account_store::now_ms(),
            models: vec![serde_json::from_value(model).unwrap(), serde_json::from_value(other).unwrap()] }
    }

    #[tokio::test]
    async fn forwards_rotates_keys_and_records_request_status() {
        let directory = std::env::temp_dir().join(format!("aihub-routes-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let store = Arc::new(AihubStore::open_or_create(&directory.join(DEFAULT_DB_FILE_NAME), Arc::new(vault::MemoryVault::default())).unwrap());
        store.set_catalog_cache(&catalog()).unwrap();
        let (fake_url, fake, seen) = fake_aihub().await;
        // 第一个地址连不上（端口 1 无人监听），应切到第二个
        let upstreams = vec![
            Upstream { label: "内网".into(), base_url: "http://127.0.0.1:1".into() },
            Upstream { label: "外网".into(), base_url: fake_url },
        ];
        let provider = Arc::new(AihubProvider::with_upstreams(store.clone(), upstreams).unwrap());
        let app = create_service_router("test-api-key", Some("test-admin-key"), provider.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let client = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build().unwrap();
        let admin = |path: &str| format!("{url}/api/admin/aihub{path}");

        // 鉴权与服务身份
        assert_eq!(client.get(admin("/keys")).send().await.unwrap().status(), 401);
        let info: Value = client.get(format!("{url}/api/admin/service/info")).header("x-api-key", "test-admin-key")
            .send().await.unwrap().json().await.unwrap();
        assert_eq!(info["service"], "aihub");
        assert_eq!(client.get(format!("{url}/v1/models")).send().await.unwrap().status(), 401);

        // 没有 Key：503
        let chat_body = json!({"model":"qwen-plus","messages":[{"role":"user","content":"hi"}]});
        let r = client.post(format!("{url}/v1/chat/completions")).bearer_auth("test-api-key").json(&chat_body).send().await.unwrap();
        assert_eq!(r.status(), 503);

        // 添加两个 Key：第一个预算超额，应自动切到第二个
        for key in ["sk-budget-0000", "sk-good-1111"] {
            let r = client.post(admin("/keys")).header("x-api-key", "test-admin-key").json(&json!({"key": key})).send().await.unwrap();
            assert_eq!(r.status(), 200);
        }
        let dup = client.post(admin("/keys")).header("x-api-key", "test-admin-key").json(&json!({"key":"sk-good-1111"})).send().await.unwrap();
        assert_eq!(dup.status(), 400);

        // 只有文本模型进目录；设别名后用别名请求会换成调用名
        let models: Value = client.get(admin("/models")).header("x-api-key", "test-admin-key").send().await.unwrap().json().await.unwrap();
        assert_eq!(models["models"].as_array().unwrap().len(), 1);
        let r = client.put(admin("/models/overrides")).header("x-api-key", "test-admin-key")
            .json(&json!({"overrides":{"qwen-plus":{"alias":"my-qwen","contextWindow":131072}}})).send().await.unwrap();
        assert_eq!(r.status(), 200);
        let public: Value = client.get(format!("{url}/v1/models")).bearer_auth("test-api-key").send().await.unwrap().json().await.unwrap();
        assert_eq!(public["data"][0]["id"], "my-qwen");
        assert_eq!(public["data"][0]["context_window"], 131072);

        let r = client.post(format!("{url}/v1/chat/completions")).bearer_auth("test-api-key")
            .json(&json!({"model":"my-qwen","messages":[{"role":"user","content":"hi"}]})).send().await.unwrap();
        assert_eq!(r.status(), 200);
        assert_eq!(r.json::<Value>().await.unwrap()["choices"][0]["message"]["content"], "ok");
        assert_eq!(*seen.lock(), ["sk-budget-0000:qwen-plus", "sk-good-1111:qwen-plus"]);

        // 预算超额的 Key 进入冷却，下一次直接用第二个
        let r = client.post(format!("{url}/v1/chat/completions")).bearer_auth("test-api-key")
            .json(&json!({"model":"qwen-plus","stream":true,"messages":[{"role":"user","content":"hi"}]})).send().await.unwrap();
        assert_eq!(r.status(), 200);
        assert!(r.text().await.unwrap().contains("[DONE]"));
        assert_eq!(seen.lock().len(), 3);

        // 业务层参数错误（HTTP 200）转成真正的 400，不换 Key
        let r = client.post(format!("{url}/v1/chat/completions")).bearer_auth("test-api-key")
            .json(&json!({"model":"bad-model","messages":[{"role":"user","content":"hi"}]})).send().await.unwrap();
        assert_eq!(r.status(), 400);
        assert!(r.json::<Value>().await.unwrap()["error"]["message"].as_str().unwrap().contains("Unknown model"));

        // Anthropic 流式：上游的事件与用量原样透传给客户端
        let r = client.post(format!("{url}/v1/messages")).header("x-api-key", "test-api-key")
            .json(&json!({"model":"qwen-plus","max_tokens":10,"stream":true,"messages":[{"role":"user","content":"hi"}]}))
            .send().await.unwrap();
        assert_eq!(r.status(), 200);
        let stream = r.text().await.unwrap();
        assert!(stream.contains("message_stop"));
        assert!(stream.contains("\"output_tokens\":1000000"));

        // 请求状态在阻塞线程里异步落库，等一下再查
        let mut keys = Value::Null;
        for _ in 0..50 {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            keys = client.get(admin("/keys")).header("x-api-key", "test-admin-key").send().await.unwrap().json().await.unwrap();
            if keys["keys"][1]["successCount"] == 3 { break }
        }
        let budget = &keys["keys"][0];
        let good = &keys["keys"][1];
        assert_eq!(budget["failureCount"], 1);
        assert!(budget["cooldownUntilMs"].as_i64().is_some());
        assert!(budget["lastError"].as_str().unwrap().contains("COST_ERROR"));
        assert_eq!(good["successCount"], 3);
        assert!(good["officialCredits"].is_null());
        assert!(good["limitUsed"].is_null());
        for field in ["usage", "consumedUsd", "estimatedUsd", "unpricedCount"] {
            assert!(good.get(field).is_none(), "Key 摘要仍返回本地统计字段 {field}");
        }
        let good_id = good["id"].as_i64().unwrap();
        let reset = || client.post(admin(&format!("/keys/{good_id}/limit/reset"))).header("x-api-key", "test-admin-key");
        assert_eq!(reset().send().await.unwrap().status(), 400);
        store.apply_official(good_id, 2.5, crate::kiro::account_store::now_ms()).unwrap();
        let view: Value = reset().send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
        assert_eq!(view["officialCredits"], 2.5);
        assert_eq!(view["limitUsed"], 0.0);

        // 解除冷却
        let id = budget["id"].as_i64().unwrap();
        let v: Value = client.post(admin(&format!("/keys/{id}/cooldown/clear"))).header("x-api-key", "test-admin-key")
            .send().await.unwrap().json().await.unwrap();
        assert!(v["cooldownUntilMs"].is_null());

        // 管理页面
        assert_eq!(client.get(format!("{url}/admin")).send().await.unwrap().headers()["location"], ADMIN_UI_PATH);
        for route in ["/api/admin/credentials", "/api/admin/qoder/accounts"] {
            assert_eq!(client.get(format!("{url}{route}")).send().await.unwrap().status(), 404);
        }

        server.abort();
        fake.abort();
        let trash = std::path::PathBuf::from(std::env::var_os("HOME").unwrap()).join(".Trash");
        std::fs::create_dir_all(&trash).unwrap();
        std::fs::rename(&directory, trash.join(directory.file_name().unwrap())).unwrap();
    }

    #[tokio::test]
    async fn custom_models_can_be_tested_and_published_without_estimating_usage() {
        let directory = std::env::temp_dir().join(format!("aihub-custom-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let db = directory.join(DEFAULT_DB_FILE_NAME);
        let vault = Arc::new(vault::MemoryVault::default());
        let store = Arc::new(AihubStore::open_or_create(&db, vault.clone()).unwrap());
        store.set_catalog_cache(&catalog()).unwrap();
        let (fake_url, fake, seen) = fake_aihub().await;
        let provider = Arc::new(AihubProvider::with_upstreams(store.clone(), vec![
            Upstream { label: "测试".into(), base_url: fake_url },
        ]).unwrap());
        let app = create_service_router("test-api-key", Some("test-admin-key"), provider.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let admin = |method, path: &str| client.request(method, format!("{url}/api/admin/aihub{path}"))
            .header("x-api-key", "test-admin-key");
        let model_body = json!({"modelName": INTERNAL_MODEL});
        let custom_entry = |view: &Value| view["models"].as_array().unwrap().iter()
            .find(|m| m["modelName"] == INTERNAL_MODEL).unwrap().clone();
        let public_models = || client.get(format!("{url}/v1/models")).bearer_auth("test-api-key");

        assert_eq!(client.post(format!("{url}/api/admin/aihub/models/custom"))
            .bearer_auth("test-api-key").json(&model_body).send().await.unwrap().status(), 401);
        for model in ["alibaba/qwen-plus", "contains a space"] {
            assert_eq!(admin(reqwest::Method::POST, "/models/custom").json(&json!({"modelName": model}))
                .send().await.unwrap().status(), 400);
        }
        let added: Value = admin(reqwest::Method::POST, "/models/custom").json(&model_body)
            .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
        let entry = custom_entry(&added);
        assert_eq!(entry["custom"], true);
        assert_eq!(entry["enabled"], false);
        assert!(entry["test"]["error"].as_str().unwrap().contains("没有可用的 AIHub Key"));
        assert!(seen.lock().is_empty());
        assert_eq!(admin(reqwest::Method::POST, "/models/custom").json(&model_body)
            .send().await.unwrap().status(), 400);
        let public: Value = public_models().send().await.unwrap().json().await.unwrap();
        assert_eq!(public["data"].as_array().unwrap().len(), 1);

        let key_id = store.add("sk-good-1111", None).unwrap().unwrap();
        let metadata: Value = admin(reqwest::Method::POST, "/models/custom/metadata").json(&model_body)
            .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
        assert!(seen.lock().is_empty(), "只查询模型资料时不发推理请求");
        assert_eq!(custom_entry(&metadata)["contextWindow"], INTERNAL_CONTEXT);
        assert_eq!(custom_entry(&metadata)["hasUpstreamPrice"], true);
        assert_eq!(custom_entry(&metadata)["inputPrice"], 3.0);
        assert_eq!(custom_entry(&metadata)["outputPrice"], 15.0);

        let tested: Value = admin(reqwest::Method::POST, "/models/custom/test").json(&model_body)
            .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
        let entry = custom_entry(&tested);
        assert_eq!(entry["test"]["info"]["returnedModel"], REPORTED_MODEL);
        assert_eq!(entry["test"]["info"]["usage"]["input"], 6);
        let first = store.get(key_id).unwrap().unwrap();
        assert_eq!(first.success_count, 1);
        assert_eq!(first.official_credits, None);
        assert_eq!(seen.lock().len(), 1);

        let settings = json!({"overrides":{(INTERNAL_MODEL):{"alias":"my-private"}}});
        admin(reqwest::Method::PUT, "/models/overrides").json(&settings)
            .send().await.unwrap().error_for_status().unwrap();
        admin(reqwest::Method::PUT, "/models").json(&json!({"enabledModelIds":[INTERNAL_MODEL]}))
            .send().await.unwrap().error_for_status().unwrap();
        let public: Value = public_models().send().await.unwrap().json().await.unwrap();
        assert_eq!(public["data"].as_array().unwrap().len(), 1);
        assert_eq!(public["data"][0]["id"], "my-private");
        assert_eq!(public["data"][0]["context_window"], INTERNAL_CONTEXT);

        store.apply_official(key_id, 0.25, crate::kiro::account_store::now_ms()).unwrap();
        let retested: Value = admin(reqwest::Method::POST, "/models/custom/test")
            .json(&json!({"modelName": INTERNAL_MODEL,"protocol":"anthropic"}))
            .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
        assert_eq!(custom_entry(&retested)["test"]["protocol"], "anthropic");
        let keys: Value = admin(reqwest::Method::GET, "/keys").send().await.unwrap().json().await.unwrap();
        let key = &keys["keys"][0];
        assert_eq!(key["officialCredits"], 0.25);
        assert_eq!(key["limitUsed"], 0.25);
        assert_eq!(key["successCount"], 2);
        assert_eq!(provider.resolve_model("my-private"), INTERNAL_MODEL);
        let reopened = AihubStore::open_or_create(&db, vault).unwrap();
        let saved = reopened.custom_models().unwrap();
        assert_eq!(saved[INTERNAL_MODEL].as_ref().unwrap().info.as_ref().unwrap().context_window, Some(INTERNAL_CONTEXT));
        drop(reopened);

        admin(reqwest::Method::DELETE, "/models/custom").json(&model_body)
            .send().await.unwrap().error_for_status().unwrap();
        assert!(!store.has_custom_model(INTERNAL_MODEL).unwrap());
        assert_eq!(provider.resolve_model("my-private"), "my-private");
        assert!(store.enabled_model_ids().unwrap().unwrap().is_empty());
        assert_eq!(store.get(key_id).unwrap().unwrap().official_credits, Some(0.25));

        server.abort();
        fake.abort();
        let _ = server.await;
        let _ = fake.await;
        drop(provider);
        drop(store);
        let trash = std::path::PathBuf::from(std::env::var_os("HOME").unwrap()).join(".Trash");
        std::fs::create_dir_all(&trash).unwrap();
        std::fs::rename(&directory, trash.join(directory.file_name().unwrap())).unwrap();
    }
}
