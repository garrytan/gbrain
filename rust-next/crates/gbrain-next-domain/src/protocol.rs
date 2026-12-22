//! Canonical `snake_case` + `#[serde(deny_unknown_fields)]` wire protocol types
//! shared across the standalone CLI, stdio JSON-RPC MCP server, and Rust library API.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::access::{HandleTrustCeiling, WireAccessScope};
use crate::completeness::CompletenessReport;
use crate::counters::NativeCountersSnapshot;
use crate::errors::{AgentErrorMapping, KernelError};
use crate::memory::{AliasResolution, FactRecord};
use crate::primitives::{PageSlug, SafeText, SourceNamespace, TimestampUs};
use crate::vectors::VectorSpace;

/// Current contract ABI major version for `gbrain-next` M0.
pub const ABI_VERSION: u32 = 1;

/// Current wire schema format version.
pub const SCHEMA_FORMAT_VERSION: u32 = 1;

/// Canonical `snake_case` kernel command union rejecting any unknown wire fields.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(
    tag = "op",
    content = "params",
    rename_all = "snake_case",
    deny_unknown_fields
)]
pub enum KernelCommand {
    /// Returns ABI metadata, compile-time pinned `schemars` digest, vector spaces, and native counters.
    AbiInfo {},
    /// Runs standalone M0 self-diagnostics.
    Doctor {},
    /// Reads non-spoofable process-wide `AtomicU64` native execution counters (`W1`).
    StatsNativeCounters {},
    /// Lightweight round-trip echo proving native execution.
    Ping {
        /// NUL-free echo string.
        echo: SafeText,
    },
    /// Evaluates the fail-closed `CallerAccess` privacy lattice for a target policy ref.
    CheckAccess {
        /// Untrusted wire scope (defaults `remote: true`, `exclude_private: true`).
        scope: WireAccessScope,
        /// Target source namespace.
        target_source: SourceNamespace,
        /// Target page slug.
        target_slug: PageSlug,
        /// Interned `AclRef` index inside `PolicySetTable`.
        acl_ref: u32,
    },
    /// Evaluates TIM-37 briefing exclusion and deterministic salience scoring.
    SalienceScan {
        /// Untrusted wire scope.
        scope: WireAccessScope,
        /// Evaluation timestamp in UTC microseconds.
        as_of_us: TimestampUs,
        /// Optional slug prefix filter (explicit `"briefings"` opts into briefing pages).
        #[serde(default)]
        slug_prefix: Option<SafeText>,
        /// Maximum number of ranked rows returned (`1..=500`).
        limit: u32,
    },
    /// Evaluates active facts with supersession DAG, withdrawal fence, `NULL` valid-time,
    /// `W32` byte-order ties, and `W186` Unicode alias canonicalization.
    EvaluateFacts {
        /// Untrusted wire scope.
        scope: WireAccessScope,
        /// Point-in-time evaluation cutoff in UTC microseconds.
        as_of_us: TimestampUs,
        /// Optional query aliases resolved via `W186` Unicode normalization before matching.
        #[serde(default)]
        query_aliases: Vec<SafeText>,
    },
    /// Runs an exhaustive two-axis completeness set query (`KNOWLEDGE-280647 v1` / `HARN-1`).
    ExhaustiveSetQuery {
        /// Untrusted wire scope.
        scope: WireAccessScope,
        /// Point-in-time evaluation cutoff in UTC microseconds.
        as_of_us: TimestampUs,
        /// Logical universe fixture selector (`"complete_positive"`, `"proved_zero"`, `"incomplete_extraction"`, `"interrupted_pagination"`).
        universe: SafeText,
    },
    /// Registers and validates a multi-space `VectorSpace` descriptor (e.g., 1536-dim or 1024-dim).
    RegisterVectorSpace {
        /// Validated multi-space descriptor.
        space: VectorSpace,
    },
}

/// Runtime backend mode identifier.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum BackendKind {
    /// Standalone Direction B pure-Rust embedded engine/library (zero Bun).
    StandaloneEmbedded,
}

/// Handshake and contract metadata returned by `abi-info`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub struct AbiInfo {
    /// ABI version number.
    pub abi_version: u32,
    /// Wire schema format version.
    pub schema_format_version: u32,
    /// Backend runtime identity.
    pub backend: BackendKind,
    /// Crate version string.
    pub crate_version: String,
    /// Immutable trust ceiling bound on this handle.
    pub trust_ceiling: HandleTrustCeiling,
    /// Canonical FNV-1a 64-bit hex digest of the sorted `schemars` wire contract JSON Schema.
    pub schema_fingerprint_fnv1a: String,
    /// Target architecture/OS descriptor.
    pub build_target: String,
    /// Registered multi-space vector descriptors.
    pub vector_spaces: Vec<VectorSpace>,
    /// Current process-wide native `AtomicU64` execution counters snapshot.
    pub native_counters: NativeCountersSnapshot,
}

/// Individual self-check row inside `DoctorReport`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub struct DoctorCheck {
    /// Stable check identifier.
    pub name: String,
    /// Whether the check passed.
    pub ok: bool,
    /// Concise diagnostic detail.
    pub detail: String,
}

/// Structured diagnostic report returned by `gbrain-next doctor --json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub struct DoctorReport {
    /// Overall health boolean (true iff every check passed).
    pub ok: bool,
    /// ABI info snapshot.
    pub abi: AbiInfo,
    /// Individual diagnostic checks.
    pub checks: Vec<DoctorCheck>,
}

/// Ranked salience output row.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub struct SalienceEntry {
    /// Owning source namespace.
    pub source_id: SourceNamespace,
    /// Page slug.
    pub slug: PageSlug,
    /// Deterministic `f64` salience score.
    pub score: f64,
}

/// Result of `CheckAccess` (remote hidden rows return opaque `not_found` error instead).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub struct AccessCheckResult {
    /// Whether access was allowed.
    pub allowed: bool,
    /// Target source namespace.
    pub source_id: SourceNamespace,
    /// Target page slug.
    pub slug: PageSlug,
}

/// Result of `EvaluateFacts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub struct FactEvaluationResult {
    /// Active non-superseded, non-withdrawn facts in deterministic order.
    pub active_facts: Vec<FactRecord>,
    /// Unicode-normalized alias resolution results (`W186`).
    pub alias_resolutions: Vec<AliasResolution>,
    /// Number of candidate facts scanned (`W1`).
    pub rows_scanned: u64,
}

/// Canonical `snake_case` response payload union.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(
    tag = "kind",
    content = "data",
    rename_all = "snake_case",
    deny_unknown_fields
)]
pub enum KernelResponse {
    /// Response to `AbiInfo`.
    AbiInfo(AbiInfo),
    /// Response to `Doctor`.
    Doctor(DoctorReport),
    /// Response to `StatsNativeCounters`.
    NativeCounters(NativeCountersSnapshot),
    /// Response to `Ping`.
    Pong {
        /// Echoed safe text.
        echo: SafeText,
    },
    /// Response to `CheckAccess`.
    AccessCheck(AccessCheckResult),
    /// Response to `SalienceScan`.
    SalienceScan {
        /// Deterministically ranked entries (`score DESC, source_id ASC, slug ASC`).
        entries: Vec<SalienceEntry>,
        /// Total rows scanned (`W1`).
        rows_scanned: u64,
    },
    /// Response to `EvaluateFacts`.
    FactEvaluation(FactEvaluationResult),
    /// Response to `ExhaustiveSetQuery`.
    ExhaustiveSet(CompletenessReport),
    /// Response to `RegisterVectorSpace`.
    VectorSpaceRegistered {
        /// Confirmed vector space descriptor.
        space: VectorSpace,
        /// Total registered vector spaces.
        total_spaces: u32,
    },
}

/// Execution provenance metadata stamped on every wire response envelope.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub struct ResponseMeta {
    /// Backend that executed the command.
    pub backend: BackendKind,
    /// Proves the native Rust engine executed (`W1`).
    pub engine_executed: bool,
    /// ABI version.
    pub abi_version: u32,
    /// Elapsed execution time in microseconds.
    pub exec_us: u64,
    /// Process-wide native execution counters snapshot after this invocation.
    pub native_counters: NativeCountersSnapshot,
}

/// Canonical wire error envelope carrying both typed `KernelError` and `error-registry.ts` mapping.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub struct ErrorEnvelope {
    /// Always `false`.
    pub ok: bool,
    /// Canonical `error-registry.ts` code, class, retryability, side effects, and exit code.
    pub mapping: AgentErrorMapping,
    /// Structured typed `KernelError`.
    pub error: KernelError,
    /// Redacted human-readable message.
    pub message: String,
    /// Execution metadata.
    pub meta: ResponseMeta,
}

/// Canonical wire success envelope.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub struct SuccessEnvelope {
    /// Always `true`.
    pub ok: bool,
    /// Typed response payload.
    pub result: KernelResponse,
    /// Execution metadata.
    pub meta: ResponseMeta,
}

/// Top-level canonical JSON response envelope emitted by `execute_json`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum WireEnvelope {
    /// Successful invocation envelope.
    Success(SuccessEnvelope),
    /// Failed invocation envelope.
    Error(ErrorEnvelope),
}
