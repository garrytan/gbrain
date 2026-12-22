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
    /// `next`.
    pub next: String,
    /// `actor`.
    pub actor: String,
    /// `why`.
    pub why: String,
    /// `command`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    /// `user_message`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_message: Option<String>,
    /// `retry_after_ms`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after_ms: Option<u32>,
    /// `verify`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verify: Option<String>,
}

/// Remote-safe descriptor of a withdrawn or purged fact row (never contains claim text).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BlockedFactRef {
    /// 1-based row index inside `## Facts` when triggered by `put_page`/`edit_page`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub row_index: Option<u32>,
    /// 16-character lowercase hex prefix of the claim's fingerprint.
    pub fingerprint_prefix: String,
}

/// Wire-ready `AGENT_OPERATOR_v1` error envelope emitted by CLI `--json` and MCP `isError: true`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentErrorEnvelope {
    /// `contract_version`.
    pub contract_version: u32,
    /// `code`.
    pub code: String,
    /// `error`.
    pub error: String,
    /// `reason`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// `class`.
    pub class: Ec,
    /// `retryable`.
    pub retryable: bool,
    /// `max_retries`.
    pub max_retries: u8,
    /// `side_effects`.
    pub side_effects: SideEffects,
    /// `exit_code`.
    pub exit_code: u8,
    /// `message`.
    pub message: String,
    /// `context`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
    /// `correlation_id`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub correlation_id: Option<String>,
    /// `trace_path`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trace_path: Option<String>,
    /// `degraded`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub degraded: Option<String>,
    /// Remote-safe blocked fact reference (`fact_withdrawn` / `fact_purged`; zero claim text).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocked_fact: Option<BlockedFactRef>,
    /// `fix`.
    pub fix: ErrorFix,
    /// `docs_cmd`.
    pub docs_cmd: Vec<String>,
}

/// One entry in the standalone `gbrain-next` error registry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ErrorRegistryEntry {
    /// `code`.
    pub code: &'static str,
    /// `class`.
    pub class: Ec,
    /// `exit_code`.
    pub exit_code: u8,
    /// `retryable`.
    pub retryable: bool,
    /// `max_retries`.
    pub max_retries: u8,
    /// `summary`.
    pub summary: &'static str,
    /// `reasons`.
    pub reasons: &'static [&'static str],
    /// `fix_next`.
    pub fix_next: &'static str,
    /// `suggestion`.
    pub suggestion: &'static str,
    /// `shared_with_ts`.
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
    "engine_capability_missing" Caller 1 0 true "report" ["dense_vectors_m2b", "gst7000_assertions_m2a4", "history_diff_unavailable", "verb_not_in_keyless_m2a", "folder_acl_export", "member_owner_acl_export", "folder_acl_migration", "raw_pglite_heap"] => "Keyless engine omits the requested capability; nothing written." | "Use a supported keyless tool or PostgreSQL/PGLite brain.";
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
    "rust_fact_purged" Caller 1 0 false "report" ["fact_purged"] => "Previously purged claim cannot be saved again." | "Do not retry purged wording; ask before saving new wording.";
    "rust_next_contract_mismatch" Unavailable 1 0 false "tell_user_to_run" ["binary_version_mismatch", "durability_mismatch"] => "Schema digest or UDS owner binary_version/durability mismatched caller." | "Restart the running gbrain-next serve owner process.";
};

/// `lookup_error_code`.
pub fn lookup_error_code(code: &str) -> Option<&'static ErrorRegistryEntry> {
    ERROR_REGISTRY.iter().find(|e| e.code == code)
}
/// `all_error_codes`.
pub const fn all_error_codes() -> &'static [ErrorRegistryEntry] {
    ERROR_REGISTRY
}
fn sanitize_hex_prefix(raw: &str) -> String {
    raw.chars()
        .filter(char::is_ascii_hexdigit)
        .take(16)
        .map(|c| c.to_ascii_lowercase())
        .collect()
}
fn clean(raw: &str) -> String {
    let s = inert_text(&redact_secrets_and_urls(raw));
    if s.len() > 512 {
        s.chars().take(512).collect()
    } else {
        s
    }
}
fn scrub(raw: &str) -> String {
    clean(raw)
        .split_whitespace()
        .map(|tok| {
            let t = tok.trim_matches(&['\'', '"', '(', ')', ',', ';', ':'][..]);
            let p = t.starts_with(['/', '~'])
                || t.starts_with("./")
                || t.starts_with("../")
                || t.contains("/.gbrain")
                || t.contains("poison-")
                || (t.len() > 2 && t.as_bytes()[1] == b':' && t.as_bytes()[2] == b'\\');
            if p { "<redacted-path>" } else { tok }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ErrorInner {
    env: AgentErrorEnvelope,
    trace_path: Option<PathBuf>,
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

macro_rules! err_api {
    (reg $($name:ident($($arg:ident: $ty:ty),*) => $code:literal, $msg:expr, $rsn:expr, $ctx:expr;)*) => {
        /// `$`.
        $(#[doc = concat!("Constructs a `", $code, "` error.")] pub fn $name($($arg: $ty),*) -> Self { Self::reg($code, &$msg, $rsn, $ctx) })*
    };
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
        let env = AgentErrorEnvelope {
            contract_version: AGENT_OPERATOR_CONTRACT_VERSION,
            code: e.code.into(),
            error: e.code.into(),
            reason: reason.map(clean),
            class: e.class,
            retryable: e.retryable,
            max_retries: e.max_retries,
            side_effects: SideEffects::None,
            exit_code: e.exit_code,
            message: clean(msg),
            context: ctx.map(|c| clean(&c)),
            correlation_id: None,
            trace_path: None,
            degraded: None,
            blocked_fact: None,
            fix,
            docs_cmd: vec!["gbrain-next".into(), "errors".into(), e.code.into()],
        };
        Self(Box::new(ErrorInner {
            env,
            trace_path: None,
        }))
    }
    fn from_map(m: &AgentErrorMapping, msg: &str) -> Self {
        let mut e = Self::reg(&m.code, msg, m.reason.as_deref(), None);
        let env = &mut e.0.env;
        env.code.clone_from(&m.code);
        env.error.clone_from(&m.code);
        env.docs_cmd[2].clone_from(&m.code);
        (
            env.class,
            env.retryable,
            env.max_retries,
            env.side_effects,
            env.exit_code,
        ) = (
            m.class,
            m.retryable,
            m.max_retries,
            m.side_effects,
            m.exit_code,
        );
        env.fix.actor = actor_for(m.retryable, m.class).into();
        env.fix.retry_after_ms = m.retryable.then_some(DEFAULT_REBUILD_RETRY_AFTER_MS);
        env.fix.next = match (m.retryable, m.class) {
            (true, _) => "wait",
            (false, Ec::Consent) => "ask_user",
            _ => "report",
        }
        .into();
        e
    }
    err_api! { reg
        invalid_argument(field: impl AsRef<str>, msg: impl AsRef<str>) => "invalid_params", format!("invalid argument '{}': {}", clean(field.as_ref()), msg.as_ref()), None, Some(format!("field={}", clean(field.as_ref())));
        permission_denied(msg: impl AsRef<str>) => "permission_denied", msg.as_ref(), Some("scope_widening_refused"), None;
        capability_unsupported(cap: &str, msg: &str) => "engine_capability_missing", format!("engine_capability_missing ({}): {msg}", clean(cap)), Some(&clean(cap)), Some(format!("capability={}", clean(cap)));
        contract_mismatch(reason: &str, msg: &str) => "rust_next_contract_mismatch", msg, Some(reason), None;
        unknown_tool(name: &str) => "unknown_tool", format!("unknown MCP tool '{}'", clean(name)), None, None;
        corrupt(msg: impl AsRef<str>) => "rust_next_store_corrupt", msg.as_ref(), None, None;
        conflict(msg: impl AsRef<str>) => "invalid_params", msg.as_ref(), Some("conflict"), None;
    }
    /// `confirmation_required`.
    pub fn confirmation_required(reason: &str, user_msg: &str, cmd: Option<String>) -> Self {
        let um = clean(user_msg);
        let mut e = Self::reg("confirmation_required", &um, Some(reason), None);
        let f = &mut e.0.env.fix;
        (f.command, f.user_message, f.verify) =
            (cmd, Some(um), Some("gbrain-next doctor --json".into()));
        e
    }
    /// `not_found`.
    pub fn not_found(ctx: Option<String>) -> Self {
        let mut e = Self::reg("not_found", "resource not found or not visible", None, ctx);
        e.0.env.fix.command = Some("gbrain-next list --json".into());
        e
    }
    /// `owner_unavailable`.
    pub fn owner_unavailable(msg: impl AsRef<str>, unknown: bool) -> Self {
        let rsn = if unknown {
            "outcome_unknown"
        } else {
            "not_sent"
        };
        let mut e = Self::reg("owner_unavailable", msg.as_ref(), Some(rsn), None);
        if unknown {
            let env = &mut e.0.env;
            env.class = Ec::Unavailable;
            (env.retryable, env.max_retries, env.side_effects) = (false, 0, SideEffects::Unknown);
            (env.fix.next, env.fix.retry_after_ms, env.fix.actor) =
                ("report".into(), None, "operator".into());
        }
        e
    }
    /// `io`.
    pub fn io(ctx: &str, msg: impl AsRef<str>) -> Self {
        let mut e = Self::reg(
            "database_error",
            &format!("{ctx}: {}", msg.as_ref()),
            None,
            Some(ctx.into()),
        );
        e.0.env.side_effects = SideEffects::Unknown;
        e
    }
    /// Constructs a canonical `fact_withdrawn` refusal carrying only remote-safe `{ row_index, fingerprint_prefix }` (zero claim text).
    pub fn fact_withdrawn(row_index: Option<u32>, fingerprint_prefix: &str) -> Self {
        let pfx = sanitize_hex_prefix(fingerprint_prefix);
        let ctx = row_index.map_or_else(
            || format!("fingerprint_prefix={pfx}"),
            |r| format!("row_index={r} fingerprint_prefix={pfx}"),
        );
        let mut e = Self::reg(
            "fact_withdrawn",
            "claim previously withdrawn",
            None,
            Some(ctx),
        );
        e.0.env.blocked_fact = Some(BlockedFactRef {
            row_index,
            fingerprint_prefix: pfx,
        });
        e
    }
    /// Constructs a canonical `fact_purged` refusal carrying only remote-safe `{ row_index, fingerprint_prefix }` (zero claim text).
    pub fn fact_purged(row_index: Option<u32>, fingerprint_prefix: &str) -> Self {
        let pfx = sanitize_hex_prefix(fingerprint_prefix);
        let ctx = row_index.map_or_else(
            || format!("fingerprint_prefix={pfx}"),
            |r| format!("row_index={r} fingerprint_prefix={pfx}"),
        );
        let mut e = Self::reg(
            "rust_fact_purged",
            "claim previously purged",
            Some("fact_purged"),
            Some(ctx),
        );
        e.0.env.blocked_fact = Some(BlockedFactRef {
            row_index,
            fingerprint_prefix: pfx,
        });
        e
    }
    /// Sets `fix.command` on this error.
    #[must_use]
    pub fn with_fix_command(mut self, command: impl Into<String>) -> Self {
        self.0.env.fix.command = Some(clean(&command.into()));
        self
    }
    /// `poisoned`.
    pub fn poisoned(corr_id: &str, trace_path: Option<PathBuf>, msg: &str) -> Self {
        let mut e = Self::reg(
            "rust_next_kernel_poisoned",
            msg,
            None,
            Some("fsyncgate_handle_poisoned".into()),
        );
        e.0.trace_path = trace_path;
        let env = &mut e.0.env;
        (env.side_effects, env.correlation_id, env.fix.command) = (
            SideEffects::Unknown,
            Some(clean(corr_id)),
            Some("gbrain-next doctor --json".into()),
        );
        e
    }
    /// `code`.
    pub fn code(&self) -> &str {
        &self.0.env.code
    }
    /// `reason`.
    pub fn reason(&self) -> Option<&str> {
        self.0.env.reason.as_deref()
    }
    /// `class`.
    pub const fn class(&self) -> Ec {
        self.0.env.class
    }
    /// `is_retryable`.
    pub const fn is_retryable(&self) -> bool {
        self.0.env.retryable
    }
    /// `max_retries`.
    pub const fn max_retries(&self) -> u8 {
        self.0.env.max_retries
    }
    /// `side_effects`.
    pub const fn side_effects(&self) -> SideEffects {
        self.0.env.side_effects
    }
    /// `exit_code`.
    pub const fn exit_code(&self) -> u8 {
        self.0.env.exit_code
    }
    /// `context`.
    pub fn context(&self) -> Option<&str> {
        self.0.env.context.as_deref()
    }
    /// `trace_path`.
    pub fn trace_path(&self) -> Option<&Path> {
        self.0.trace_path.as_deref()
    }
    /// `correlation_id`.
    pub fn correlation_id(&self) -> Option<&str> {
        self.0.env.correlation_id.as_deref()
    }
    /// `fix`.
    pub const fn fix(&self) -> &ErrorFix {
        &self.0.env.fix
    }

    /// Renders a wire-safe `AGENT_OPERATOR_v1` envelope (scrubs paths and omits `trace_path` when `remote`).
    pub fn to_envelope(&self, remote: bool) -> AgentErrorEnvelope {
        let mut env = self.0.env.clone();
        if remote {
            (env.message, env.context, env.trace_path) = (scrub(&env.message), None, None);
            (env.fix.command, env.fix.why) = (None, scrub(&env.fix.why));
            env.fix.user_message = env.fix.user_message.as_deref().map(scrub);
            env.fix.verify = env.fix.verify.as_deref().map(scrub);
        } else {
            env.trace_path = self
                .0
                .trace_path
                .as_ref()
                .map(|p| clean(&p.display().to_string()));
        }
        env
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.0.env.code, self.0.env.message)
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
                e.0.env.context = remediation.map(|r| clean(&r));
                let cmd = match reason {
                    StoreUnreadableReason::DurabilityUnsupported => {
                        e.0.env.fix.next = "ask_user".into();
                        e.0.env.fix.user_message =
                            Some("Allow --durability barrier (durable=false)?".into());
                        "gbrain-next init --durability barrier"
                    }
                    StoreUnreadableReason::StoreMissing => "gbrain-next init",
                    _ => "gbrain-next doctor --json",
                };
                e.0.env.fix.command = Some(cmd.into());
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
                (
                    e.0.env.max_retries,
                    e.0.env.degraded,
                    e.0.env.fix.retry_after_ms,
                ) = (
                    max_retries,
                    Some(DEGRADED_INDEX_REBUILDING.into()),
                    Some(retry_after_ms),
                );
                e
            }
            IndexError::Corrupt { message } => {
                Self::reg("rust_next_index_corrupt", &message, None, None)
                    .with_fix_command("gbrain-next index compact --full")
            }
            IndexError::InvalidArgument { field, message } => {
                Self::invalid_argument(field, message)
            }
            IndexError::Storage(s) => s.into(),
            IndexError::IoFailure { message } => Self::io("index", message),
            IndexError::Cancelled => {
                Self::reg("cancelled", "compaction cancelled", Some("sigint"), None)
            }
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
                e.0.env.correlation_id = Some(clean(&correlation_id));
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
