#![deny(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

pub mod exec_service;
pub mod file_service;
pub mod host_fs;
pub mod lsp_service;
pub mod path_guard;
mod process_guard;
pub mod provider;
pub mod search_service;
pub mod spawn_service;
pub mod task_guard;
pub mod utf8_stream;
pub mod watch_service;

/// Default maximum editable file size in bytes (16 MiB).
pub const DEFAULT_MAX_FILE_BYTES: u64 = 16 * 1024 * 1024;
/// Minimum WebSocket message/frame limit in bytes (32 MiB).
pub const MIN_WS_PAYLOAD_LIMIT: usize = 32 * 1024 * 1024;

/// Computes the WebSocket message/frame size limit from `max_file_bytes`,
/// allowing room for JSON envelope overhead above `MIN_WS_PAYLOAD_LIMIT`.
#[must_use]
pub fn ws_payload_limit(max_file_bytes: u64) -> usize {
    usize::try_from(max_file_bytes)
        .unwrap_or(usize::MAX)
        .saturating_mul(2)
        .max(MIN_WS_PAYLOAD_LIMIT)
}

pub use file_service::{FileService, FileServiceError, RevisionCache};
pub use host_fs::{HostFsDirEntry, HostFsError, HostFsService, HostFsStat, HostFsWriteResult};
pub use lsp_service::LspStreamManager;
pub use path_guard::{
    PathGuardError, canonicalize_root, resolve_candidate_within_canon_root,
    resolve_child_in_verified_dir, resolve_nofollow_target_within_canon_roots,
    resolve_nofollow_within_canon_roots, resolve_removed_within_canon_root,
    resolve_target_within_canon_root, resolve_target_within_canon_roots,
    resolve_within_canon_root, resolve_within_canon_roots, resolve_within_root,
};
pub use provider::{SystemError, SystemEvent};
pub use spawn_service::{SpawnEvent, SpawnManager};
pub use watch_service::WatchManager;

#[cfg(test)]
mod tests {
    use super::{DEFAULT_MAX_FILE_BYTES, MIN_WS_PAYLOAD_LIMIT, ws_payload_limit};

    #[test]
    fn ws_payload_limit_respects_floor_and_doubling() {
        assert_eq!(ws_payload_limit(0), MIN_WS_PAYLOAD_LIMIT);
        assert_eq!(ws_payload_limit(1024), MIN_WS_PAYLOAD_LIMIT);
        assert_eq!(ws_payload_limit(DEFAULT_MAX_FILE_BYTES), 32 * 1024 * 1024);
        assert_eq!(ws_payload_limit(64 * 1024 * 1024), 128 * 1024 * 1024);
        assert_eq!(ws_payload_limit(u64::MAX), usize::MAX);
    }
}
