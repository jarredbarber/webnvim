use std::path::{Path, PathBuf};

use axum::body::Body;
use axum::extract::{DefaultBodyLimit, Query, Request, State};
use axum::http::{StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post, put};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tower_http::compression::CompressionLayer;
use tower_http::decompression::RequestDecompressionLayer;
use webnvim_protocol::{
    FS_CHMOD_ROUTE, FS_MKDIR_ROUTE, FS_MKNOD_ROUTE, FS_PREFETCH_ROUTE, FS_READ_ROUTE,
    FS_READDIR_ROUTE, FS_READLINK_ROUTE, FS_RENAME_ROUTE, FS_REVALIDATE_ROUTE, FS_RMDIR_ROUTE,
    FS_STAT_ROUTE, FS_SYMLINK_ROUTE, FS_TRUNCATE_ROUTE, FS_UNLINK_ROUTE, FS_UTIME_ROUTE, FS_WRITE_ROUTE,
};
use webnvim_system::{HostFsStat, HostFsClaim, HostFsError};

use crate::AppState;
use crate::ws::validate_request_origin;

#[derive(Debug, Deserialize)]
struct PathQuery {
    path: String,
    #[serde(default = "default_follow")]
    follow: Option<u8>,
    /// `stat` only: also report whether no entry exists at `path` plus this suffix.
    #[serde(default)]
    sibling: Option<String>,
}

const fn default_follow() -> Option<u8> {
    Some(1)
}

#[derive(Debug, Deserialize)]
struct ReadQuery {
    path: String,
    #[serde(default)]
    offset: u64,
    #[serde(default)]
    length: Option<usize>,
}

#[derive(Debug, Deserialize)]
struct WriteQuery {
    path: String,
    #[serde(default)]
    created: Option<u8>,
    #[serde(default)]
    append: Option<u8>,
    #[serde(default)]
    backup: Option<String>,
    #[serde(default)]
    expect_mtime_ms: Option<i64>,
}

#[derive(Debug, Deserialize)]
struct TruncateBody {
    path: String,
    size: u64,
}

#[derive(Debug, Deserialize)]
struct ModeBody {
    path: String,
    #[serde(default)]
    mode: Option<u32>,
    #[serde(default)]
    follow: Option<bool>,
}

#[derive(Debug, Deserialize)]
struct UtimeBody {
    path: String,
    #[serde(default)]
    atime_ms: Option<i64>,
    #[serde(default)]
    mtime_ms: Option<i64>,
}

#[derive(Debug, Deserialize)]
struct RenameBody {
    old_path: String,
    new_path: String,
    #[serde(default)]
    no_replace: bool,
}

#[derive(Debug, Deserialize)]
struct SymlinkBody {
    target: String,
    link_path: String,
}

#[derive(Debug, Deserialize)]
struct PrefetchBody {
    paths: Vec<String>,
}

/// A claim is about 300 bytes, and a session can cache some tens of thousands of paths.
const MAX_REVALIDATE_BYTES: usize = 64 * 1024 * 1024;

#[derive(Debug, Deserialize)]
struct RevalidateBody {
    claims: Vec<HostFsClaim>,
}

fn errno_status(errno: &str) -> StatusCode {
    match errno {
        "ENOENT" => StatusCode::NOT_FOUND,
        "EACCES" | "EPERM" | "EROFS" => StatusCode::FORBIDDEN,
        "EEXIST" | "ENOTEMPTY" | "EBUSY" | "ESTALE" => StatusCode::CONFLICT,
        "EFBIG" => StatusCode::PAYLOAD_TOO_LARGE,
        "ENOSPC" => StatusCode::INSUFFICIENT_STORAGE,
        "EINVAL" | "EISDIR" | "ENOTDIR" | "EXDEV" | "ELOOP" | "ENAMETOOLONG" => {
            StatusCode::BAD_REQUEST
        }
        "ENOSYS" => StatusCode::NOT_IMPLEMENTED,
        _ => StatusCode::INTERNAL_SERVER_ERROR,
    }
}

fn fs_err_response(err: HostFsError) -> Response {
    let status = errno_status(err.errno);
    (
        status,
        Json(json!({
            "errno": err.errno,
            "error": err.message,
        })),
    )
        .into_response()
}

async fn require_allowed_origin(
    State(state): State<AppState>,
    req: Request,
    next: Next,
) -> Response {
    if let Err(status) = validate_request_origin(req.headers(), &state.config.allowed_origins) {
        return (
            status,
            Json(json!({
                "errno": "EACCES",
                "error": "origin not allowed",
            })),
        )
            .into_response();
    }
    next.run(req).await
}

pub(crate) fn fs_router(state: AppState) -> Router<AppState> {
    Router::new()
        .route(FS_STAT_ROUTE, get(stat_handler).layer(CompressionLayer::new()))
        .route(
            FS_READDIR_ROUTE,
            get(readdir_handler).layer(CompressionLayer::new()),
        )
        .route(FS_READ_ROUTE, get(read_handler).layer(CompressionLayer::new()))
        .route(
            FS_WRITE_ROUTE,
            put(write_handler).layer(DefaultBodyLimit::disable()),
        )
        .route(FS_TRUNCATE_ROUTE, post(truncate_handler))
        .route(FS_MKDIR_ROUTE, post(mkdir_handler))
        .route(FS_MKNOD_ROUTE, post(mknod_handler))
        .route(FS_CHMOD_ROUTE, post(chmod_handler))
        .route(FS_UTIME_ROUTE, post(utime_handler))
        .route(FS_UNLINK_ROUTE, delete(unlink_handler))
        .route(FS_RMDIR_ROUTE, delete(rmdir_handler))
        .route(FS_RENAME_ROUTE, post(rename_handler))
        .route(FS_READLINK_ROUTE, get(readlink_handler))
        .route(FS_SYMLINK_ROUTE, post(symlink_handler))
        .route(
            FS_PREFETCH_ROUTE,
            post(prefetch_handler).layer(CompressionLayer::new()),
        )
        .route(
            FS_REVALIDATE_ROUTE,
            post(revalidate_handler)
                .layer::<_, std::convert::Infallible>(DefaultBodyLimit::max(MAX_REVALIDATE_BYTES))
                .layer::<_, std::convert::Infallible>(RequestDecompressionLayer::new())
                .layer(CompressionLayer::new()),
        )
        .layer(middleware::from_fn_with_state(state, require_allowed_origin))
}

async fn run_fs_blocking<T, F>(f: F) -> Result<T, HostFsError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, HostFsError> + Send + 'static,
{
    match tokio::task::spawn_blocking(f).await {
        Ok(res) => res,
        Err(err) => Err(HostFsError::new(
            "EIO",
            format!("filesystem worker failed: {err}"),
        )),
    }
}

#[derive(Serialize)]
struct StatReply {
    #[serde(flatten)]
    stat: HostFsStat,
    /// `free` or `absent` (it cannot be created). Left out when it exists or was not asked for.
    #[serde(skip_serializing_if = "Option::is_none")]
    sibling: Option<&'static str>,
}

async fn stat_handler(State(state): State<AppState>, Query(q): Query<PathQuery>) -> Response {
    let fs = state.host_fs.clone();
    let follow = q.follow.unwrap_or(1) != 0;
    let sibling = q
        .sibling
        .map(|suffix| PathBuf::from(format!("{}{suffix}", q.path)));
    let path = PathBuf::from(q.path);
    let res = run_fs_blocking(move || {
        let sibling = sibling
            .and_then(|p| fs.absent_entry_is_creatable(&p))
            .map(|creatable| if creatable { "free" } else { "absent" });
        let stat = fs.stat(&path, follow).map_err(|err| {
            let siblings = (err.errno == "ENOENT")
                .then(|| fs.parent_listing(&path))
                .flatten();
            (err, siblings)
        });
        Ok(stat.map(|stat| StatReply { stat, sibling }))
    })
    .await;
    match res {
        Ok(Ok(reply)) => Json(reply).into_response(),
        // Module lookups probe many names in one directory. The listing answers the next ones.
        Ok(Err((err, Some(entries)))) => (
            errno_status(err.errno),
            Json(json!({
                "errno": err.errno,
                "error": err.message,
                "parent_dir": entries,
            })),
        )
            .into_response(),
        Ok(Err((err, None))) | Err(err) => fs_err_response(err),
    }
}

async fn readdir_handler(State(state): State<AppState>, Query(q): Query<PathQuery>) -> Response {
    let fs = state.host_fs.clone();
    let path = PathBuf::from(q.path);
    match run_fs_blocking(move || fs.readdir(&path)).await {
        Ok(entries) => Json(json!({ "entries": entries })).into_response(),
        Err(err) => fs_err_response(err),
    }
}

async fn read_handler(State(state): State<AppState>, Query(q): Query<ReadQuery>) -> Response {
    let fs = state.host_fs.clone();
    let path = PathBuf::from(q.path);
    match run_fs_blocking(move || fs.read(&path, q.offset, q.length)).await {
        Ok(bytes) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, "application/octet-stream"),
                (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            ],
            bytes,
        )
            .into_response(),
        Err(err) => fs_err_response(err),
    }
}

async fn write_handler(
    State(state): State<AppState>,
    Query(q): Query<WriteQuery>,
    body: Body,
) -> Response {
    let max_bytes = state.host_fs.max_file_bytes();
    let limit = usize::try_from(max_bytes)
        .unwrap_or(usize::MAX)
        .saturating_add(1);
    let bytes = match axum::body::to_bytes(body, limit).await {
        Ok(b) => b,
        Err(err) => {
            let msg = err.to_string();
            let errno = if msg.contains("length limit exceeded") {
                "EFBIG"
            } else {
                "EIO"
            };
            return fs_err_response(HostFsError::new(errno, msg));
        }
    };
    if u64::try_from(bytes.len()).unwrap_or(u64::MAX) > max_bytes {
        return fs_err_response(HostFsError::new("EFBIG", "write exceeds max_file_bytes"));
    }

    let fs = state.host_fs.clone();
    let path = PathBuf::from(q.path);
    let append = q.append.unwrap_or(0) != 0;
    let allow_readonly_created = q.created.unwrap_or(0) != 0;
    let expect_mtime_ms = q.expect_mtime_ms;
    if append && expect_mtime_ms.is_some() {
        return fs_err_response(HostFsError::new(
            "EINVAL",
            "expect_mtime_ms is not supported with append",
        ));
    }
    let res = run_fs_blocking(move || {
        if append {
            fs.append(&path, &bytes, allow_readonly_created)
        } else {
            let backup = q.backup.as_deref().map(Path::new);
            fs.write(&path, &bytes, allow_readonly_created, backup, expect_mtime_ms)
        }
    })
    .await;
    match res {
        Ok(res) => Json(res).into_response(),
        Err(err) => fs_err_response(err),
    }
}

async fn truncate_handler(
    State(state): State<AppState>,
    Json(body): Json<TruncateBody>,
) -> Response {
    let fs = state.host_fs.clone();
    let path = PathBuf::from(body.path);
    match run_fs_blocking(move || fs.truncate(&path, body.size)).await {
        Ok(stat) => Json(stat).into_response(),
        Err(err) => fs_err_response(err),
    }
}

async fn mkdir_handler(State(state): State<AppState>, Json(body): Json<ModeBody>) -> Response {
    let fs = state.host_fs.clone();
    let path = PathBuf::from(body.path);
    match run_fs_blocking(move || fs.mkdir(&path, body.mode)).await {
        Ok(stat) => Json(stat).into_response(),
        Err(err) => fs_err_response(err),
    }
}

async fn mknod_handler(State(state): State<AppState>, Json(body): Json<ModeBody>) -> Response {
    let fs = state.host_fs.clone();
    let path = PathBuf::from(body.path);
    match run_fs_blocking(move || fs.mknod(&path, body.mode)).await {
        Ok(stat) => Json(stat).into_response(),
        Err(err) => fs_err_response(err),
    }
}

async fn chmod_handler(State(state): State<AppState>, Json(body): Json<ModeBody>) -> Response {
    let Some(mode) = body.mode else {
        return fs_err_response(HostFsError::new("EINVAL", "mode is required"));
    };
    let fs = state.host_fs.clone();
    let path = PathBuf::from(body.path);
    let follow = body.follow.unwrap_or(true);
    match run_fs_blocking(move || fs.chmod(&path, mode, follow)).await {
        Ok(stat) => Json(stat).into_response(),
        Err(err) => fs_err_response(err),
    }
}

async fn utime_handler(State(state): State<AppState>, Json(body): Json<UtimeBody>) -> Response {
    let fs = state.host_fs.clone();
    let path = PathBuf::from(body.path);
    match run_fs_blocking(move || fs.utime(&path, body.atime_ms, body.mtime_ms)).await {
        Ok(stat) => Json(stat).into_response(),
        Err(err) => fs_err_response(err),
    }
}

async fn unlink_handler(State(state): State<AppState>, Query(q): Query<PathQuery>) -> Response {
    let fs = state.host_fs.clone();
    let path = PathBuf::from(q.path);
    match run_fs_blocking(move || fs.unlink(&path)).await {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(err) => fs_err_response(err),
    }
}

async fn rmdir_handler(State(state): State<AppState>, Query(q): Query<PathQuery>) -> Response {
    let fs = state.host_fs.clone();
    let path = PathBuf::from(q.path);
    match run_fs_blocking(move || fs.rmdir(&path)).await {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(err) => fs_err_response(err),
    }
}

async fn rename_handler(State(state): State<AppState>, Json(body): Json<RenameBody>) -> Response {
    let fs = state.host_fs.clone();
    let old_path = PathBuf::from(body.old_path);
    let new_path = PathBuf::from(body.new_path);
    match run_fs_blocking(move || fs.rename(&old_path, &new_path, body.no_replace)).await {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(err) => fs_err_response(err),
    }
}

async fn readlink_handler(State(state): State<AppState>, Query(q): Query<PathQuery>) -> Response {
    let fs = state.host_fs.clone();
    let path = PathBuf::from(q.path);
    match run_fs_blocking(move || fs.readlink(&path)).await {
        Ok(target) => Json(json!({ "target": target })).into_response(),
        Err(err) => fs_err_response(err),
    }
}

async fn symlink_handler(State(state): State<AppState>, Json(body): Json<SymlinkBody>) -> Response {
    let fs = state.host_fs.clone();
    let target = PathBuf::from(body.target);
    let link_path = PathBuf::from(body.link_path);
    match run_fs_blocking(move || fs.symlink(&target, &link_path)).await {
        Ok(stat) => Json(stat).into_response(),
        Err(err) => fs_err_response(err),
    }
}

async fn prefetch_handler(
    State(state): State<AppState>,
    Json(body): Json<PrefetchBody>,
) -> Response {
    let fs = state.host_fs.clone();
    match run_fs_blocking(move || Ok(fs.prefetch(&body.paths))).await {
        Ok(result) => Json(result).into_response(),
        Err(err) => fs_err_response(err),
    }
}

async fn revalidate_handler(
    State(state): State<AppState>,
    Json(body): Json<RevalidateBody>,
) -> Response {
    let fs = state.host_fs.clone();
    match run_fs_blocking(move || Ok(fs.revalidate(&body.claims))).await {
        Ok(changed) => Json(json!({ "changed": changed })).into_response(),
        Err(err) => fs_err_response(err),
    }
}
