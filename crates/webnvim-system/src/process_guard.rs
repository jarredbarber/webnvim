use std::io;
use std::path::{Path, PathBuf};

use webnvim_protocol::{ErrorCode, ProtocolError, Uri};

use crate::path_guard::{PathGuardError, resolve_candidate_within_canon_root};

pub(crate) fn validate_command(command: &str, args: &[String]) -> Result<(), ProtocolError> {
    if command.is_empty() || command.trim().is_empty() || command.chars().any(char::is_control) {
        return Err(ProtocolError {
            code: ErrorCode::InvalidRequest,
            message: "command must be non-empty and must not contain control characters"
                .to_owned(),
            retryable: false,
        });
    }

    if args.iter().any(|arg| arg.contains('\0')) {
        return Err(ProtocolError {
            code: ErrorCode::InvalidRequest,
            message: "command arguments must not contain NUL bytes".to_owned(),
            retryable: false,
        });
    }

    Ok(())
}

fn map_io_error(err: &io::Error) -> ProtocolError {
    match err.kind() {
        io::ErrorKind::NotFound => ProtocolError {
            code: ErrorCode::NotFound,
            message: err.to_string(),
            retryable: false,
        },
        io::ErrorKind::PermissionDenied => ProtocolError {
            code: ErrorCode::PermissionDenied,
            message: err.to_string(),
            retryable: false,
        },
        _ => ProtocolError {
            code: ErrorCode::IoError,
            message: err.to_string(),
            retryable: true,
        },
    }
}

fn map_path_guard_error(err: PathGuardError) -> ProtocolError {
    match err {
        PathGuardError::InvalidPath => ProtocolError {
            code: ErrorCode::InvalidRequest,
            message: err.to_string(),
            retryable: false,
        },
        PathGuardError::Traversal | PathGuardError::OutsideRoot => ProtocolError {
            code: ErrorCode::PathOutsideRoot,
            message: "path resolves outside workspace root".to_owned(),
            retryable: false,
        },
        PathGuardError::NotFound => ProtocolError {
            code: ErrorCode::NotFound,
            message: "path not found".to_owned(),
            retryable: false,
        },
        PathGuardError::Io(io_err) => map_io_error(&io_err),
    }
}

pub(crate) fn resolve_cwd_within_canon_root(
    canon_root: &Path,
    cwd: Option<&Uri>,
) -> Result<PathBuf, ProtocolError> {
    let Some(uri) = cwd else {
        return Ok(canon_root.to_path_buf());
    };
    if !uri.is_file() {
        return Err(ProtocolError {
            code: ErrorCode::InvalidRequest,
            message: "only file:// URIs are supported".to_owned(),
            retryable: false,
        });
    }
    let resolved = resolve_candidate_within_canon_root(canon_root, Path::new(uri.path()))
        .map_err(map_path_guard_error)?;
    let meta = std::fs::metadata(&resolved).map_err(|err| map_io_error(&err))?;
    if !meta.is_dir() {
        return Err(ProtocolError {
            code: ErrorCode::InvalidRequest,
            message: "path is not a directory".to_owned(),
            retryable: false,
        });
    }
    Ok(resolved)
}

pub(crate) fn map_spawn_error(command: &str, err: &io::Error) -> ProtocolError {
    let code = match err.kind() {
        io::ErrorKind::NotFound => ErrorCode::NotFound,
        io::ErrorKind::PermissionDenied => ErrorCode::PermissionDenied,
        _ => ErrorCode::IoError,
    };
    ProtocolError {
        code,
        message: format!("failed to spawn '{command}': {err}"),
        retryable: false,
    }
}
