//! Canonical `KernelError` contract matching `GBrain`'s live `src/core/error-registry.ts`.

use std::fmt;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// Error class matching live `ErrorClass` in `src/core/agent-output.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum ErrorClass {
    /// Caller-fixable invalid argument or domain refusal.
    Caller,
    /// Action requires explicit user consent.
    Consent,
    /// Transient failure safe to retry with the same idempotency key.
    Retryable,
    /// Required capability, contract, or outcome state is unavailable.
    Unavailable,
    /// Internal server/storage failure not caused by caller input.
    Server,
    /// Host/operator-only policy refusal or corruption state.
    HostOnly,
}

/// Side-effect certainty of a failed operation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum SideEffects {
    /// Guaranteed nothing was mutated before refusal.
    None,
    /// Operation may or may not have committed; caller must confirm before retrying.
    Unknown,
}

/// Reason a pre-start timeout occurred (`timeout`, exit 124).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum TimeoutReason {
    /// Call never reached the owner process.
    NotSent,
    /// Call queued at the owner and expired before starting.
    NotStarted,
}

/// Reason an owner lane could not serve a request.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum OwnerUnavailableReason {
    /// Call never reached the owner; safe to retry.
    NotSent,
    /// Call was sent and its acknowledgment was lost; class `unavailable`, non-retryable.
    OutcomeUnknown,
}

/// Canonical error metadata derived directly from `GBrain`'s `src/core/error-registry.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub struct AgentErrorMapping {
    /// Canonical `snake_case` registry code.
    pub code: String,
    /// Optional closed-vocabulary reason.
    pub reason: Option<String>,
    /// Canonical error class.
    pub class: ErrorClass,
    /// Whether retrying with the same `request_id` is safe.
    pub retryable: bool,
    /// Whether the failure could have left mutations behind.
    pub side_effects: SideEffects,
    /// Maximum automatic retry count (0 for `outcome_unknown` and non-retryable errors).
    pub max_retries: u8,
    /// CLI exit code (`2` for `invalid_params`, `124` for `timeout`, `1` default).
    pub exit_code: u8,
    /// Optional informational SQLSTATE (never used for dispatch).
    pub sqlstate: Option<String>,
}

impl AgentErrorMapping {
    fn base(code: &str, class: ErrorClass, exit_code: u8) -> Self {
        Self {
            code: code.to_owned(),
            reason: None,
            class,
            retryable: false,
            side_effects: SideEffects::None,
            max_retries: 0,
            exit_code,
            sqlstate: None,
        }
    }
    fn reason(mut self, r: impl Into<String>) -> Self {
        self.reason = Some(r.into());
        self
    }
    fn retryable(mut self, max: u8) -> Self {
        self.retryable = true;
        self.max_retries = max;
        self
    }
    fn unknown_effects(mut self) -> Self {
        self.side_effects = SideEffects::Unknown;
        self
    }
    fn sqlstate(mut self, s: &str) -> Self {
        self.sqlstate = Some(s.to_owned());
        self
    }
}

/// Exhaustive canonical `snake_case` kernel error enum.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(
    tag = "variant",
    content = "detail",
    rename_all = "snake_case",
    deny_unknown_fields
)]
pub enum KernelError {
    /// Invalid field value or domain constraint violation (`invalid_params`, exit 2).
    InvalidArgument {
        /// Offending parameter name.
        field: String,
        /// Constraint violated.
        message: String,
    },
    /// Unsigned integer exceeded 2^53 - 1 (`invalid_params`, exit 2).
    SafeIntegerOverflow {
        /// Offending parameter name.
        field: String,
        /// Raw integer formatted in decimal.
        value_decimal: String,
    },
    /// Input contained a forbidden NUL byte (`invalid_params`, exit 2).
    NullByteForbidden {
        /// Offending parameter name.
        field: String,
    },
    /// Floating-point value was NaN or infinite (`invalid_params`, exit 2).
    NonFiniteFloat {
        /// Offending parameter name.
        field: String,
    },
    /// Illegal trust or scope-widening attempt (`permission_denied`, exit 1).
    UnauthorizedScope {
        /// Redacted refusal reason.
        message: String,
    },
    /// Absent, private, deleted, or out-of-grant record — byte-identical for remote callers (`not_found`).
    NotFound {
        /// Static opaque message carrying no existence oracle.
        message: String,
    },
    /// Requested capability is unsupported by this engine (`engine_capability_missing`).
    CapabilityUnsupported {
        /// Capability name (e.g., `takes`, `raw_sql`).
        capability: String,
        /// Actionable explanation.
        message: String,
    },
    /// Attempted to resurrect a previously withdrawn claim (`fact_withdrawn`).
    FactWithdrawn {
        /// Static refusal message.
        message: String,
    },
    /// Schema fingerprint or ABI version mismatch (`rust_next_contract_mismatch`).
    ContractMismatch {
        /// Expected digest or ABI version.
        expected: String,
        /// Observed digest or ABI version.
        actual: String,
        /// Human-readable diagnostic.
        message: String,
    },
    /// Pre-start timeout before execution (`timeout`, exit 124).
    Timeout {
        /// Pre-start timeout reason.
        reason: TimeoutReason,
        /// Diagnostic message.
        message: String,
    },
    /// Owner lane unavailable (`outcome_unknown` => class `unavailable`, non-retryable).
    OwnerUnavailable {
        /// Availability failure reason.
        reason: OwnerUnavailableReason,
        /// Diagnostic message.
        message: String,
    },
    /// Write attempted inside a read-only transaction (sqlstate 25006).
    ReadOnlyTransaction {
        /// Diagnostic message.
        message: String,
    },
    /// Operation attempted after a transaction aborted (sqlstate 25P02).
    TransactionAborted {
        /// Diagnostic message.
        message: String,
    },
    /// Optimistic concurrency or uniqueness conflict (sqlstate 23505).
    Conflict {
        /// Diagnostic message.
        message: String,
    },
    /// Direction A rebuildable index corruption (`rust_next_index_corrupt`).
    IndexCorrupt {
        /// Redacted diagnostic message.
        message: String,
    },
    /// Direction B authoritative store corruption (`rust_next_store_corrupt`).
    StoreCorrupt {
        /// Redacted diagnostic message.
        message: String,
    },
    /// Direction A index is stale or rebuilding (`unavailable`).
    IndexStaleOrRebuilding {
        /// Diagnostic message.
        message: String,
    },
    /// Caught Rust panic or internal invariant breach (`internal_error`).
    InternalInvariant {
        /// Opaque correlation id linking to host diagnostics.
        correlation_id: String,
        /// Redacted message.
        message: String,
        /// Whether a mutating operation was in progress.
        write_in_progress: bool,
    },
    /// Kernel was poisoned by an earlier panic until closed and reopened (`rust_next_kernel_poisoned`).
    KernelPoisoned {
        /// Correlation id of the panic that poisoned the kernel.
        correlation_id: String,
    },
    /// Underlying storage I/O failure (`database_error`).
    IoFailure {
        /// Redacted diagnostic message.
        message: String,
    },
}

impl KernelError {
    /// Helper for `InvalidArgument`.
    pub fn invalid_argument(field: impl Into<String>, message: impl Into<String>) -> Self {
        Self::InvalidArgument {
            field: field.into(),
            message: message.into(),
        }
    }
    /// Helper for `SafeIntegerOverflow`.
    pub fn safe_integer_overflow(field: impl Into<String>, value: u64) -> Self {
        Self::SafeIntegerOverflow {
            field: field.into(),
            value_decimal: value.to_string(),
        }
    }
    /// Helper for `NullByteForbidden`.
    pub fn null_byte_forbidden(field: impl Into<String>) -> Self {
        Self::NullByteForbidden {
            field: field.into(),
        }
    }
    /// Helper for `NonFiniteFloat`.
    pub fn non_finite_float(field: impl Into<String>) -> Self {
        Self::NonFiniteFloat {
            field: field.into(),
        }
    }
    /// Byte-identical opaque `not_found` preventing remote existence oracles.
    pub fn not_found_opaque() -> Self {
        Self::NotFound {
            message: "resource not found".to_owned(),
        }
    }

    /// Returns a copy of this `KernelError` with every string field redacted
    /// for credentials/URLs and neutralized against agent-protocol markers.
    #[must_use]
    pub fn sanitized(&self) -> Self {
        let clean = |s: &str| crate::redact::inert_text(&crate::redact::redact_secrets_and_urls(s));
        match self {
            Self::InvalidArgument { field, message } => Self::InvalidArgument {
                field: clean(field),
                message: clean(message),
            },
            Self::SafeIntegerOverflow {
                field,
                value_decimal,
            } => Self::SafeIntegerOverflow {
                field: clean(field),
                value_decimal: clean(value_decimal),
            },
            Self::NullByteForbidden { field } => Self::NullByteForbidden {
                field: clean(field),
            },
            Self::NonFiniteFloat { field } => Self::NonFiniteFloat {
                field: clean(field),
            },
            Self::UnauthorizedScope { message } => Self::UnauthorizedScope {
                message: clean(message),
            },
            Self::NotFound { message } => Self::NotFound {
                message: clean(message),
            },
            Self::CapabilityUnsupported {
                capability,
                message,
            } => Self::CapabilityUnsupported {
                capability: clean(capability),
                message: clean(message),
            },
            Self::FactWithdrawn { message } => Self::FactWithdrawn {
                message: clean(message),
            },
            Self::ContractMismatch {
                expected,
                actual,
                message,
            } => Self::ContractMismatch {
                expected: clean(expected),
                actual: clean(actual),
                message: clean(message),
            },
            Self::Timeout { reason, message } => Self::Timeout {
                reason: *reason,
                message: clean(message),
            },
            Self::OwnerUnavailable { reason, message } => Self::OwnerUnavailable {
                reason: *reason,
                message: clean(message),
            },
            Self::ReadOnlyTransaction { message } => Self::ReadOnlyTransaction {
                message: clean(message),
            },
            Self::TransactionAborted { message } => Self::TransactionAborted {
                message: clean(message),
            },
            Self::Conflict { message } => Self::Conflict {
                message: clean(message),
            },
            Self::IndexCorrupt { message } => Self::IndexCorrupt {
                message: clean(message),
            },
            Self::StoreCorrupt { message } => Self::StoreCorrupt {
                message: clean(message),
            },
            Self::IndexStaleOrRebuilding { message } => Self::IndexStaleOrRebuilding {
                message: clean(message),
            },
            Self::InternalInvariant {
                correlation_id,
                message,
                write_in_progress,
            } => Self::InternalInvariant {
                correlation_id: clean(correlation_id),
                message: clean(message),
                write_in_progress: *write_in_progress,
            },
            Self::KernelPoisoned { correlation_id } => Self::KernelPoisoned {
                correlation_id: clean(correlation_id),
            },
            Self::IoFailure { message } => Self::IoFailure {
                message: clean(message),
            },
        }
    }

    /// Maps this `KernelError` to its canonical `src/core/error-registry.ts` contract metadata.
    pub fn error_mapping(&self) -> AgentErrorMapping {
        match self {
            Self::InvalidArgument { .. }
            | Self::SafeIntegerOverflow { .. }
            | Self::NullByteForbidden { .. }
            | Self::NonFiniteFloat { .. } => {
                AgentErrorMapping::base("invalid_params", ErrorClass::Caller, 2)
            }
            Self::UnauthorizedScope { .. } => {
                AgentErrorMapping::base("permission_denied", ErrorClass::HostOnly, 1)
                    .reason("scope_widening_refused")
            }
            Self::NotFound { .. } => AgentErrorMapping::base("not_found", ErrorClass::Caller, 1),
            Self::CapabilityUnsupported { capability, .. } => {
                if capability == "full_sync_durability" {
                    AgentErrorMapping::base("rust_store_unreadable", ErrorClass::Consent, 3)
                        .reason("durability_unsupported")
                } else {
                    AgentErrorMapping::base("engine_capability_missing", ErrorClass::Caller, 1)
                        .reason(capability)
                }
            }
            Self::FactWithdrawn { .. } => {
                AgentErrorMapping::base("fact_withdrawn", ErrorClass::Caller, 1)
            }
            Self::ContractMismatch { .. } => {
                AgentErrorMapping::base("rust_next_contract_mismatch", ErrorClass::Unavailable, 1)
            }
            Self::Timeout { reason, .. } => {
                let r = match reason {
                    TimeoutReason::NotSent => "not_sent",
                    TimeoutReason::NotStarted => "not_started",
                };
                AgentErrorMapping::base("timeout", ErrorClass::Retryable, 124)
                    .reason(r)
                    .retryable(3)
            }
            Self::OwnerUnavailable { reason, .. } => match reason {
                OwnerUnavailableReason::NotSent => {
                    AgentErrorMapping::base("owner_unavailable", ErrorClass::Retryable, 1)
                        .reason("not_sent")
                        .retryable(3)
                }
                OwnerUnavailableReason::OutcomeUnknown => {
                    AgentErrorMapping::base("owner_unavailable", ErrorClass::Unavailable, 1)
                        .reason("outcome_unknown")
                        .unknown_effects()
                }
            },
            Self::ReadOnlyTransaction { .. } => {
                AgentErrorMapping::base("invalid_params", ErrorClass::Caller, 2)
                    .reason("read_only_tx")
                    .sqlstate("25006")
            }
            Self::TransactionAborted { .. } => {
                AgentErrorMapping::base("invalid_params", ErrorClass::Caller, 2)
                    .reason("tx_aborted")
                    .sqlstate("25P02")
            }
            Self::Conflict { .. } => {
                AgentErrorMapping::base("invalid_params", ErrorClass::Caller, 2)
                    .reason("conflict")
                    .sqlstate("23505")
            }
            Self::IndexCorrupt { .. } => {
                AgentErrorMapping::base("rust_next_index_corrupt", ErrorClass::HostOnly, 1)
            }
            Self::StoreCorrupt { .. } => {
                AgentErrorMapping::base("rust_next_store_corrupt", ErrorClass::HostOnly, 1)
            }
            Self::IndexStaleOrRebuilding { .. } => {
                AgentErrorMapping::base("unavailable", ErrorClass::Unavailable, 1)
                    .reason("index_stale_or_rebuilding")
                    .retryable(1)
            }
            Self::InternalInvariant {
                write_in_progress, ..
            } => {
                let m = AgentErrorMapping::base("internal_error", ErrorClass::Server, 1);
                if *write_in_progress {
                    m.unknown_effects()
                } else {
                    m
                }
            }
            Self::KernelPoisoned { .. } => {
                AgentErrorMapping::base("rust_next_kernel_poisoned", ErrorClass::HostOnly, 1)
                    .unknown_effects()
            }
            Self::IoFailure { .. } => {
                AgentErrorMapping::base("database_error", ErrorClass::Server, 1).unknown_effects()
            }
        }
    }

    /// Returns the canonical CLI exit code for this error.
    pub fn exit_code(&self) -> u8 {
        self.error_mapping().exit_code
    }
}

impl fmt::Display for KernelError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let code = self.error_mapping().code;
        match self {
            Self::InvalidArgument { field, message } => write!(f, "{code}: {field}: {message}"),
            Self::SafeIntegerOverflow {
                field,
                value_decimal,
            } => {
                write!(f, "{code}: {field} exceeds 2^53-1 ({value_decimal})")
            }
            Self::NullByteForbidden { field } => {
                write!(f, "{code}: {field} contains forbidden NUL byte")
            }
            Self::NonFiniteFloat { field } => write!(f, "{code}: {field} must be finite"),
            Self::UnauthorizedScope { message }
            | Self::NotFound { message }
            | Self::FactWithdrawn { message }
            | Self::Timeout { message, .. }
            | Self::OwnerUnavailable { message, .. }
            | Self::ReadOnlyTransaction { message }
            | Self::TransactionAborted { message }
            | Self::Conflict { message }
            | Self::IndexCorrupt { message }
            | Self::StoreCorrupt { message }
            | Self::IndexStaleOrRebuilding { message }
            | Self::IoFailure { message } => write!(f, "{code}: {message}"),
            Self::CapabilityUnsupported {
                capability,
                message,
            } => write!(f, "{code} ({capability}): {message}"),
            Self::ContractMismatch {
                expected,
                actual,
                message,
            } => {
                write!(f, "{code}: {message} (expected {expected}, got {actual})")
            }
            Self::InternalInvariant {
                correlation_id,
                message,
                ..
            } => {
                write!(f, "{code} [{correlation_id}]: {message}")
            }
            Self::KernelPoisoned { correlation_id } => {
                write!(
                    f,
                    "{code}: kernel poisoned by panic [{correlation_id}]; close and reopen required"
                )
            }
        }
    }
}

impl std::error::Error for KernelError {}
