//! `gbrain-next-domain`: pure zero-IO domain types, fail-closed `CallerAccess`
//! privacy lattice, single-owner agent memory rules, two-axis completeness
//! contracts, and canonical `schemars` wire protocol.

pub mod access;
pub mod completeness;
pub mod counters;
pub mod errors;
pub mod memory;
pub mod primitives;
pub mod protocol;
pub mod redact;
pub mod schema;
pub mod vectors;

pub use access::{
    AccessScope, AclRef, AudienceEntry, CallerAccess, ChunkPolicyMeta, FolderCoverage,
    HandleTrustCeiling, LocalAuthority, LocalScope, MEMBER_PAGE_PREFIX, PageReaders, PolicyCaps,
    PolicySetTable, RemoteExecutionGuard, RemoteOnlyToken, RemotePolicy, RemoteScope, ScopedView,
    TrustCaller, WireAccessScope, WireCallerAccess,
};
pub use completeness::{
    AggregateCount, CompletenessAxes, CompletenessReport, CountStatus, ExactCount,
    GroundedEvidence, IncompleteReason, PredicateState,
};
pub use counters::{NativeCounters, NativeCountersSnapshot};
pub use errors::{
    AgentErrorMapping, ErrorClass, KernelError, OwnerUnavailableReason, SideEffects, TimeoutReason,
};
pub use memory::{
    AliasResolution, AliasTable, FINGERPRINT_PUNCTUATION, FactRecord, FactWithdrawal,
    MICROS_PER_DAY, RecencyDecayConfig, check_withdrawal_fence, compare_timestamp_tie_bytes,
    compute_recency_component, compute_salience_score, default_recency_decay_map, is_valid_at,
    legacy_claim_fingerprint_v0, normalize_alias, normalize_claim_fingerprint,
    normalize_lowered_claim, parse_withdrawn_tag, pg_fact_normalize, pg_fact_normalize_v1,
    resolve_active_facts, resolve_active_facts_with_chain, should_exclude_briefing,
    validate_supersession_dag,
};
pub use primitives::{
    ChunkId, ChunkTag, FactId, FactTag, LinkId, LinkTag, MAX_SAFE_I64, MAX_SAFE_INT, MIN_SAFE_I64,
    MemberId, NonEmptyVec, PageId, PageSlug, PageTag, Principal, QualifiedRuleId, RequestId,
    SafeId, SafeText, SafeU64, SourceNamespace, TimestampUs, TxToken, UnitWeight,
    is_valid_folder_prefix,
};
pub use protocol::{
    ABI_VERSION, AbiInfo, AccessCheckResult, BackendKind, DoctorCheck, DoctorReport, ErrorEnvelope,
    FactEvaluationResult, KernelCommand, KernelResponse, ResponseMeta, SCHEMA_FORMAT_VERSION,
    SalienceEntry, SuccessEnvelope, WireEnvelope,
};
pub use redact::{inert_text, redact_secrets_and_urls};
pub use schema::{
    EXPECTED_SCHEMA_FINGERPRINT_FNV1A, WireContractSchema, canonical_wire_schema_json,
    canonicalize_json, fnv1a_64, fnv1a_64_hex, wire_schema_fingerprint,
};
pub use vectors::{
    MAX_VECTOR_DIMS, VectorColumn, VectorElementType, VectorSpace, exact_cosine_f64,
};
