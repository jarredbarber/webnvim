use std::io;
use std::path::{Path, PathBuf};

use webnvim_protocol::{ErrorCode, ProtocolError, Uri};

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

/// Returns the working directory for a spawn. A command can already reach every path that the
/// daemon user can reach, so any existing directory is valid. A missing `cwd` means `root`.
pub(crate) fn resolve_cwd(root: &Path, cwd: Option<&Uri>) -> Result<PathBuf, ProtocolError> {
    let Some(uri) = cwd else {
        return Ok(root.to_path_buf());
    };
    if !uri.is_file() {
        return Err(ProtocolError {
            code: ErrorCode::InvalidRequest,
            message: "only file:// URIs are supported".to_owned(),
            retryable: false,
        });
    }
    let dir = Path::new(uri.path());
    let meta = std::fs::metadata(dir)
        .map_err(|err| map_io_error(&format!("cannot use cwd '{}'", uri.path()), &err))?;
    if !meta.is_dir() {
        return Err(ProtocolError {
            code: ErrorCode::InvalidRequest,
            message: format!("cwd '{}' is not a directory", uri.path()),
            retryable: false,
        });
    }
    Ok(dir.to_path_buf())
}

pub(crate) fn map_spawn_error(command: &str, err: &io::Error) -> ProtocolError {
    map_io_error(&format!("failed to spawn '{command}'"), err)
}

fn map_io_error(context: &str, err: &io::Error) -> ProtocolError {
    let code = match err.kind() {
        io::ErrorKind::NotFound => ErrorCode::NotFound,
        io::ErrorKind::PermissionDenied => ErrorCode::PermissionDenied,
        _ => ErrorCode::IoError,
    };
    ProtocolError {
        code,
        message: format!("{context}: {err}"),
        retryable: false,
    }
}
