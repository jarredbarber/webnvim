#![deny(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

pub mod host_fs;
pub mod path_guard;
mod process_guard;
pub mod provider;
pub mod sock_service;
pub mod spawn_service;
pub mod task_guard;
pub mod utf8_stream;

/// Default maximum size in bytes of one write, append or truncate target (128 MiB). A file that
/// is larger can be read in ranges.
pub const DEFAULT_MAX_FILE_BYTES: u64 = 128 * 1024 * 1024;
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

pub use host_fs::{
    HostFsChange, HostFsClaim, HostFsDirEntry, HostFsError, HostFsPrefetchResult, HostFsService, HostFsStat, HostFsStatClaim,
    HostFsWriteResult, PREFETCH_MAX_ENTRIES, PREFETCH_MAX_FILE_BYTES, PREFETCH_MAX_TOTAL_BYTES,
};
pub use path_guard::{
    PathGuardError, resolve_nofollow_target_within_canon_roots,
    resolve_nofollow_within_canon_roots, resolve_target_within_canon_roots,
    resolve_within_canon_roots,
};
pub use provider::SystemError;
pub use sock_service::SockManager;
pub use spawn_service::{SpawnEvent, SpawnManager};

#[cfg(test)]
mod tests {
    use super::{DEFAULT_MAX_FILE_BYTES, MIN_WS_PAYLOAD_LIMIT, ws_payload_limit};

    #[test]
    fn ws_payload_limit_respects_floor_and_doubling() {
        assert_eq!(ws_payload_limit(0), MIN_WS_PAYLOAD_LIMIT);
        assert_eq!(ws_payload_limit(1024), MIN_WS_PAYLOAD_LIMIT);
        assert_eq!(ws_payload_limit(DEFAULT_MAX_FILE_BYTES), 256 * 1024 * 1024);
        assert_eq!(ws_payload_limit(64 * 1024 * 1024), 128 * 1024 * 1024);
        assert_eq!(ws_payload_limit(u64::MAX), usize::MAX);
    }
}
