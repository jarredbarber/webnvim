use webnvim_protocol::{ErrorCode, ProtocolError};

/// Unified error type for system services.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum SystemError {
    #[error("{code:?}: {message}")]
    Protocol {
        code: ErrorCode,
        message: String,
        retryable: bool,
    },
    #[error("transport error: {0}")]
    Transport(String),
    #[error("connection closed: {0}")]
    Disconnected(String),
    #[error("request canceled")]
    Canceled,
    #[error("unexpected response: {0}")]
    UnexpectedResponse(String),
}

impl SystemError {
    #[must_use]
    pub fn from_protocol(err: ProtocolError) -> Self {
        Self::Protocol {
            code: err.code,
            message: err.message,
            retryable: err.retryable,
        }
    }

    #[must_use]
    pub fn to_protocol_error(&self) -> ProtocolError {
        match self {
            Self::Protocol {
                code,
                message,
                retryable,
            } => ProtocolError {
                code: *code,
                message: message.clone(),
                retryable: *retryable,
            },
            Self::Transport(msg) | Self::Disconnected(msg) => ProtocolError {
                code: ErrorCode::IoError,
                message: msg.clone(),
                retryable: true,
            },
            Self::Canceled => ProtocolError {
                code: ErrorCode::Canceled,
                message: "request canceled".to_owned(),
                retryable: false,
            },
            Self::UnexpectedResponse(msg) => ProtocolError {
                code: ErrorCode::Internal,
                message: msg.clone(),
                retryable: false,
            },
        }
    }

    #[must_use]
    pub const fn error_code(&self) -> ErrorCode {
        match self {
            Self::Protocol { code, .. } => *code,
            Self::Transport(_) | Self::Disconnected(_) => ErrorCode::IoError,
            Self::Canceled => ErrorCode::Canceled,
            Self::UnexpectedResponse(_) => ErrorCode::Internal,
        }
    }

    #[must_use]
    pub const fn is_retryable(&self) -> bool {
        match self {
            Self::Protocol { retryable, .. } => *retryable,
            Self::Transport(_) | Self::Disconnected(_) => true,
            Self::Canceled | Self::UnexpectedResponse(_) => false,
        }
    }
}

impl From<ProtocolError> for SystemError {
    fn from(err: ProtocolError) -> Self {
        Self::from_protocol(err)
    }
}
