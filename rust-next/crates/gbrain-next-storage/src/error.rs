//! Typed storage errors, canonical `error-registry.ts` mappings, and `fsyncgate` poison records.

use std::fmt;
use std::path::PathBuf;

use gbrain_next_domain::{
    AgentErrorMapping, ErrorClass, KernelError, OwnerUnavailableReason, SideEffects, inert_text,
    redact_secrets_and_urls,
};
use serde::{Deserialize, Serialize};

/// Closed-vocabulary reason a store cannot be safely opened or read.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StoreUnreadableReason {
    /// Open-time durability probe returned `ENOTSUP`/`EINVAL` under `FullSync`.
    DurabilityUnsupported,
    /// On-disk `FORMAT` version does not match supported v1 format.
    UnsupportedFormatVersion,
    /// Store exists without required `META_SCHEMA` / `FORMAT` metadata.
    MissingFormatMeta,
    /// Store file is missing on a `ReadOnly` or `create_if_missing = false` open.
    StoreMissing,
    /// Reopen integrity verification failed after crash or poison marker.
    IntegrityFailed,
}

impl StoreUnreadableReason {
    /// Canonical `snake_case` wire reason string.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::DurabilityUnsupported => "durability_unsupported",
            Self::UnsupportedFormatVersion => "unsupported_format_version",
            Self::MissingFormatMeta => "missing_format_meta",
            Self::StoreMissing => "store_missing",
            Self::IntegrityFailed => "integrity_failed",
        }
    }
}

/// Durable `0600` JSON diagnostic record written beside `poison.marker` on `CommitError`/`EIO`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct PoisonRecord {
    /// Unique opaque correlation identifier for this poison event.
    pub correlation_id: String,
    /// UTC microsecond timestamp when poisoning occurred.
    pub timestamp_us: i64,
    /// Short machine-readable trigger (`commit_error` or `fsync_eio`).
    pub reason: String,
    /// Redacted, agent-marker-neutralized diagnostic message.
    pub detail: String,
}

/// Exhaustive typed error enum for `gbrain-next-storage`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StorageError {
    /// Caller argument validation failure (`invalid_params`, exit 2).
    InvalidArgument {
        /// Offending field or constraint name.
        field: String,
        /// Redacted diagnostic message.
        message: String,
    },
    /// Batch exceeded `MAX_BATCH_OPS` or `MAX_BATCH_BYTES` (`invalid_params`, exit 2).
    BatchLimitExceeded {
        /// Cap violation summary.
        message: String,
    },
    /// Another writer holds `.gbrain-owner.lock` (`rust_store_locked`).
    StoreLocked {
        /// Diagnostic message.
        message: String,
    },
    /// Store cannot be safely opened (`rust_store_unreadable`).
    StoreUnreadable {
        /// Closed-vocabulary reason code.
        reason: StoreUnreadableReason,
        /// Redacted diagnostic message.
        message: String,
        /// Optional actionable operator/user remediation guidance.
        remediation: Option<String>,
    },
    /// Corruption detected in storage bytes, varints, LZ4 blocks, or B-tree integrity.
    StoreCorrupt {
        /// Redacted diagnostic message.
        message: String,
    },
    /// Handle poisoned by an earlier `CommitError` / `fsync` `EIO` (never exits process).
    KernelPoisoned {
        /// Correlation id linking to `poison-<id>.json`.
        correlation_id: String,
        /// Local path to `poison-<id>.json` if written to disk.
        trace_path: Option<PathBuf>,
        /// Redacted diagnostic summary.
        message: String,
    },
    /// Write attempted on an `OpenMode::ReadOnly` handle (`read_only_tx`).
    ReadOnly {
        /// Diagnostic message.
        message: String,
    },
    /// Uniqueness or idempotency payload conflict (`conflict`).
    Conflict {
        /// Diagnostic message.
        message: String,
    },
    /// Resource not found or hidden by fail-closed ACL (`not_found`).
    NotFound,
    /// Fail-closed authorization refusal (`permission_denied`).
    UnauthorizedScope {
        /// Redacted reason.
        message: String,
    },
    /// Underlying filesystem or database I/O failure (`database_error`).
    IoFailure {
        /// Redacted diagnostic message.
        message: String,
    },
}

pub(crate) fn sanitize(raw: &str) -> String {
    inert_text(&redact_secrets_and_urls(raw))
}

impl StorageError {
    /// Constructs a sanitized `InvalidArgument` error.
    pub fn invalid_argument(field: impl Into<String>, msg: impl Into<String>) -> Self {
        Self::InvalidArgument {
            field: sanitize(&field.into()),
            message: sanitize(&msg.into()),
        }
    }
    /// Constructs a sanitized `StoreCorrupt` error.
    pub fn corrupt(msg: impl Into<String>) -> Self {
        Self::StoreCorrupt {
            message: sanitize(&msg.into()),
        }
    }
    /// Constructs a sanitized `IoFailure` error.
    pub fn io(msg: impl Into<String>) -> Self {
        Self::IoFailure {
            message: sanitize(&msg.into()),
        }
    }
    pub(crate) fn unreadable(
        reason: StoreUnreadableReason,
        msg: impl Into<String>,
        rem: Option<&str>,
    ) -> Self {
        Self::StoreUnreadable {
            reason,
            message: sanitize(&msg.into()),
            remediation: rem.map(str::to_owned),
        }
    }
    pub(crate) fn conflict(msg: impl Into<String>) -> Self {
        Self::Conflict {
            message: sanitize(&msg.into()),
        }
    }
    pub(crate) fn read_only(msg: &str) -> Self {
        Self::ReadOnly {
            message: msg.into(),
        }
    }

    /// Canonical `snake_case` error code.
    pub const fn code(&self) -> &'static str {
        match self {
            Self::InvalidArgument { .. }
            | Self::BatchLimitExceeded { .. }
            | Self::ReadOnly { .. }
            | Self::Conflict { .. } => "invalid_params",
            Self::StoreLocked { .. } => "rust_store_locked",
            Self::StoreUnreadable { .. } => "rust_store_unreadable",
            Self::StoreCorrupt { .. } => "rust_next_store_corrupt",
            Self::KernelPoisoned { .. } => "rust_next_kernel_poisoned",
            Self::NotFound => "not_found",
            Self::UnauthorizedScope { .. } => "permission_denied",
            Self::IoFailure { .. } => "database_error",
        }
    }

    /// Optional closed-vocabulary reason string.
    pub const fn reason(&self) -> Option<&'static str> {
        match self {
            Self::StoreUnreadable { reason, .. } => Some(reason.as_str()),
            Self::ReadOnly { .. } => Some("read_only_tx"),
            Self::Conflict { .. } => Some("conflict"),
            Self::BatchLimitExceeded { .. } => Some("batch_limit_exceeded"),
            Self::UnauthorizedScope { .. } => Some("scope_widening_refused"),
            Self::StoreLocked { .. } => Some("writer_lock_held"),
            _ => None,
        }
    }

    /// Maps this error to canonical `AgentErrorMapping` metadata.
    pub fn error_mapping(&self) -> AgentErrorMapping {
        let (class, exit_code) = match self {
            Self::InvalidArgument { .. }
            | Self::BatchLimitExceeded { .. }
            | Self::Conflict { .. }
            | Self::ReadOnly { .. } => (ErrorClass::Caller, 2),
            Self::NotFound => (ErrorClass::Caller, 1),
            Self::StoreLocked { .. } => (ErrorClass::Retryable, 1),
            Self::IoFailure { .. } => (ErrorClass::Server, 1),
            Self::StoreUnreadable {
                reason: StoreUnreadableReason::DurabilityUnsupported,
                ..
            } => (ErrorClass::Consent, 3),
            Self::UnauthorizedScope { .. }
            | Self::StoreUnreadable { .. }
            | Self::StoreCorrupt { .. }
            | Self::KernelPoisoned { .. } => (ErrorClass::HostOnly, 1),
        };
        let locked = matches!(self, Self::StoreLocked { .. });
        AgentErrorMapping {
            code: self.code().into(),
            reason: self.reason().map(str::to_owned),
            class,
            retryable: locked,
            side_effects: if matches!(self, Self::IoFailure { .. } | Self::KernelPoisoned { .. }) {
                SideEffects::Unknown
            } else {
                SideEffects::None
            },
            max_retries: if locked { 3 } else { 0 },
            exit_code,
            sqlstate: matches!(self, Self::ReadOnly { .. }).then(|| "25006".into()),
        }
    }

    /// Converts into M0's canonical `KernelError`.
    pub fn to_kernel_error(&self) -> KernelError {
        match self {
            Self::InvalidArgument { field, message } => {
                KernelError::invalid_argument(field.clone(), message.clone())
            }
            Self::BatchLimitExceeded { message } => {
                KernelError::invalid_argument("batch", message.clone())
            }
            Self::StoreLocked { message } => KernelError::OwnerUnavailable {
                reason: OwnerUnavailableReason::NotSent,
                message: sanitize(message),
            },

            Self::StoreUnreadable {
                reason: StoreUnreadableReason::DurabilityUnsupported,
                message,
                remediation,
            } => KernelError::CapabilityUnsupported {
                capability: "full_sync_durability".into(),
                message: sanitize(&match remediation {
                    Some(rem) => format!("{message}; remediation: {rem}"),
                    None => message.clone(),
                }),
            },
            Self::StoreUnreadable {
                reason, message, ..
            } => KernelError::StoreCorrupt {
                message: sanitize(&format!(
                    "rust_store_unreadable({}): {message}",
                    reason.as_str()
                )),
            },
            Self::StoreCorrupt { message } => KernelError::StoreCorrupt {
                message: sanitize(message),
            },
            Self::KernelPoisoned { correlation_id, .. } => KernelError::KernelPoisoned {
                correlation_id: correlation_id.clone(),
            },
            Self::ReadOnly { message } => KernelError::ReadOnlyTransaction {
                message: sanitize(message),
            },
            Self::Conflict { message } => KernelError::Conflict {
                message: sanitize(message),
            },
            Self::NotFound => KernelError::NotFound {
                message: "not_found".into(),
            },
            Self::UnauthorizedScope { message } => KernelError::UnauthorizedScope {
                message: sanitize(message),
            },
            Self::IoFailure { message } => KernelError::IoFailure {
                message: sanitize(message),
            },
        }
    }
}

impl From<KernelError> for StorageError {
    fn from(err: KernelError) -> Self {
        match err {
            KernelError::InvalidArgument { field, message } => {
                Self::invalid_argument(field, message)
            }
            KernelError::SafeIntegerOverflow {
                field,
                value_decimal,
            } => Self::invalid_argument(
                field,
                format!("integer {value_decimal} exceeds IEEE-754 safe integer range"),
            ),
            KernelError::NullByteForbidden { field } => {
                Self::invalid_argument(field, "must not contain NUL bytes")
            }
            KernelError::NonFiniteFloat { field } => {
                Self::invalid_argument(field, "must be a finite floating-point number")
            }
            KernelError::NotFound { .. } => Self::NotFound,
            KernelError::UnauthorizedScope { message } => Self::UnauthorizedScope {
                message: sanitize(&message),
            },
            KernelError::StoreCorrupt { message } => Self::corrupt(message),
            KernelError::ReadOnlyTransaction { message } => Self::ReadOnly {
                message: sanitize(&message),
            },
            KernelError::Conflict { message } => Self::Conflict {
                message: sanitize(&message),
            },
            KernelError::KernelPoisoned { correlation_id } => Self::KernelPoisoned {
                correlation_id: sanitize(&correlation_id),
                trace_path: None,
                message: "kernel poisoned".into(),
            },
            KernelError::CapabilityUnsupported {
                capability,
                message,
            } if capability == "full_sync_durability" => Self::unreadable(
                StoreUnreadableReason::DurabilityUnsupported,
                message,
                Some("opt in explicitly with DurabilityMode::Barrier (durable=false)"),
            ),
            KernelError::IoFailure { message } => Self::io(message),
            other => Self::io(other.to_string()),
        }
    }
}

impl From<redb::StorageError> for StorageError {
    fn from(err: redb::StorageError) -> Self {
        match err {
            redb::StorageError::Corrupted(m) => Self::corrupt(m),
            redb::StorageError::Io(ref e) if e.kind() == std::io::ErrorKind::InvalidData => {
                Self::corrupt(e.to_string())
            }
            other => Self::io(other.to_string()),
        }
    }
}
macro_rules! from_redb {
    ($ty:ident => $fallback:ident) => {
        impl From<redb::$ty> for StorageError {
            fn from(err: redb::$ty) -> Self {
                match err {
                    redb::$ty::Storage(s) => Self::from(s),
                    o => Self::$fallback(o.to_string()),
                }
            }
        }
    };
}
from_redb!(TableError => corrupt);
from_redb!(TransactionError => io);

impl fmt::Display for StorageError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidArgument { field, message } => {
                write!(f, "invalid argument '{field}': {message}")
            }
            Self::BatchLimitExceeded { message } => write!(f, "batch limit exceeded: {message}"),
            Self::StoreLocked { message } => write!(f, "rust_store_locked: {message}"),
            Self::StoreUnreadable {
                reason,
                message,
                remediation,
            } => {
                write!(f, "rust_store_unreadable({}): {message}", reason.as_str())?;
                if let Some(r) = remediation {
                    write!(f, " ({r})")?;
                }
                Ok(())
            }
            Self::StoreCorrupt { message } => write!(f, "rust_next_store_corrupt: {message}"),
            Self::KernelPoisoned {
                correlation_id,
                message,
                ..
            } => write!(f, "rust_next_kernel_poisoned({correlation_id}): {message}"),
            Self::ReadOnly { message } => write!(f, "read_only_tx: {message}"),
            Self::Conflict { message } => write!(f, "conflict: {message}"),
            Self::NotFound => write!(f, "not_found"),
            Self::UnauthorizedScope { message } => write!(f, "unauthorized_scope: {message}"),
            Self::IoFailure { message } => write!(f, "io_failure: {message}"),
        }
    }
}

impl std::error::Error for StorageError {}
