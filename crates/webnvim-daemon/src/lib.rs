pub mod lua_runtime;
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
    HEALTH_ROUTE, SESSIONS_ROUTE, SETTINGS_ROUTE, ServerSettings, WS_ROUTE, WS_SESSION_ROUTE,
};

use crate::rpc_bridge::{HeartbeatConfig, bridge_websocket_with_heartbeat};
use crate::session::{NvimSessionConfig, SessionManager};
use crate::settings::{SettingsError, SettingsStore};

#[derive(Clone)]
pub struct AppState {
    pub sessions: Arc<SessionManager>,
    pub settings: Arc<SettingsStore>,
    pub static_dir: Option<PathBuf>,
    pub heartbeat: HeartbeatConfig,
}

impl AppState {
    pub async fn new(
        nvim_config: NvimSessionConfig,
        static_dir: Option<PathBuf>,
        settings: Arc<SettingsStore>,
    ) -> anyhow::Result<Self> {
        let sessions = SessionManager::new_single(&nvim_config).await?;
        Ok(Self {
            sessions: Arc::new(sessions),
            settings,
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
        .route(SESSIONS_ROUTE, get(sessions_handler))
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

async fn ws_default_handler(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
) -> impl IntoResponse {
    let session = state.sessions.default_session();
    let heartbeat = state.heartbeat;
    ws.on_upgrade(move |socket| bridge_websocket_with_heartbeat(socket, session, heartbeat))
}

async fn ws_session_handler(
    ws: WebSocketUpgrade,
    Path(id): Path<String>,
    State(state): State<AppState>,
) -> Response {
    let Some(session) = state.sessions.get_session(&id) else {
        return (StatusCode::NOT_FOUND, format!("unknown session: {id}")).into_response();
    };
    let heartbeat = state.heartbeat;
    ws.on_upgrade(move |socket| bridge_websocket_with_heartbeat(socket, session, heartbeat))
        .into_response()
}

async fn health_handler(State(state): State<AppState>) -> impl IntoResponse {
    let session = state.sessions.default_session();
    Json(json!({
        "status": "ok",
        "nvim_pid": session.pid,
        "session_id": session.id,
    }))
}

async fn sessions_handler(State(state): State<AppState>) -> impl IntoResponse {
    Json(state.sessions.list_sessions())
}

async fn get_settings_handler(State(state): State<AppState>) -> impl IntoResponse {
    Json(state.settings.get().await)
}

async fn put_settings_handler(
    State(state): State<AppState>,
    payload: Result<Json<ServerSettings>, JsonRejection>,
) -> Response {
    let Json(incoming) = match payload {
        Ok(json) => json,
        Err(rejection) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": rejection.body_text() })),
            )
                .into_response();
        }
    };

    match state.settings.update(incoming).await {
        Ok(saved) => (StatusCode::OK, Json(saved)).into_response(),
        Err(SettingsError::Validation(msg)) => {
            (StatusCode::BAD_REQUEST, Json(json!({ "error": msg }))).into_response()
        }
        Err(SettingsError::Io(err)) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": err.to_string() })),
        )
            .into_response(),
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
