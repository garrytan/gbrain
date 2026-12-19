//! Typed error taxonomy for `gbrain-next-index`, distinguishing retryable
//! `rust_index_rebuilding` (`fix.next = wait`) from fatal `rust_index_corrupt` (`a9 F6`).

use std::fmt;

use gbrain_next_domain::{
    AgentErrorMapping, ErrorClass, KernelError, SideEffects, inert_text, redact_secrets_and_urls,
};
use gbrain_next_storage::StorageError;
use serde::{Deserialize, Serialize};

/// Default retry delay advertised by `rust_index_rebuilding`.
pub const DEFAULT_REBUILD_RETRY_AFTER_MS: u32 = 250;
/// Default max retry bound advertised by `rust_index_rebuilding`.
pub const DEFAULT_REBUILD_MAX_RETRIES: u8 = 5;
/// Canonical degraded notice stamp for partial/rebuilding index states.
pub const DEGRADED_INDEX_REBUILDING: &str = "[gbrain degraded: index_rebuilding]";
pub(crate) fn sanitize(raw: &str) -> String {
    inert_text(&redact_secrets_and_urls(raw))
}

/// Structured machine-readable error envelope conforming to `AGENT_OPERATOR_v1`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct IndexErrorEnvelope {
    /// Canonical `snake_case` error code.
    pub code: String,
    /// Optional closed-vocabulary reason.
    pub reason: Option<String>,
    /// Canonical error class.
    pub class: ErrorClass,
    /// Whether retrying with the same request is safe.
    pub retryable: bool,
    /// Recommended retry delay in milliseconds when `retryable == true`.
    pub retry_after_ms: Option<u32>,
    /// Maximum automatic retry bound.
    pub max_retries: u8,
    /// Recommended operator/agent next step (`"wait"`, `"report"`, etc.).
    pub fix_next: String,
    /// Optional `[gbrain degraded: ...]` notice.
    pub degraded_notice: Option<String>,
    /// Redacted, agent-marker-neutralized diagnostic message.
    pub message: String,
}

/// Exhaustive typed error enum for `gbrain-next-index`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IndexError {
    /// Derived lexical index is corrupt/missing and rebuilding (retryable, `fix.next = wait`).
    Rebuilding {
        /// Recommended delay in milliseconds before retrying.
        retry_after_ms: u32,
        /// Maximum bounded retry count before escalating.
        max_retries: u8,
        /// Redacted diagnostic reason for rebuild.
        message: String,
    },
    /// Fatal unrecoverable index rebuild failure (non-retryable, `rust_index_corrupt`).
    Corrupt {
        /// Redacted diagnostic message.
        message: String,
    },
    /// Invalid caller query or option parameter (`invalid_params`, exit 2).
    InvalidArgument {
        /// Offending field name.
        field: String,
        /// Redacted diagnostic message.
        message: String,
    },
    /// Underlying `gbrain-next-storage` error.
    Storage(StorageError),
    /// Filesystem or index I/O failure (`database_error`).
    IoFailure {
        /// Redacted diagnostic message.
        message: String,
    },
    /// Compaction or rebuild was cancelled cooperatively on shutdown or inline deadline.
    Cancelled,
}

impl IndexError {
    /// Constructs a deterministic retryable `rust_index_rebuilding` error.
    pub fn rebuilding(m: impl Into<String>) -> Self {
        Self::Rebuilding {
            retry_after_ms: DEFAULT_REBUILD_RETRY_AFTER_MS,
            max_retries: DEFAULT_REBUILD_MAX_RETRIES,
            message: sanitize(&m.into()),
        }
    }
    /// Constructs a fatal `rust_index_corrupt` error.
    pub fn corrupt(m: impl Into<String>) -> Self {
        Self::Corrupt {
            message: sanitize(&m.into()),
        }
    }
    /// Constructs a sanitized `InvalidArgument` error.
    pub fn invalid_argument(f: impl Into<String>, m: impl Into<String>) -> Self {
        Self::InvalidArgument {
            field: sanitize(&f.into()),
            message: sanitize(&m.into()),
        }
    }
    /// Constructs a sanitized `IoFailure` error.
    pub fn io(m: impl Into<String>) -> Self {
        Self::IoFailure {
            message: sanitize(&m.into()),
        }
    }
    /// Canonical `snake_case` error code.
    pub const fn code(&self) -> &'static str {
        match self {
            Self::Rebuilding { .. } => "rust_index_rebuilding",
            Self::Corrupt { .. } => "rust_index_corrupt",
            Self::InvalidArgument { .. } => "invalid_params",
            Self::Storage(e) => e.code(),
            Self::IoFailure { .. } => "database_error",
            Self::Cancelled => "cancelled",
        }
    }
    /// Optional closed-vocabulary reason string.
    pub const fn reason(&self) -> Option<&'static str> {
        match self {
            Self::Rebuilding { .. } => Some("index_rebuilding"),
            Self::Corrupt { .. } => Some("rebuild_failed"),
            Self::Cancelled => Some("compaction_cancelled"),
            Self::Storage(e) => e.reason(),
            _ => None,
        }
    }
    /// Maps this error to canonical `AgentErrorMapping` metadata.
    pub fn error_mapping(&self) -> AgentErrorMapping {
        if let Self::Storage(e) = self {
            return e.error_mapping();
        }
        let (class, retryable, side_effects, max_retries, exit_code) = match self {
            Self::Rebuilding { max_retries, .. } => (
                ErrorClass::Retryable,
                true,
                SideEffects::None,
                *max_retries,
                1,
            ),
            Self::Corrupt { .. } => (ErrorClass::HostOnly, false, SideEffects::None, 0, 1),
            Self::InvalidArgument { .. } => (ErrorClass::Caller, false, SideEffects::None, 0, 2),
            Self::Cancelled => (ErrorClass::Caller, false, SideEffects::None, 0, 130),
            Self::IoFailure { .. } | Self::Storage(_) => {
                (ErrorClass::Server, false, SideEffects::Unknown, 0, 1)
            }
        };
        AgentErrorMapping {
            code: self.code().into(),
            reason: self.reason().map(str::to_owned),
            class,
            retryable,
            side_effects,
            max_retries,
            exit_code,
            sqlstate: None,
        }
    }
    /// Emits a structured `AGENT_OPERATOR_v1` envelope.
    pub fn to_envelope(&self) -> IndexErrorEnvelope {
        let m = self.error_mapping();
        let retry_after_ms = match self {
            Self::Rebuilding { retry_after_ms, .. } => Some(*retry_after_ms),
            Self::Storage(_) if m.retryable => Some(DEFAULT_REBUILD_RETRY_AFTER_MS),
            _ => None,
        };
        let fix_next = match m.class {
            _ if m.retryable => "wait",
            ErrorClass::Caller => "fix_input",
            ErrorClass::Consent => "ask_user",
            _ => "report",
        };
        let degraded_notice =
            matches!(self, Self::Rebuilding { .. }).then(|| DEGRADED_INDEX_REBUILDING.to_owned());
        IndexErrorEnvelope {
            code: m.code,
            reason: m.reason,
            class: m.class,
            retryable: m.retryable,
            retry_after_ms,
            max_retries: m.max_retries,
            fix_next: fix_next.to_owned(),
            degraded_notice,
            message: self.to_string(),
        }
    }
    /// Converts into M0's canonical `KernelError`.
    pub fn to_kernel_error(&self) -> KernelError {
        match self {
            Self::Rebuilding { message: m, .. } => KernelError::IndexStaleOrRebuilding {
                message: sanitize(m),
            },
            Self::Corrupt { message: m } => KernelError::IndexCorrupt {
                message: sanitize(m),
            },
            Self::InvalidArgument { field, message } => {
                KernelError::invalid_argument(field.clone(), message.clone())
            }
            Self::Storage(e) => e.to_kernel_error(),
            Self::IoFailure { message: m } => KernelError::IoFailure {
                message: sanitize(m),
            },
            Self::Cancelled => KernelError::IoFailure {
                message: "compaction cancelled".into(),
            },
        }
    }
}
macro_rules! impl_from_storage { ($($t:ty),+) => { $(impl From<$t> for IndexError { fn from(e: $t) -> Self { Self::Storage(StorageError::from(e)) } })+ }; }
impl_from_storage!(
    StorageError,
    KernelError,
    redb::StorageError,
    redb::TableError,
    redb::TransactionError
);
impl From<std::io::Error> for IndexError {
    fn from(e: std::io::Error) -> Self {
        Self::io(e.to_string())
    }
}
impl fmt::Display for IndexError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Rebuilding {
                retry_after_ms,
                max_retries,
                message,
            } => write!(
                f,
                "rust_index_rebuilding (retry_after_ms={retry_after_ms}, max_retries={max_retries}): {message}"
            ),
            Self::Corrupt { message } => write!(f, "rust_index_corrupt: {message}"),
            Self::InvalidArgument { field, message } => {
                write!(f, "invalid argument '{field}': {message}")
            }
            Self::Storage(e) => fmt::Display::fmt(e, f),
            Self::IoFailure { message } => write!(f, "database_error: {message}"),
            Self::Cancelled => write!(f, "cancelled: compaction cancelled"),
        }
    }
}
impl std::error::Error for IndexError {}
