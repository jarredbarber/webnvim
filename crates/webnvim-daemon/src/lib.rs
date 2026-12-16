pub mod image_service;
pub mod lua_runtime;
pub mod path_guard;
pub mod rpc_bridge;
pub mod session;
pub mod settings;

use std::path::PathBuf;
use std::sync::Arc;

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State, WebSocketUpgrade};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde_json::json;
use tower_http::services::{ServeDir, ServeFile};
use webnvim_protocol::{
    CreateSessionRequest, HEALTH_ROUTE, IMAGES_ROUTE, SESSION_ROUTE, SESSIONS_ROUTE,
    SETTINGS_ROUTE, ServerSettings, UpdateSessionRequest, WS_ROUTE, WS_SESSION_ROUTE,
};

use crate::image_service::{ImageCache, get_image_handler};
use crate::rpc_bridge::{HeartbeatConfig, bridge_websocket_with_guard};
use crate::session::{NvimSessionConfig, ReaperConfig, SessionError, SessionManager};
use crate::settings::{SettingsError, SettingsStore};

#[derive(Clone)]
pub struct AppState {
    pub sessions: Arc<SessionManager>,
    pub settings: Arc<SettingsStore>,
    pub image_cache: Arc<ImageCache>,
    pub static_dir: Option<PathBuf>,
    pub heartbeat: HeartbeatConfig,
}

impl AppState {
    pub async fn new(
        nvim_config: NvimSessionConfig,
        static_dir: Option<PathBuf>,
        settings: Arc<SettingsStore>,
    ) -> anyhow::Result<Self> {
        Self::new_with_reaper(nvim_config, static_dir, settings, ReaperConfig::default()).await
    }

    pub async fn new_with_reaper(
        nvim_config: NvimSessionConfig,
        static_dir: Option<PathBuf>,
        settings: Arc<SettingsStore>,
        reaper: ReaperConfig,
    ) -> anyhow::Result<Self> {
        let sessions =
            SessionManager::new_with_default(&nvim_config, Arc::clone(&settings), reaper).await?;
        Ok(Self {
            sessions,
            settings,
            image_cache: Arc::new(ImageCache::default()),
            static_dir,
            heartbeat: HeartbeatConfig::default(),
        })
    }

    pub fn with_heartbeat(mut self, heartbeat: HeartbeatConfig) -> Self {
        self.heartbeat = heartbeat;
        self
    }
}

pub fn build_router(state: AppState) -> Router {
    let mut router = Router::new()
        .route(WS_ROUTE, get(ws_default_handler))
        .route(WS_SESSION_ROUTE, get(ws_session_handler))
        .route(HEALTH_ROUTE, get(health_handler))
        .route(IMAGES_ROUTE, get(get_image_handler))
        .route(
            SESSIONS_ROUTE,
            get(list_sessions_handler).post(create_session_handler),
        )
        .route(
            SESSION_ROUTE,
            get(get_session_handler)
                .patch(update_session_handler)
                .delete(delete_session_handler),
        )
        .route(
            SETTINGS_ROUTE,
            get(get_settings_handler).put(put_settings_handler),
        );

    if let Some(dir) = resolve_static_dir(state.static_dir.as_ref()) {
        let manifest_path = dir.join("manifest.webmanifest");
        let icons_dir = dir.join("icons");
        let index_file = dir.join("index.html");
        let serve = ServeDir::new(&dir).fallback(ServeFile::new(index_file));
        router = router
            .route(
                "/manifest.webmanifest",
                get(move || serve_manifest_file(manifest_path.clone())),
            )
            .nest_service("/icons", ServeDir::new(icons_dir))
            .fallback_service(serve);
    } else {
        router = router.fallback(missing_static_handler);
    }

    router.with_state(state)
}

fn resolve_static_dir(configured: Option<&PathBuf>) -> Option<PathBuf> {
    if let Some(dir) = configured {
        if dir.exists() {
            return Some(dir.clone());
        }
        return None;
    }
    let default_dist = PathBuf::from("web/dist");
    if default_dist.exists() {
        Some(default_dist)
    } else {
        None
    }
}

fn json_error(status: StatusCode, message: impl Into<String>) -> Response {
    (status, Json(json!({ "error": message.into() }))).into_response()
}

fn extract_json<T>(payload: Result<Json<T>, JsonRejection>) -> Result<T, Response> {
    match payload {
        Ok(Json(value)) => Ok(value),
        Err(rejection) => Err(json_error(StatusCode::BAD_REQUEST, rejection.body_text())),
    }
}

fn session_error_response(err: SessionError) -> Response {
    match err {
        SessionError::NotFound(msg) => json_error(StatusCode::NOT_FOUND, msg),
        SessionError::Validation(msg) => json_error(StatusCode::BAD_REQUEST, msg),
        SessionError::Internal(err) => {
            json_error(StatusCode::INTERNAL_SERVER_ERROR, err.to_string())
        }
    }
}

async fn ws_default_handler(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
) -> Response {
    let Some(attach_guard) = state.sessions.reserve_default_attach().await else {
        return json_error(StatusCode::NOT_FOUND, "default session not found");
    };
    let heartbeat = state.heartbeat;
    ws.on_upgrade(move |socket| bridge_websocket_with_guard(socket, attach_guard, heartbeat))
        .into_response()
}

async fn ws_session_handler(
    ws: WebSocketUpgrade,
    Path(id): Path<String>,
    State(state): State<AppState>,
) -> Response {
    let Some(attach_guard) = state.sessions.reserve_attach(&id).await else {
        return json_error(StatusCode::NOT_FOUND, format!("unknown session: {id}"));
    };
    let heartbeat = state.heartbeat;
    ws.on_upgrade(move |socket| bridge_websocket_with_guard(socket, attach_guard, heartbeat))
        .into_response()
}

async fn health_handler(State(state): State<AppState>) -> impl IntoResponse {
    let session = state.sessions.default_session().await;
    Json(json!({
        "status": "ok",
        "nvim_pid": session.as_ref().map(|s| s.pid),
        "session_id": session.as_ref().map(|s| s.id.as_str()),
    }))
}

async fn list_sessions_handler(State(state): State<AppState>) -> impl IntoResponse {
    Json(state.sessions.list_sessions().await)
}

async fn get_session_handler(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Response {
    match state.sessions.get_session_info(&id).await {
        Ok(info) => (StatusCode::OK, Json(info)).into_response(),
        Err(err) => session_error_response(err),
    }
}

async fn create_session_handler(
    State(state): State<AppState>,
    payload: Result<Json<CreateSessionRequest>, JsonRejection>,
) -> Response {
    let req = match extract_json(payload) {
        Ok(v) => v,
        Err(resp) => return resp,
    };

    match state.sessions.create_session(req).await {
        Ok(created) => (StatusCode::CREATED, Json(created)).into_response(),
        Err(err) => session_error_response(err),
    }
}

async fn update_session_handler(
    State(state): State<AppState>,
    Path(id): Path<String>,
    payload: Result<Json<UpdateSessionRequest>, JsonRejection>,
) -> Response {
    let req = match extract_json(payload) {
        Ok(v) => v,
        Err(resp) => return resp,
    };

    match state.sessions.update_session(&id, req).await {
        Ok(updated) => (StatusCode::OK, Json(updated)).into_response(),
        Err(err) => session_error_response(err),
    }
}

async fn delete_session_handler(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Response {
    match state.sessions.delete_session(&id).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => session_error_response(err),
    }
}

async fn get_settings_handler(State(state): State<AppState>) -> impl IntoResponse {
    Json(state.settings.get().await)
}

async fn put_settings_handler(
    State(state): State<AppState>,
    payload: Result<Json<ServerSettings>, JsonRejection>,
) -> Response {
    let incoming = match extract_json(payload) {
        Ok(v) => v,
        Err(resp) => return resp,
    };

    match state.settings.update(incoming).await {
        Ok(saved) => (StatusCode::OK, Json(saved)).into_response(),
        Err(SettingsError::Validation(msg)) => json_error(StatusCode::BAD_REQUEST, msg),
        Err(SettingsError::Io(err)) => {
            json_error(StatusCode::INTERNAL_SERVER_ERROR, err.to_string())
        }
    }
}

async fn serve_manifest_file(path: PathBuf) -> Response {
    match tokio::fs::read(&path).await {
        Ok(bytes) => (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "application/manifest+json")],
            bytes,
        )
            .into_response(),
        Err(_) => (StatusCode::NOT_FOUND, "manifest.webmanifest not found").into_response(),
    }
}

async fn missing_static_handler() -> impl IntoResponse {
    (
        StatusCode::NOT_FOUND,
        "webnvim frontend assets not found; pass --static-dir <path> or build web/dist",
    )
}
