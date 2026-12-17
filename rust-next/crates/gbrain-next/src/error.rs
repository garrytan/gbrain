//! Library-safe `Error`, `AGENT_OPERATOR_v1` envelopes, and standalone error registry.

use std::fmt;
use std::path::{Path, PathBuf};

use gbrain_next_domain::{
    AgentErrorMapping, ErrorClass as Ec, KernelError, SideEffects, inert_text,
    redact_secrets_and_urls,
};
use gbrain_next_index::{
    DEFAULT_REBUILD_MAX_RETRIES, DEFAULT_REBUILD_RETRY_AFTER_MS, DEGRADED_INDEX_REBUILDING,
    IndexError,
};
use gbrain_next_storage::{StorageError, StoreUnreadableReason};
use serde::{Deserialize, Serialize};

/// Canonical `AGENT_OPERATOR_v1` contract version.
pub const AGENT_OPERATOR_CONTRACT_VERSION: u32 = 1;

/// Structured `AGENT_OPERATOR_v1` remediation block.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ErrorFix {
    /// Action (`run`, `ask_user`, `tell_user_to_run`, `wait`, `report`).
    pub next: String,
    /// Actor (`agent`, `user`, `operator`).
    pub actor: String,
    /// Why this remediation applies.
    pub why: String,
    /// Optional CLI command string.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    /// Optional user-facing consent message.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_message: Option<String>,
    /// Optional retry delay in ms.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after_ms: Option<u32>,
    /// Optional read-only verify command.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verify: Option<String>,
}

/// Wire-ready `AGENT_OPERATOR_v1` error envelope emitted by CLI `--json` and MCP `isError: true`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentErrorEnvelope {
    /// Contract version (`1`).
    pub contract_version: u32,
    /// Canonical `snake_case` error code.
    pub code: String,
    /// Legacy alias mirroring `code`.
    pub error: String,
    /// Closed-vocabulary reason.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// Canonical error class.
    pub class: Ec,
    /// Whether retrying with the same `request_id` is safe.
    pub retryable: bool,
    /// Maximum automatic retry bound.
    pub max_retries: u8,
    /// Side-effect guarantee.
    pub side_effects: SideEffects,
    /// Coarse CLI exit code.
    pub exit_code: u8,
    /// Sanitized diagnostic message.
    pub message: String,
    /// Sanitized context (omitted when `remote`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
    /// Correlation id.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub correlation_id: Option<String>,
    /// Local diagnostic trace path (omitted when `remote`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trace_path: Option<String>,
    /// Optional degraded stamp.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub degraded: Option<String>,
    /// Remediation block.
    pub fix: ErrorFix,
    /// Offline registry lookup command.
    pub docs_cmd: Vec<String>,
}

/// One entry in the standalone `gbrain-next` error registry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ErrorRegistryEntry {
    /// Canonical `snake_case` error code.
    pub code: &'static str,
    /// Canonical error class.
    pub class: Ec,
    /// Default CLI exit code.
    pub exit_code: u8,
    /// Whether retrying is safe.
    pub retryable: bool,
    /// Automatic retry ceiling.
    pub max_retries: u8,
    /// One-sentence summary.
    pub summary: &'static str,
    /// Closed-vocabulary `reason` values.
    pub reasons: &'static [&'static str],
    /// Default `fix.next` action.
    pub fix_next: &'static str,
    /// Actionable suggestion.
    pub suggestion: &'static str,
    /// True iff shared with TypeScript `src/core/error-registry.ts`.
    pub shared_with_ts: bool,
}

macro_rules! entries {
    ($($c:literal $cl:ident $ex:literal $mr:tt $sh:literal $nx:literal [$($r:literal),*] => $sum:literal | $sug:literal;)*) => {
        &[$(ErrorRegistryEntry {
            code: $c, class: Ec::$cl, exit_code: $ex, retryable: $mr > 0, max_retries: $mr,
            summary: $sum, reasons: &[$($r),*], fix_next: $nx, suggestion: $sug, shared_with_ts: $sh,
        }),*]
    };
}

/// Complete standalone error registry for `gbrain-next`.
pub const ERROR_REGISTRY: &[ErrorRegistryEntry] = entries! {
    "invalid_params" Caller 2 0 true "run" ["read_only_tx", "tx_aborted", "conflict", "batch_limit_exceeded"] => "Parameter missing, wrong type, or violated a constraint." | "Fix argument or inspect gbrain-next --help.";
    "not_found" Caller 1 0 true "run" [] => "Resource does not exist or is not visible to this caller." | "Verify slug/source with list_pages or find_pages.";
    "permission_denied" HostOnly 1 0 true "report" ["scope_widening_refused"] => "Caller is not authorized for the operation or trust ceiling." | "Run locally via CLI or use an authorized host-bound credential.";
    "confirmation_required" Consent 3 0 true "ask_user" ["purge_confirmation_required", "takeover_confirmation_required"] => "Explicit user consent required before mutating state; nothing changed." | "Relay fix.user_message and re-run only after approval.";
    "engine_capability_missing" Caller 1 0 true "report" ["dense_vectors_m2b", "gst7000_assertions_m2a4", "history_diff_unavailable", "verb_not_in_keyless_m2a"] => "Keyless engine omits the requested capability; nothing written." | "Use a supported keyless tool or PostgreSQL/PGLite brain.";
    "fact_withdrawn" Caller 1 0 true "report" [] => "Previously forgotten claim cannot be resurrected verbatim." | "Do not retry withdrawn wording; ask before saving new wording.";
    "unknown_tool" Caller 1 0 true "run" [] => "Named MCP tool does not exist or is not callable on this surface." | "Call tools/list to inspect available tools.";
    "timeout" Retryable 124 3 true "wait" ["not_sent", "not_started"] => "Operation did not start or finish within its deadline." | "Retry with same request_id on not_sent/not_started.";
    "cancelled" Caller 130 0 true "ask_user" ["sigint"] => "Command was interrupted before completion." | "Check write-request status before re-running.";
    "owner_unavailable" Retryable 1 3 true "wait" ["not_sent", "outcome_unknown"] => "Brain owner socket or writer lane is unavailable." | "Retry on not_sent; inspect get_write_request on outcome_unknown.";
    "database_error" Server 1 0 true "report" [] => "Underlying storage or filesystem I/O failed." | "Run gbrain-next doctor --json and inspect disk/permissions.";
    "internal_error" Server 1 0 true "report" [] => "Internal invariant or isolated panic occurred." | "Report correlation_id and run gbrain-next doctor --json.";
    "rust_store_locked" Retryable 1 3 false "wait" ["writer_lock_held"] => "Another gbrain-next writer holds .gbrain-owner.lock." | "Retry shortly, use --readonly, or connect through gbrain-next serve.";
    "rust_store_unreadable" HostOnly 1 0 false "report" ["durability_unsupported", "unsupported_format_version", "missing_format_meta", "store_missing", "integrity_failed"] => "Store cannot be opened under durability or format contract." | "Ask user before --durability barrier; run init on store_missing.";
    "rust_next_store_corrupt" HostOnly 1 0 false "report" [] => "Corruption detected in store.redb bytes or LZ4 blocks." | "Run gbrain-next doctor --json and restore from verified export.";
    "rust_index_rebuilding" Unavailable 1 DEFAULT_REBUILD_MAX_RETRIES false "wait" [] => "Derived BM25 lexical index is rebuilding from store.redb." | "Wait retry_after_ms and retry the same query.";
    "rust_next_index_corrupt" HostOnly 1 0 false "report" [] => "Derived BM25 index failed verification and could not rebuild." | "Run gbrain-next doctor --json and inspect store integrity.";
    "rust_next_kernel_poisoned" HostOnly 1 0 false "report" [] => "Brain handle was poisoned after CommitError, fsync EIO, or panic." | "Close and reopen handle so the d33 recovery barrier runs.";
    "rust_next_contract_mismatch" Unavailable 1 0 false "tell_user_to_run" ["binary_version_mismatch"] => "Schema digest or UDS owner binary_version mismatched caller." | "Restart the running gbrain-next serve owner process.";
};

/// Looks up one code in the standalone `gbrain-next` error registry.
pub fn lookup_error_code(code: &str) -> Option<&'static ErrorRegistryEntry> {
    ERROR_REGISTRY.iter().find(|e| e.code == code)
}
/// Returns all entries in the standalone `gbrain-next` error registry.
pub const fn all_error_codes() -> &'static [ErrorRegistryEntry] {
    ERROR_REGISTRY
}

fn clean(raw: &str) -> String {
    inert_text(&redact_secrets_and_urls(raw))
}
fn scrub(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for tok in raw.split_whitespace() {
        if !out.is_empty() {
            out.push(' ');
        }
        let t = tok.trim_matches(&['\'', '"', '(', ')', ',', ';', ':'][..]);
        let r = t.starts_with('/')
            || t.starts_with("~/")
            || t.contains("/.gbrain")
            || t.contains("poison-");
        out.push_str(if r { "<redacted-path>" } else { tok });
    }
    out
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ErrorInner {
    code: String,
    reason: Option<String>,
    class: Ec,
    retryable: bool,
    max_retries: u8,
    side_effects: SideEffects,
    exit_code: u8,
    message: String,
    context: Option<String>,
    trace_path: Option<PathBuf>,
    correlation_id: Option<String>,
    degraded: Option<String>,
    fix: ErrorFix,
}

/// Library-safe boxed typed error (`size_of::<Error>() == 8`, `Send + Sync + 'static`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Error(Box<ErrorInner>);

const fn actor_for(retryable: bool, class: Ec) -> &'static str {
    if retryable || matches!(class, Ec::Caller) {
        "agent"
    } else if matches!(class, Ec::Consent) {
        "user"
    } else {
        "operator"
    }
}

impl Error {
    fn reg(code: &str, msg: &str, reason: Option<&str>, ctx: Option<String>) -> Self {
        let e = lookup_error_code(code).unwrap_or(&ERROR_REGISTRY[11]);
        let fix = ErrorFix {
            next: e.fix_next.into(),
            actor: actor_for(e.retryable, e.class).into(),
            why: e.summary.into(),
            retry_after_ms: e.retryable.then_some(DEFAULT_REBUILD_RETRY_AFTER_MS),
            ..ErrorFix::default()
        };
        Self(Box::new(ErrorInner {
            code: e.code.into(),
            reason: reason.map(clean),
            class: e.class,
            retryable: e.retryable,
            max_retries: e.max_retries,
            side_effects: SideEffects::None,
            exit_code: e.exit_code,
            message: clean(msg),
            context: ctx.map(|c| clean(&c)),
            trace_path: None,
            correlation_id: None,
            degraded: None,
            fix,
        }))
    }
    fn from_map(m: &AgentErrorMapping, msg: &str) -> Self {
        let mut e = Self::reg(&m.code, msg, m.reason.as_deref(), None);
        e.0.code.clone_from(&m.code);
        e.0.class = m.class;
        e.0.retryable = m.retryable;
        e.0.max_retries = m.max_retries;
        e.0.side_effects = m.side_effects;
        e.0.exit_code = m.exit_code;
        e.0.fix.actor = actor_for(m.retryable, m.class).into();
        if m.retryable {
            e.0.fix.next = "wait".into();
            e.0.fix.retry_after_ms = Some(DEFAULT_REBUILD_RETRY_AFTER_MS);
        }
        e
    }
    /// Caller validation error (`invalid_params`, exit 2).
    pub fn invalid_argument(field: impl AsRef<str>, msg: impl AsRef<str>) -> Self {
        let f = clean(field.as_ref());
        let text = format!("invalid argument '{f}': {}", msg.as_ref());
        Self::reg("invalid_params", &text, None, Some(format!("field={f}")))
    }
    /// Consent refusal (`confirmation_required`, exit 3).
    pub fn confirmation_required(reason: &str, user_msg: &str, cmd: Option<String>) -> Self {
        let um = clean(user_msg);
        let mut e = Self::reg("confirmation_required", &um, Some(reason), None);
        e.0.fix.command = cmd;
        e.0.fix.user_message = Some(um);
        e.0.fix.verify = Some("gbrain-next doctor --json".into());
        e
    }
    /// Opaque not-found error (`not_found`, exit 1).
    pub fn not_found(ctx: Option<String>) -> Self {
        let mut e = Self::reg("not_found", "resource not found or not visible", None, ctx);
        e.0.fix.command = Some("gbrain-next list --json".into());
        e
    }
    /// Permission refusal (`permission_denied`, exit 1).
    pub fn permission_denied(msg: impl AsRef<str>) -> Self {
        Self::reg(
            "permission_denied",
            msg.as_ref(),
            Some("scope_widening_refused"),
            None,
        )
    }
    /// Explicit capability refusal (`engine_capability_missing`, exit 1).
    pub fn capability_unsupported(cap: &str, msg: &str) -> Self {
        let c = clean(cap);
        let text = format!("engine_capability_missing ({c}): {msg}");
        Self::reg(
            "engine_capability_missing",
            &text,
            Some(&c),
            Some(format!("capability={c}")),
        )
    }
    /// Contract or UDS `binary_version` mismatch (`rust_next_contract_mismatch`, exit 1).
    pub fn contract_mismatch(reason: &str, msg: &str) -> Self {
        Self::reg("rust_next_contract_mismatch", msg, Some(reason), None)
    }
    /// Storage or filesystem I/O failure (`database_error`, exit 1).
    pub fn io(ctx: &str, msg: impl AsRef<str>) -> Self {
        let mut e = Self::reg(
            "database_error",
            &format!("{ctx}: {}", msg.as_ref()),
            None,
            Some(ctx.into()),
        );
        e.0.side_effects = SideEffects::Unknown;
        e
    }
    /// Poisoned-handle error (`rust_next_kernel_poisoned`, exit 1; NEVER exits process).
    pub fn poisoned(corr_id: &str, trace_path: Option<PathBuf>, msg: &str) -> Self {
        let mut e = Self::reg(
            "rust_next_kernel_poisoned",
            msg,
            None,
            Some("fsyncgate_handle_poisoned".into()),
        );
        e.0.side_effects = SideEffects::Unknown;
        e.0.trace_path = trace_path;
        e.0.correlation_id = Some(clean(corr_id));
        e.0.fix.command = Some("gbrain-next doctor --json".into());
        e
    }
    /// Canonical `snake_case` error code.
    pub fn code(&self) -> &str {
        &self.0.code
    }
    /// Optional closed-vocabulary reason.
    pub fn reason(&self) -> Option<&str> {
        self.0.reason.as_deref()
    }
    /// Canonical error class.
    pub const fn class(&self) -> Ec {
        self.0.class
    }
    /// Whether retrying with the same `request_id` is safe.
    pub const fn is_retryable(&self) -> bool {
        self.0.retryable
    }
    /// Maximum automatic retry bound.
    pub const fn max_retries(&self) -> u8 {
        self.0.max_retries
    }
    /// Side-effect guarantee.
    pub const fn side_effects(&self) -> SideEffects {
        self.0.side_effects
    }
    /// Coarse CLI exit code.
    pub const fn exit_code(&self) -> u8 {
        self.0.exit_code
    }
    /// Optional sanitized context.
    pub fn context(&self) -> Option<&str> {
        self.0.context.as_deref()
    }
    /// Local path to a `poison-<id>.json` trace if present.
    pub fn trace_path(&self) -> Option<&Path> {
        self.0.trace_path.as_deref()
    }
    /// Optional correlation id.
    pub fn correlation_id(&self) -> Option<&str> {
        self.0.correlation_id.as_deref()
    }
    /// Structured remediation recommendation.
    pub const fn fix(&self) -> &ErrorFix {
        &self.0.fix
    }

    /// Renders a wire-safe `AGENT_OPERATOR_v1` envelope (scrubs paths and omits `trace_path` when `remote`).
    pub fn to_envelope(&self, remote: bool) -> AgentErrorEnvelope {
        let e = &self.0;
        let mut fix = e.fix.clone();
        if remote {
            fix.command = None;
            fix.why = scrub(&fix.why);
            fix.user_message = fix.user_message.as_deref().map(scrub);
            fix.verify = fix.verify.as_deref().map(scrub);
        }
        let tp = e
            .trace_path
            .as_ref()
            .map(|p| clean(&p.display().to_string()));
        AgentErrorEnvelope {
            contract_version: AGENT_OPERATOR_CONTRACT_VERSION,
            code: e.code.clone(),
            error: e.code.clone(),
            reason: e.reason.clone(),
            class: e.class,
            retryable: e.retryable,
            max_retries: e.max_retries,
            side_effects: e.side_effects,
            exit_code: e.exit_code,
            message: if remote {
                scrub(&e.message)
            } else {
                e.message.clone()
            },
            context: if remote { None } else { e.context.clone() },
            correlation_id: e.correlation_id.clone(),
            trace_path: if remote { None } else { tp },
            degraded: e.degraded.clone(),
            fix,
            docs_cmd: vec!["gbrain-next".into(), "errors".into(), e.code.clone()],
        }
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.0.code, self.0.message)
    }
}
impl std::error::Error for Error {}

impl From<StorageError> for Error {
    fn from(err: StorageError) -> Self {
        let (m, msg) = (err.error_mapping(), err.to_string());
        match err {
            StorageError::KernelPoisoned {
                correlation_id,
                trace_path,
                message,
            } => Self::poisoned(&correlation_id, trace_path, &message),
            StorageError::NotFound => Self::not_found(None),
            StorageError::UnauthorizedScope { message } => Self::permission_denied(message),
            StorageError::StoreUnreadable {
                reason,
                message,
                remediation,
            } => {
                let mut e = Self::from_map(&m, &message);
                e.0.context = remediation.map(|r| clean(&r));
                let (cmd, ask) = match reason {
                    StoreUnreadableReason::DurabilityUnsupported => (
                        "gbrain-next init --durability barrier",
                        Some("Allow --durability barrier (durable=false)?".into()),
                    ),
                    StoreUnreadableReason::StoreMissing => ("gbrain-next init", None),
                    _ => ("gbrain-next doctor --json", None),
                };
                e.0.fix.command = Some(cmd.into());
                e.0.fix.user_message = ask;
                e
            }
            _ => Self::from_map(&m, &msg),
        }
    }
}

impl From<IndexError> for Error {
    fn from(err: IndexError) -> Self {
        match err {
            IndexError::Rebuilding {
                retry_after_ms,
                max_retries,
                message,
            } => {
                let mut e = Self::reg("rust_index_rebuilding", &message, None, None);
                e.0.max_retries = max_retries;
                e.0.degraded = Some(DEGRADED_INDEX_REBUILDING.into());
                e.0.fix.retry_after_ms = Some(retry_after_ms);
                e
            }
            IndexError::Corrupt { message } => {
                Self::reg("rust_next_index_corrupt", &message, None, None)
            }
            IndexError::InvalidArgument { field, message } => {
                Self::invalid_argument(field, message)
            }
            IndexError::Storage(s) => s.into(),
            IndexError::IoFailure { message } => Self::io("index", message),
        }
    }
}

impl From<KernelError> for Error {
    fn from(err: KernelError) -> Self {
        let (m, msg) = (err.error_mapping(), err.to_string());
        match err {
            KernelError::KernelPoisoned { correlation_id } => {
                Self::poisoned(&correlation_id, None, "kernel poisoned; reopen required")
            }
            KernelError::NotFound { .. } => Self::not_found(None),
            KernelError::UnauthorizedScope { message } => Self::permission_denied(message),
            KernelError::InternalInvariant { correlation_id, .. } => {
                let mut e = Self::from_map(&m, &msg);
                e.0.correlation_id = Some(clean(&correlation_id));
                e
            }
            _ => Self::from_map(&m, &msg),
        }
    }
}

impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        Self::io("io", e.to_string())
    }
}
macro_rules! redb_from {
    ($($t:ty),+) => { $(impl From<$t> for Error { fn from(e: $t) -> Self { StorageError::from(e).into() } })+ };
}
redb_from!(redb::StorageError, redb::TableError, redb::TransactionError);
