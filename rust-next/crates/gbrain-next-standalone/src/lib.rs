//! `gbrain-next-standalone`: zero-Bun, zero-Node, zero-Tokio standalone Rust
//! library, native CLI, and stdio JSON-RPC MCP server for Direction B (M0).

/// Embedded git short SHA captured at build time (`"unknown"` when git is unavailable).
pub const BUILD_GIT_SHA: &str = env!("GBRAIN_NEXT_GIT_SHA");

/// Canonical version string (`CARGO_PKG_VERSION` + build git SHA) for `--version`.
pub fn build_version_string() -> String {
    format!(
        "gbrain-next {} ({})",
        env!("CARGO_PKG_VERSION"),
        BUILD_GIT_SHA
    )
}

pub mod bench;
pub mod cli;
pub mod mcp;
pub mod migrate;
pub mod setup;
pub mod stdio_rpc;

use std::any::Any;
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::File;
use std::io::Read;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Condvar, Mutex, Once, RwLock};
use std::time::Instant;

use gbrain_next_domain::{
    ABI_VERSION, AbiInfo, AccessCheckResult, AclRef, AliasTable, BackendKind, ChunkPolicyMeta,
    CompletenessAxes, CompletenessReport, DoctorCheck, DoctorReport,
    EXPECTED_SCHEMA_FINGERPRINT_FNV1A, ErrorEnvelope, FactEvaluationResult, FactId, FactRecord,
    GroundedEvidence, HandleTrustCeiling, IncompleteReason, KernelCommand, KernelError,
    KernelResponse, NativeCounters, OwnerUnavailableReason, PageReaders, PageSlug, PolicySetTable,
    PredicateState, Principal, QualifiedRuleId, RecencyDecayConfig, ResponseMeta,
    SCHEMA_FORMAT_VERSION, SafeText, SalienceEntry, SourceNamespace, SuccessEnvelope, TimestampUs,
    TrustCaller, TxToken, VectorSpace, WireAccessScope, WireCallerAccess, WireEnvelope,
    compare_timestamp_tie_bytes, compute_salience_score, default_recency_decay_map, inert_text,
    redact_secrets_and_urls, resolve_active_facts_with_chain, should_exclude_briefing,
    validate_supersession_dag, wire_schema_fingerprint,
};

static NEXT_CORRELATION_SEQ: AtomicU64 = AtomicU64::new(1);

thread_local! {
    static THREAD_IN_FLIGHT: RefCell<BTreeMap<usize, usize>> = const { RefCell::new(BTreeMap::new()) };
    static ISOLATED_PANIC_DEPTH: Cell<usize> = const { Cell::new(0) };
}

struct IsolatedPanicGuard;

impl IsolatedPanicGuard {
    fn enter() -> Self {
        install_isolated_panic_hook();
        ISOLATED_PANIC_DEPTH.with(|depth| depth.set(depth.get().saturating_add(1)));
        Self
    }
}

impl Drop for IsolatedPanicGuard {
    fn drop(&mut self) {
        ISOLATED_PANIC_DEPTH.with(|depth| depth.set(depth.get().saturating_sub(1)));
    }
}

fn install_isolated_panic_hook() {
    static INSTALL: Once = Once::new();
    INSTALL.call_once(|| {
        let prev = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            if ISOLATED_PANIC_DEPTH.with(Cell::get) > 0 {
                return;
            }
            prev(info);
        }));
    });
}

/// Maximum number of vector spaces registered on a single kernel handle.
pub const MAX_VECTOR_SPACES: usize = 64;

/// Panic-safe wrapper around secret redaction and agent-marker neutralization.
pub fn safe_redact_inert(input: &str) -> String {
    let _panic_guard = IsolatedPanicGuard::enter();
    catch_unwind(AssertUnwindSafe(|| {
        inert_text(&redact_secrets_and_urls(input))
    }))
    .unwrap_or_else(|_| "redacted diagnostic message".to_owned())
}

fn safe_sanitize_error(error: &KernelError) -> KernelError {
    let _panic_guard = IsolatedPanicGuard::enter();
    catch_unwind(AssertUnwindSafe(|| error.sanitized())).unwrap_or_else(|_| {
        KernelError::InternalInvariant {
            correlation_id: "gnx-sanitize-fallback".to_owned(),
            message: "internal diagnostic redacted".to_owned(),
            write_in_progress: false,
        }
    })
}

/// Configuration for opening a `StandaloneKernel`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KernelConfig {
    /// Immutable handle trust ceiling (`LocalFull` for local CLI, `RemoteOnly` for MCP).
    pub trust_ceiling: HandleTrustCeiling,
    /// Optional expected FNV-1a schema digest checked fail-closed at `open()`.
    pub expected_schema_fingerprint: Option<String>,
}

impl KernelConfig {
    /// Local CLI handle configuration (`HandleTrustCeiling::LocalFull`).
    pub const fn local_cli() -> Self {
        Self {
            trust_ceiling: HandleTrustCeiling::LocalFull,
            expected_schema_fingerprint: None,
        }
    }

    /// Remote/MCP handle configuration (`HandleTrustCeiling::RemoteOnly`).
    pub const fn remote_mcp() -> Self {
        Self {
            trust_ceiling: HandleTrustCeiling::RemoteOnly,
            expected_schema_fingerprint: None,
        }
    }
}

#[derive(Debug, Clone)]
struct SalienceFixtureRow {
    acl_ref: AclRef,
    source_id: SourceNamespace,
    slug: PageSlug,
    emotional_weight: f64,
    take_count: u64,
    effective_us: TimestampUs,
}

#[derive(Debug, Clone)]
struct ScopedFactRow {
    acl_ref: AclRef,
    fact: FactRecord,
}

#[derive(Debug, Clone)]
struct ScopedAliasRow {
    acl_ref: AclRef,
    alias: String,
    canonical_entity_id: SafeText,
}

#[derive(Debug, Clone)]
struct ScopedUniverseRow {
    acl_ref: AclRef,
    recorded_at: TimestampUs,
    entity_id: SafeText,
    state: PredicateState,
    evidence: Option<GroundedEvidence>,
}

#[derive(Debug, Default)]
struct LifecycleState {
    closed: bool,
    in_flight: usize,
}

/// Zero-Bun standalone M0 kernel implementing immutable `HandleTrustCeiling`,
/// panic isolation + kernel poisoning, secret/URL redaction, and non-spoofable
/// `AtomicU64` native execution counters.
pub struct StandaloneKernel {
    trust_ceiling: HandleTrustCeiling,
    poisoned: AtomicBool,
    poison_correlation_id: RwLock<Option<String>>,
    lifecycle: Mutex<LifecycleState>,
    drained: Condvar,
    vector_spaces: RwLock<Vec<VectorSpace>>,
    policy_table: RwLock<PolicySetTable>,
    salience_rows: RwLock<Vec<SalienceFixtureRow>>,
    facts: RwLock<Vec<ScopedFactRow>>,
    aliases: RwLock<Vec<ScopedAliasRow>>,
    universe_rows: RwLock<Vec<ScopedUniverseRow>>,
    incomplete_extraction_rows: RwLock<Vec<ScopedUniverseRow>>,
    proved_zero_rows: RwLock<Vec<ScopedUniverseRow>>,
    interrupted_rows: RwLock<Vec<ScopedUniverseRow>>,
}

impl StandaloneKernel {
    /// Opens a standalone kernel after verifying any supplied schema fingerprint.
    pub fn open(config: &KernelConfig) -> Result<Self, KernelError> {
        let actual_digest = wire_schema_fingerprint();
        if let Some(ref expected) = config.expected_schema_fingerprint
            && expected != actual_digest
        {
            return Err(KernelError::ContractMismatch {
                expected: expected.clone(),
                actual: actual_digest.to_owned(),
                message: "wire schema fingerprint mismatch at kernel open".to_owned(),
            });
        }

        let default_state = build_default_m0_state();
        Ok(Self {
            trust_ceiling: config.trust_ceiling,
            poisoned: AtomicBool::new(false),
            poison_correlation_id: RwLock::new(None),
            lifecycle: Mutex::new(LifecycleState::default()),
            drained: Condvar::new(),
            vector_spaces: RwLock::new(vec![
                VectorSpace::default_text_1536(),
                VectorSpace::default_multimodal_1024(),
            ]),
            policy_table: RwLock::new(default_state.policy_table),
            salience_rows: RwLock::new(default_state.salience_rows),
            facts: RwLock::new(default_state.facts),
            aliases: RwLock::new(default_state.aliases),
            universe_rows: RwLock::new(default_state.universe_rows.clone()),
            incomplete_extraction_rows: RwLock::new(default_state.universe_rows),
            proved_zero_rows: RwLock::new(default_state.proved_zero_rows),
            interrupted_rows: RwLock::new(default_state.interrupted_rows),
        })
    }

    /// Opens a local CLI kernel (`HandleTrustCeiling::LocalFull`).
    pub fn open_local() -> Result<Self, KernelError> {
        Self::open(&KernelConfig::local_cli())
    }

    /// Opens a remote/MCP kernel (`HandleTrustCeiling::RemoteOnly`).
    pub fn open_remote_only() -> Result<Self, KernelError> {
        Self::open(&KernelConfig::remote_mcp())
    }

    /// Returns this handle's immutable trust ceiling.
    pub const fn trust_ceiling(&self) -> HandleTrustCeiling {
        self.trust_ceiling
    }

    /// Returns whether an earlier panic poisoned this kernel handle.
    pub fn is_poisoned(&self) -> bool {
        self.poisoned.load(Ordering::Acquire)
    }

    /// Returns whether this kernel handle has been closed.
    pub fn is_closed(&self) -> bool {
        self.lifecycle.lock().map_or(true, |state| state.closed)
    }

    /// Deterministically closes this kernel, rejecting new work atomically and
    /// sleeping on a condition variable until all in-flight executions drain.
    /// Re-entrant calls from inside an active execution mark the handle closed
    /// immediately without waiting so concurrent re-entrant closers cannot deadlock.
    pub fn close(&self) {
        let self_key = std::ptr::from_ref(self) as usize;
        let local_depth =
            THREAD_IN_FLIGHT.with(|map| map.borrow().get(&self_key).copied().unwrap_or(0));
        let mut state = match self.lifecycle.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        state.closed = true;
        if local_depth > 0 {
            return;
        }
        while state.in_flight > 0 {
            state = match self.drained.wait(state) {
                Ok(g) => g,
                Err(poisoned) => poisoned.into_inner(),
            };
        }
    }

    /// Inserts an interned policy entry into the in-memory `PolicySetTable` under
    /// full panic isolation and lifecycle tracking, returning its `AclRef`.
    pub fn seed_policy_entry(&self, meta: ChunkPolicyMeta) -> Result<AclRef, KernelError> {
        self.execute_isolated(true, || {
            let mut guard = self
                .policy_table
                .write()
                .map_err(|_| self.poisoned_error())?;
            guard.intern(meta)
        })
    }

    /// Inserts a host-seeded scoped fact bound to an existing `AclRef` under panic isolation,
    /// rejecting duplicate `FactId` values and supersession cycles.
    pub fn seed_fact(&self, acl_ref: AclRef, fact: FactRecord) -> Result<(), KernelError> {
        self.execute_isolated(true, || {
            let table = self
                .policy_table
                .read()
                .map_err(|_| self.poisoned_error())?;
            if table.get(acl_ref).is_none() {
                return Err(KernelError::invalid_argument(
                    "acl_ref",
                    "acl_ref must reference an existing policy table entry",
                ));
            }
            drop(table);
            let mut guard = self.facts.write().map_err(|_| self.poisoned_error())?;
            if guard.iter().any(|row| row.fact.id == fact.id) {
                return Err(KernelError::Conflict {
                    message: format!("fact id {} is already registered", fact.id.get()),
                });
            }
            if let Some(target) = fact.supersedes {
                let existing_edges: Vec<(FactId, FactId)> = guard
                    .iter()
                    .filter_map(|row| row.fact.supersedes.map(|t| (row.fact.id, t)))
                    .collect();
                validate_supersession_dag(&existing_edges, (fact.id, target))?;
            }
            guard.push(ScopedFactRow { acl_ref, fact });
            Ok(())
        })
    }

    /// Inserts a host-seeded scoped universe row into a named M0 universe fixture
    /// (`"complete_positive"`, `"proved_zero"`, or `"interrupted_pagination"`).
    pub fn seed_universe_row(
        &self,
        universe: &str,
        acl_ref: AclRef,
        recorded_at: TimestampUs,
        entity_id: SafeText,
        state: PredicateState,
        evidence: Option<GroundedEvidence>,
    ) -> Result<(), KernelError> {
        self.execute_isolated(true, || {
            let table = self
                .policy_table
                .read()
                .map_err(|_| self.poisoned_error())?;
            if table.get(acl_ref).is_none() {
                return Err(KernelError::invalid_argument(
                    "acl_ref",
                    "acl_ref must reference an existing policy table entry",
                ));
            }
            drop(table);
            let row = ScopedUniverseRow {
                acl_ref,
                recorded_at,
                entity_id,
                state,
                evidence,
            };
            match universe {
                "complete_positive" => {
                    self.universe_rows
                        .write()
                        .map_err(|_| self.poisoned_error())?
                        .push(row);
                }
                "incomplete_extraction" => {
                    self.incomplete_extraction_rows
                        .write()
                        .map_err(|_| self.poisoned_error())?
                        .push(row);
                }
                "proved_zero" => {
                    self.proved_zero_rows
                        .write()
                        .map_err(|_| self.poisoned_error())?
                        .push(row);
                }
                "interrupted_pagination" => {
                    self.interrupted_rows
                        .write()
                        .map_err(|_| self.poisoned_error())?
                        .push(row);
                }
                _ => {
                    return Err(KernelError::invalid_argument(
                        "universe",
                        "unknown universe; expected complete_positive, proved_zero, incomplete_extraction, or interrupted_pagination",
                    ));
                }
            }
            Ok(())
        })
    }

    /// Returns ABI metadata, pinned schemars digest, vector spaces, and live `AtomicU64` counters.
    /// Propagates `KernelPoisoned` or closed-handle errors instead of returning partial defaults.
    pub fn abi_info(&self) -> Result<AbiInfo, KernelError> {
        let _guard = self.acquire_in_flight()?;
        self.abi_info_unchecked_health()
    }

    fn abi_info_unchecked_health(&self) -> Result<AbiInfo, KernelError> {
        let spaces = self
            .vector_spaces
            .read()
            .map_err(|_| self.poisoned_error())?
            .clone();
        Ok(AbiInfo {
            abi_version: ABI_VERSION,
            schema_format_version: SCHEMA_FORMAT_VERSION,
            backend: BackendKind::StandaloneEmbedded,
            crate_version: env!("CARGO_PKG_VERSION").to_owned(),
            trust_ceiling: self.trust_ceiling,
            schema_fingerprint_fnv1a: wire_schema_fingerprint().to_owned(),
            build_target: build_target_triple(),
            vector_spaces: spaces,
            native_counters: NativeCounters::snapshot(),
        })
    }

    /// Runs standalone M0 self-diagnostics proving schema integrity, fail-closed
    /// defaults, multi-space vector readiness, and secret redaction.
    pub fn doctor(&self) -> DoctorReport {
        let mut checks = Vec::new();

        let live_fp = wire_schema_fingerprint();
        let fp_ok = live_fp == EXPECTED_SCHEMA_FINGERPRINT_FNV1A;
        checks.push(DoctorCheck {
            name: "schema_fingerprint_pinned".to_owned(),
            ok: fp_ok,
            detail: format!("live={live_fp} expected={EXPECTED_SCHEMA_FINGERPRINT_FNV1A}"),
        });

        let default_wire: WireAccessScope =
            serde_json::from_str("{}").expect("empty object deserializes fail-closed");
        let defaults_ok =
            default_wire.remote && default_wire.exclude_private && !default_wire.include_deleted;
        checks.push(DoctorCheck {
            name: "wire_scope_fail_closed_defaults".to_owned(),
            ok: defaults_ok,
            detail: format!(
                "remote={} exclude_private={} include_deleted={}",
                default_wire.remote, default_wire.exclude_private, default_wire.include_deleted
            ),
        });

        let remote_refused = WireAccessScope {
            remote: false,
            ..WireAccessScope::default()
        }
        .into_access_scope(HandleTrustCeiling::RemoteOnly)
        .is_err();
        checks.push(DoctorCheck {
            name: "remote_only_ceiling_enforced".to_owned(),
            ok: remote_refused,
            detail: "RemoteOnly rejects remote=false with permission_denied".to_owned(),
        });

        let spaces_res = self.vector_spaces.read().map(|g| g.clone());
        let (spaces, spaces_lock_ok) = match spaces_res {
            Ok(s) => (s, true),
            Err(_) => (Vec::new(), false),
        };
        let has_1536 = spaces_lock_ok && spaces.iter().any(|s| s.dims == 1536);
        let has_1024 = spaces_lock_ok && spaces.iter().any(|s| s.dims == 1024);
        checks.push(DoctorCheck {
            name: "multi_space_vectors_ready".to_owned(),
            ok: has_1536 && has_1024,
            detail: format!(
                "registered_spaces={} has_1536={has_1536} has_1024={has_1024}",
                spaces.len()
            ),
        });

        let probe = format!(
            "connect {}://{}:{}@db.example/prod",
            "postgres", "demo", "samplepw"
        );
        let redacted = safe_redact_inert(&probe);
        let redact_ok = !redacted.contains("samplepw") && redacted.contains("***@db.example/prod");
        checks.push(DoctorCheck {
            name: "secret_url_redaction".to_owned(),
            ok: redact_ok,
            detail: "URL userinfo and credentials redacted before wire emission".to_owned(),
        });

        let healthy = !self.is_poisoned() && !self.is_closed() && spaces_lock_ok;
        checks.push(DoctorCheck {
            name: "kernel_handle_healthy".to_owned(),
            ok: healthy,
            detail: format!(
                "poisoned={} closed={}",
                self.is_poisoned(),
                self.is_closed()
            ),
        });

        let ok = checks.iter().all(|c| c.ok);
        let abi = AbiInfo {
            abi_version: ABI_VERSION,
            schema_format_version: SCHEMA_FORMAT_VERSION,
            backend: BackendKind::StandaloneEmbedded,
            crate_version: env!("CARGO_PKG_VERSION").to_owned(),
            trust_ceiling: self.trust_ceiling,
            schema_fingerprint_fnv1a: live_fp.to_owned(),
            build_target: build_target_triple(),
            vector_spaces: spaces,
            native_counters: NativeCounters::snapshot(),
        };
        DoctorReport { ok, abi, checks }
    }

    /// Executes an arbitrary closure under full panic isolation (`catch_unwind`),
    /// atomic lifecycle gating (preventing close/start TOCTOU races), poisoning
    /// the kernel and redacting any panic payload on unwind.
    pub fn execute_isolated<F, T>(&self, write_in_progress: bool, op: F) -> Result<T, KernelError>
    where
        F: FnOnce() -> Result<T, KernelError>,
    {
        let guard = self.acquire_in_flight()?;
        self.execute_isolated_admitted(&guard, write_in_progress, op)
    }

    fn execute_isolated_admitted<F, T>(
        &self,
        _guard: &InFlightGuard<'_>,
        write_in_progress: bool,
        op: F,
    ) -> Result<T, KernelError>
    where
        F: FnOnce() -> Result<T, KernelError>,
    {
        NativeCounters::record_invocation();
        let _panic_guard = IsolatedPanicGuard::enter();

        match catch_unwind(AssertUnwindSafe(op)) {
            Ok(result) => {
                if matches!(result, Err(KernelError::UnauthorizedScope { .. })) {
                    NativeCounters::record_scope_refusal();
                }
                result
            }
            Err(payload) => Err(self.record_panic_and_poison(payload.as_ref(), write_in_progress)),
        }
    }

    fn execute_command_admitted(
        &self,
        guard: &InFlightGuard<'_>,
        mut command: KernelCommand,
        bound_caller: Option<&WireCallerAccess>,
        engine_executed: Option<&mut bool>,
    ) -> Result<KernelResponse, KernelError> {
        let is_write = matches!(command, KernelCommand::RegisterVectorSpace { .. });
        self.execute_isolated_admitted(guard, is_write, || {
            if let Some(flag) = engine_executed {
                *flag = true;
            }
            if let Some(caller) = bound_caller {
                override_command_caller(&mut command, caller);
                self.dispatch(command, HandleTrustCeiling::RemoteOnly)
            } else {
                if self.trust_ceiling == HandleTrustCeiling::RemoteOnly
                    && command_has_caller_access(&command)
                {
                    return Err(KernelError::UnauthorizedScope {
                        message: "client-supplied scope.caller_access is forbidden on RemoteOnly handles; use execute_with_bound_caller".to_owned(),
                    });
                }
                self.dispatch(command, self.trust_ceiling)
            }
        })
    }

    /// Executes a typed `KernelCommand` with full panic isolation and counter tracking.
    ///
    /// On `HandleTrustCeiling::RemoteOnly` handles, client-supplied `scope.caller_access`
    /// is refused with `UnauthorizedScope`; hosts must call `execute_with_bound_caller`.
    pub fn execute(&self, command: KernelCommand) -> Result<KernelResponse, KernelError> {
        let guard = self.acquire_in_flight()?;
        self.execute_command_admitted(&guard, command, None, None)
    }

    /// Executes a typed `KernelCommand` with an explicitly host-bound `WireCallerAccess`,
    /// always enforcing `HandleTrustCeiling::RemoteOnly` regardless of the handle's ceiling
    /// (rejecting `remote=false`, `exclude_private=false`, `include_deleted=true`, and
    /// admin ops like `RegisterVectorSpace`) and overriding `scope.caller_access` server-side.
    pub fn execute_with_bound_caller(
        &self,
        command: KernelCommand,
        bound_caller: &WireCallerAccess,
    ) -> Result<KernelResponse, KernelError> {
        let guard = self.acquire_in_flight()?;
        self.execute_command_admitted(&guard, command, Some(bound_caller), None)
    }

    /// Executes canonical `snake_case` command JSON and returns canonical UTF-8
    /// `WireEnvelope` JSON bytes (rejecting unknown fields, isolating panics,
    /// checking handle health before JSON parse, refusing client `caller_access` on
    /// `RemoteOnly`, and sanitizing every error field before emission).
    pub fn execute_json(&self, command_json: &str) -> Vec<u8> {
        self.execute_json_internal(command_json, None)
    }

    /// Executes canonical command JSON with server-bound `WireCallerAccess`,
    /// overriding `scope.caller_access` server-side for untrusted transports.
    pub fn execute_json_with_bound_caller(
        &self,
        command_json: &str,
        bound_caller: &WireCallerAccess,
    ) -> Vec<u8> {
        self.execute_json_internal(command_json, Some(bound_caller))
    }

    fn execute_json_internal(
        &self,
        command_json: &str,
        bound_caller: Option<&WireCallerAccess>,
    ) -> Vec<u8> {
        let started = Instant::now();
        let mut engine_executed = false;
        let outcome = match self.acquire_in_flight() {
            Err(health_err) => Err(health_err),
            Ok(guard) => match serde_json::from_str::<KernelCommand>(command_json) {
                Ok(cmd) => self.execute_command_admitted(
                    &guard,
                    cmd,
                    bound_caller,
                    Some(&mut engine_executed),
                ),
                Err(err) => {
                    NativeCounters::record_invocation();
                    Err(KernelError::invalid_argument(
                        "command_json",
                        safe_redact_inert(&err.to_string()),
                    ))
                }
            },
        };

        let exec_us = started.elapsed().as_micros() as u64;
        let meta = ResponseMeta {
            backend: BackendKind::StandaloneEmbedded,
            engine_executed,
            abi_version: ABI_VERSION,
            exec_us,
            native_counters: NativeCounters::snapshot(),
        };

        let envelope = match outcome {
            Ok(result) => WireEnvelope::Success(SuccessEnvelope {
                ok: true,
                result,
                meta,
            }),
            Err(error) => {
                let sanitized_error = safe_sanitize_error(&error);
                let mapping = sanitized_error.error_mapping();
                let message = safe_redact_inert(&sanitized_error.to_string());
                WireEnvelope::Error(ErrorEnvelope {
                    ok: false,
                    mapping,
                    error: sanitized_error,
                    message,
                    meta,
                })
            }
        };

        serde_json::to_vec(&envelope).expect("WireEnvelope serialization cannot fail")
    }

    fn dispatch(
        &self,
        command: KernelCommand,
        effective_ceiling: HandleTrustCeiling,
    ) -> Result<KernelResponse, KernelError> {
        match command {
            KernelCommand::AbiInfo {} => {
                Ok(KernelResponse::AbiInfo(self.abi_info_unchecked_health()?))
            }
            KernelCommand::Doctor {} => Ok(KernelResponse::Doctor(self.doctor())),
            KernelCommand::StatsNativeCounters {} => {
                Ok(KernelResponse::NativeCounters(NativeCounters::snapshot()))
            }
            KernelCommand::Ping { echo } => Ok(KernelResponse::Pong { echo }),
            KernelCommand::CheckAccess {
                scope,
                target_source,
                target_slug,
                acl_ref,
            } => self.handle_check_access(
                scope,
                effective_ceiling,
                target_source,
                target_slug,
                AclRef(acl_ref),
            ),
            KernelCommand::SalienceScan {
                scope,
                as_of_us,
                slug_prefix,
                limit,
            } => self.handle_salience_scan(
                scope,
                effective_ceiling,
                as_of_us,
                slug_prefix.as_ref(),
                limit,
            ),
            KernelCommand::EvaluateFacts {
                scope,
                as_of_us,
                query_aliases,
            } => self.handle_evaluate_facts(scope, effective_ceiling, as_of_us, &query_aliases),
            KernelCommand::ExhaustiveSetQuery {
                scope,
                as_of_us,
                universe,
            } => self.handle_exhaustive_set_query(
                scope,
                effective_ceiling,
                as_of_us,
                universe.as_str(),
            ),
            KernelCommand::RegisterVectorSpace { space } => {
                if effective_ceiling != HandleTrustCeiling::LocalFull {
                    return Err(KernelError::UnauthorizedScope {
                        message: "register_vector_space requires HandleTrustCeiling::LocalFull"
                            .to_owned(),
                    });
                }
                space.validate()?;
                let mut guard = self
                    .vector_spaces
                    .write()
                    .map_err(|_| self.poisoned_error())?;
                if let Some(existing) = guard
                    .iter()
                    .find(|existing| existing.space_id == space.space_id)
                {
                    if existing != &space {
                        return Err(KernelError::Conflict {
                            message: format!(
                                "vector space_id '{}' is already registered with a different descriptor",
                                space.space_id
                            ),
                        });
                    }
                } else {
                    if guard.len() >= MAX_VECTOR_SPACES {
                        return Err(KernelError::invalid_argument(
                            "space",
                            "maximum registered vector spaces limit reached",
                        ));
                    }
                    guard.push(space.clone());
                }
                let total_spaces = u32::try_from(guard.len()).map_err(|_| {
                    KernelError::invalid_argument("space", "vector space count overflow")
                })?;
                Ok(KernelResponse::VectorSpaceRegistered {
                    space,
                    total_spaces,
                })
            }
        }
    }

    fn handle_check_access(
        &self,
        wire_scope: WireAccessScope,
        effective_ceiling: HandleTrustCeiling,
        target_source: SourceNamespace,
        target_slug: PageSlug,
        acl_ref: AclRef,
    ) -> Result<KernelResponse, KernelError> {
        let scope = wire_scope.into_access_scope(effective_ceiling)?;
        let table = self
            .policy_table
            .read()
            .map_err(|_| self.poisoned_error())?;
        NativeCounters::record_query_served(1);

        let meta_matches = table
            .get(acl_ref)
            .is_some_and(|meta| meta.source_id == target_source && meta.slug == target_slug);
        if !meta_matches {
            if scope.is_remote() {
                return Err(KernelError::not_found_opaque());
            }
            return Err(KernelError::invalid_argument(
                "acl_ref",
                "acl_ref does not match target_source and target_slug",
            ));
        }

        let allowed = table.allows(acl_ref, &scope);
        if !allowed && scope.is_remote() {
            return Err(KernelError::not_found_opaque());
        }

        Ok(KernelResponse::AccessCheck(AccessCheckResult {
            allowed,
            source_id: target_source,
            slug: target_slug,
        }))
    }

    fn handle_salience_scan(
        &self,
        wire_scope: WireAccessScope,
        effective_ceiling: HandleTrustCeiling,
        as_of_us: TimestampUs,
        slug_prefix: Option<&SafeText>,
        limit: u32,
    ) -> Result<KernelResponse, KernelError> {
        if limit == 0 || limit > 500 {
            return Err(KernelError::invalid_argument(
                "limit",
                "limit must be within 1..=500",
            ));
        }
        let scope = wire_scope.into_access_scope(effective_ceiling)?;
        let table = self
            .policy_table
            .read()
            .map_err(|_| self.poisoned_error())?;
        let rows = self
            .salience_rows
            .read()
            .map_err(|_| self.poisoned_error())?;
        let decay_map = default_recency_decay_map();
        let prefix_str = slug_prefix.map(SafeText::as_str);

        let mut scored = Vec::new();
        let mut scanned = 0_u64;
        for row in rows.iter() {
            if !table.allows(row.acl_ref, &scope) {
                continue;
            }
            scanned += 1;
            if let Some(prefix) = prefix_str
                && !row.slug.as_str().starts_with(prefix)
            {
                continue;
            }
            if should_exclude_briefing(prefix_str, row.slug.as_str()) {
                continue;
            }
            let salience_score = compute_salience_score(
                row.slug.as_str(),
                row.emotional_weight,
                row.take_count,
                row.effective_us,
                as_of_us,
                &decay_map,
                RecencyDecayConfig::DEFAULT_FALLBACK,
            )?;
            scored.push(SalienceEntry {
                source_id: row.source_id.clone(),
                slug: row.slug.clone(),
                score: salience_score,
            });
        }

        scored.sort_by(|a, b| {
            b.score
                .total_cmp(&a.score)
                .then_with(|| {
                    a.source_id
                        .as_str()
                        .as_bytes()
                        .cmp(b.source_id.as_str().as_bytes())
                })
                .then_with(|| a.slug.as_str().as_bytes().cmp(b.slug.as_str().as_bytes()))
        });
        scored.truncate(limit as usize);
        NativeCounters::record_query_served(scanned);

        Ok(KernelResponse::SalienceScan {
            entries: scored,
            rows_scanned: scanned,
        })
    }

    fn handle_evaluate_facts(
        &self,
        wire_scope: WireAccessScope,
        effective_ceiling: HandleTrustCeiling,
        as_of_us: TimestampUs,
        query_aliases: &[SafeText],
    ) -> Result<KernelResponse, KernelError> {
        let scope = wire_scope.into_access_scope(effective_ceiling)?;
        let table = self
            .policy_table
            .read()
            .map_err(|_| self.poisoned_error())?;
        let facts = self.facts.read().map_err(|_| self.poisoned_error())?;
        let alias_rows = self.aliases.read().map_err(|_| self.poisoned_error())?;

        // Fail-closed (GBRA-575): filter EVERY fact through PolicySetTable::allows_fact BEFORE
        // aggregation/counting. M0 hidden-fact supersession contract: chains from an authorized
        // tip traverse hidden intermediates (retiring obsolete visible ancestors without emitting
        // hidden rows), while unauthorized hidden tips do not retire visible facts so hidden
        // corrections never act as an existence oracle (documented for M2 evaluation).
        let supersession_links: Vec<(FactId, FactId)> = facts
            .iter()
            .filter(|row| row.fact.recorded_at.get() <= as_of_us.get())
            .filter_map(|row| row.fact.supersedes.map(|target| (row.fact.id, target)))
            .collect();

        let authorized_facts: Vec<FactRecord> = facts
            .iter()
            .filter(|row| {
                table.allows_fact(row.acl_ref, &scope)
                    && row.fact.recorded_at.get() <= as_of_us.get()
            })
            .map(|row| row.fact.clone())
            .collect();

        let mut active_facts =
            resolve_active_facts_with_chain(&authorized_facts, &supersession_links, as_of_us);
        active_facts.sort_by(|a, b| {
            compare_timestamp_tie_bytes(
                a.recorded_at,
                a.claim.as_str(),
                b.recorded_at,
                b.claim.as_str(),
            )
        });

        let mut scoped_aliases = AliasTable::new();
        for row in alias_rows.iter() {
            if table.allows(row.acl_ref, &scope) {
                scoped_aliases.register(&row.alias, row.canonical_entity_id.clone());
            }
        }
        let alias_resolutions = query_aliases
            .iter()
            .map(|q| scoped_aliases.resolve(q.as_str()))
            .collect();

        let rows_scanned = authorized_facts.len() as u64;
        NativeCounters::record_query_served(rows_scanned);

        Ok(KernelResponse::FactEvaluation(FactEvaluationResult {
            active_facts,
            alias_resolutions,
            rows_scanned,
        }))
    }

    fn handle_exhaustive_set_query(
        &self,
        wire_scope: WireAccessScope,
        effective_ceiling: HandleTrustCeiling,
        as_of_us: TimestampUs,
        universe: &str,
    ) -> Result<KernelResponse, KernelError> {
        let scope = wire_scope.into_access_scope(effective_ceiling)?;
        let include_deleted = matches!(
            scope.caller(),
            TrustCaller::TrustedLocal {
                include_deleted: true,
                ..
            }
        );
        let table = self
            .policy_table
            .read()
            .map_err(|_| self.poisoned_error())?;

        let (rows_guard, base_reasons, base_structured_ok, originating_ok) = match universe {
            "complete_positive" => (
                self.universe_rows
                    .read()
                    .map_err(|_| self.poisoned_error())?,
                Vec::new(),
                true,
                true,
            ),
            "proved_zero" => (
                self.proved_zero_rows
                    .read()
                    .map_err(|_| self.poisoned_error())?,
                Vec::new(),
                true,
                true,
            ),
            "incomplete_extraction" => (
                self.incomplete_extraction_rows
                    .read()
                    .map_err(|_| self.poisoned_error())?,
                vec![IncompleteReason::IncompleteCorpusExtraction],
                true,
                false,
            ),
            "interrupted_pagination" => (
                self.interrupted_rows
                    .read()
                    .map_err(|_| self.poisoned_error())?,
                vec![IncompleteReason::InterruptedPagination],
                false,
                true,
            ),
            _ => {
                return Err(KernelError::invalid_argument(
                    "universe",
                    "unknown universe; expected complete_positive, proved_zero, incomplete_extraction, or interrupted_pagination",
                ));
            }
        };

        let mut qualifying = Vec::new();
        let mut conflicting = Vec::new();
        let mut missing = Vec::new();
        let mut evidence = Vec::new();
        let mut policy_blocked = false;
        let mut scanned = 0_u64;
        let mut indexed_sources: BTreeSet<SourceNamespace> = BTreeSet::new();
        let mut per_entity: BTreeMap<SafeText, (PredicateState, Vec<GroundedEvidence>)> =
            BTreeMap::new();

        for row in rows_guard.iter() {
            let Some(meta) = table.get(row.acl_ref) else {
                policy_blocked = true;
                continue;
            };
            // Record indexed source presence BEFORE skipping soft-deleted or post-as_of_us rows
            // so an indexed source is not misclassified as unindexed.
            indexed_sources.insert(meta.source_id.clone());
            if meta.is_deleted && !include_deleted {
                continue;
            }
            if let Some(filter) = scope.source_filter()
                && !filter.as_slice().contains(&meta.source_id)
            {
                continue;
            }
            // Enforce ACL BEFORE temporal cutoff so callers cannot binary-search as_of_us
            // to discover the recorded_at timestamp of an unauthorized private row.
            if !table.allows(row.acl_ref, &scope) {
                policy_blocked = true;
                continue;
            }
            // Apply temporal cutoff BEFORE scanned so authorized future rows never inflate rows_scanned.
            if row.recorded_at > as_of_us {
                continue;
            }
            scanned += 1;
            let entry = per_entity
                .entry(row.entity_id.clone())
                .or_insert_with(|| (row.state, Vec::new()));
            entry.0 = merge_predicate_state(entry.0, row.state);
            if row.state == PredicateState::ExplicitlyFalsified
                && let Some(ref ev) = row.evidence
            {
                entry.1.push(ev.clone());
            }
        }
        drop(rows_guard);

        for (entity_id, (state, mut entity_evidence)) in per_entity {
            match state {
                PredicateState::ExplicitlyFalsified => {
                    qualifying.push(entity_id);
                    evidence.append(&mut entity_evidence);
                }
                PredicateState::Conflicting => conflicting.push(entity_id),
                PredicateState::MissingEvidence => missing.push(entity_id),
                PredicateState::ExplicitPositive => {}
            }
        }

        let missing_requested_source = scope.source_filter().is_some_and(|filter| {
            filter
                .as_slice()
                .iter()
                .any(|req_src| !indexed_sources.contains(req_src))
        });

        let mut reasons = base_reasons;
        let scope_structured_ok = if scope.is_remote() {
            // Remote zero-oracle opacity: remote callers are always subject to fail-closed
            // ACL/privacy filtering rather than unrestricted local visibility, so global
            // completeness fails closed with PolicyFailClosed independently of whether 0
            // or 1+ hidden/private/deleted/unindexed rows exist in any source.
            if !reasons.contains(&IncompleteReason::PolicyFailClosed) {
                reasons.push(IncompleteReason::PolicyFailClosed);
            }
            false
        } else {
            if policy_blocked && !reasons.contains(&IncompleteReason::PolicyFailClosed) {
                reasons.push(IncompleteReason::PolicyFailClosed);
            }
            if missing_requested_source && !reasons.contains(&IncompleteReason::UnindexedSource) {
                reasons.push(IncompleteReason::UnindexedSource);
            }
            !policy_blocked && !missing_requested_source
        };

        let structured_ok = base_structured_ok && scope_structured_ok;
        let axes = if structured_ok && originating_ok {
            CompletenessAxes::fully_complete()
        } else {
            CompletenessAxes::new(structured_ok, originating_ok, reasons)?
        };
        let report =
            CompletenessReport::build(axes, qualifying, conflicting, missing, evidence, scanned)?;

        NativeCounters::record_query_served(report.rows_scanned);
        Ok(KernelResponse::ExhaustiveSet(report))
    }

    fn acquire_in_flight(&self) -> Result<InFlightGuard<'_>, KernelError> {
        let mut state = self.lifecycle.lock().map_err(|_| self.poisoned_error())?;
        if state.closed {
            return Err(KernelError::OwnerUnavailable {
                reason: OwnerUnavailableReason::NotSent,
                message: "kernel handle is closed".to_owned(),
            });
        }
        if self.is_poisoned() {
            return Err(self.poisoned_error());
        }
        state.in_flight = state
            .in_flight
            .checked_add(1)
            .ok_or_else(|| KernelError::IoFailure {
                message: "in-flight execution counter overflow".to_owned(),
            })?;
        let kernel_key = std::ptr::from_ref(self) as usize;
        THREAD_IN_FLIGHT.with(|map| {
            *map.borrow_mut().entry(kernel_key).or_insert(0) += 1;
        });
        Ok(InFlightGuard {
            kernel_key,
            lifecycle: &self.lifecycle,
            drained: &self.drained,
        })
    }

    fn poisoned_error(&self) -> KernelError {
        let corr = self
            .poison_correlation_id
            .read()
            .ok()
            .and_then(|g| g.clone())
            .unwrap_or_else(|| "panic-unknown".to_owned());
        KernelError::KernelPoisoned {
            correlation_id: corr,
        }
    }

    fn record_panic_and_poison(
        &self,
        payload: &(dyn Any + Send),
        write_in_progress: bool,
    ) -> KernelError {
        let seq = NEXT_CORRELATION_SEQ.fetch_add(1, Ordering::AcqRel);
        let correlation_id = format!("gnx-panic-{seq:06}");
        if let Ok(mut guard) = self.poison_correlation_id.write() {
            *guard = Some(correlation_id.clone());
        }
        self.poisoned.store(true, Ordering::Release);
        NativeCounters::record_panic_isolation();

        let raw_msg = if let Some(s) = payload.downcast_ref::<&str>() {
            (*s).to_owned()
        } else if let Some(s) = payload.downcast_ref::<String>() {
            s.clone()
        } else {
            "non-string panic payload".to_owned()
        };

        let message = match self.trust_ceiling {
            HandleTrustCeiling::RemoteOnly => {
                "internal kernel invariant failed; see correlation_id on host".to_owned()
            }
            HandleTrustCeiling::LocalFull => safe_redact_inert(&raw_msg),
        };

        KernelError::InternalInvariant {
            correlation_id,
            message,
            write_in_progress,
        }
    }
}

fn command_has_caller_access(cmd: &KernelCommand) -> bool {
    match cmd {
        KernelCommand::CheckAccess { scope, .. }
        | KernelCommand::SalienceScan { scope, .. }
        | KernelCommand::EvaluateFacts { scope, .. }
        | KernelCommand::ExhaustiveSetQuery { scope, .. } => scope.caller_access.is_some(),
        KernelCommand::AbiInfo {}
        | KernelCommand::Doctor {}
        | KernelCommand::StatsNativeCounters {}
        | KernelCommand::Ping { .. }
        | KernelCommand::RegisterVectorSpace { .. } => false,
    }
}

fn override_command_caller(cmd: &mut KernelCommand, bound_caller: &WireCallerAccess) {
    match cmd {
        KernelCommand::CheckAccess { scope, .. }
        | KernelCommand::SalienceScan { scope, .. }
        | KernelCommand::EvaluateFacts { scope, .. }
        | KernelCommand::ExhaustiveSetQuery { scope, .. } => {
            scope.caller_access = Some(bound_caller.clone());
        }
        KernelCommand::AbiInfo {}
        | KernelCommand::Doctor {}
        | KernelCommand::StatsNativeCounters {}
        | KernelCommand::Ping { .. }
        | KernelCommand::RegisterVectorSpace { .. } => {}
    }
}

const fn merge_predicate_state(a: PredicateState, b: PredicateState) -> PredicateState {
    match (a, b) {
        (PredicateState::Conflicting, _)
        | (_, PredicateState::Conflicting)
        | (PredicateState::ExplicitPositive, PredicateState::ExplicitlyFalsified)
        | (PredicateState::ExplicitlyFalsified, PredicateState::ExplicitPositive) => {
            PredicateState::Conflicting
        }
        (PredicateState::ExplicitPositive, _) | (_, PredicateState::ExplicitPositive) => {
            PredicateState::ExplicitPositive
        }
        (PredicateState::ExplicitlyFalsified, _) | (_, PredicateState::ExplicitlyFalsified) => {
            PredicateState::ExplicitlyFalsified
        }
        (PredicateState::MissingEvidence, PredicateState::MissingEvidence) => {
            PredicateState::MissingEvidence
        }
    }
}

struct InFlightGuard<'a> {
    kernel_key: usize,
    lifecycle: &'a Mutex<LifecycleState>,
    drained: &'a Condvar,
}

impl Drop for InFlightGuard<'_> {
    fn drop(&mut self) {
        THREAD_IN_FLIGHT.with(|map| {
            let mut m = map.borrow_mut();
            if let Some(count) = m.get_mut(&self.kernel_key) {
                *count = count.saturating_sub(1);
                if *count == 0 {
                    m.remove(&self.kernel_key);
                }
            }
        });
        let mut state = match self.lifecycle.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        state.in_flight = state.in_flight.saturating_sub(1);
        self.drained.notify_all();
    }
}

/// Generates an unforgeable 128-bit CSPRNG `TxToken` from OS randomness (`/dev/urandom`).
pub fn generate_tx_token() -> Result<TxToken, KernelError> {
    let mut buf = [0_u8; 16];
    let mut file = File::open("/dev/urandom").map_err(|e| KernelError::IoFailure {
        message: format!("failed to open OS CSPRNG: {e}"),
    })?;
    file.read_exact(&mut buf)
        .map_err(|e| KernelError::IoFailure {
            message: format!("failed to read OS CSPRNG bytes: {e}"),
        })?;
    TxToken::from_random_bytes(buf)
}

fn build_target_triple() -> String {
    let arch = std::env::consts::ARCH;
    let os = std::env::consts::OS;
    match (os, arch) {
        ("linux", "x86_64") => "linux-x64-glibc".to_owned(),
        ("macos", "aarch64") => "darwin-arm64".to_owned(),
        _ => format!("{os}-{arch}"),
    }
}

struct DefaultM0State {
    policy_table: PolicySetTable,
    salience_rows: Vec<SalienceFixtureRow>,
    facts: Vec<ScopedFactRow>,
    aliases: Vec<ScopedAliasRow>,
    universe_rows: Vec<ScopedUniverseRow>,
    proved_zero_rows: Vec<ScopedUniverseRow>,
    interrupted_rows: Vec<ScopedUniverseRow>,
}

fn build_default_m0_state() -> DefaultM0State {
    let work = SourceNamespace::new("work").expect("static source");
    let alice = Principal::parse_strict("member:alice-example").expect("static principal");
    let team_a = Principal::parse_strict("group:team-a").expect("static principal");
    let rule_eng = QualifiedRuleId::new("work:eng-only").expect("static rule");
    let mut table = PolicySetTable::new();

    let public_slug = PageSlug::new("companies/acme-example").expect("static slug");
    let acl_public = table
        .intern(ChunkPolicyMeta::public_world(
            work.clone(),
            public_slug.clone(),
        ))
        .expect("static acl");

    let private_slug = PageSlug::new("daily/2026-12-15-private").expect("static slug");
    let mut private_meta = ChunkPolicyMeta::public_world(work.clone(), private_slug.clone());
    private_meta.is_private = true;
    private_meta.page_readers = PageReaders::AllowList(vec![alice.clone()]);
    let acl_private = table.intern(private_meta).expect("static acl");

    let briefing_slug = PageSlug::new("briefings/2026-12-15-morning").expect("static slug");
    let acl_briefing = table
        .intern(ChunkPolicyMeta::public_world(
            work.clone(),
            briefing_slug.clone(),
        ))
        .expect("static acl");

    let labelled_slug = PageSlug::new("meetings/q4-review").expect("static slug");
    let mut labelled_meta = ChunkPolicyMeta::public_world(work.clone(), labelled_slug.clone());
    labelled_meta.page_readers = PageReaders::AllowList(vec![alice, team_a]);
    labelled_meta.folder_rule_ids = vec![rule_eng];
    let acl_labelled = table.intern(labelled_meta).expect("static acl");

    let t0 = TimestampUs::from_secs(1_765_700_000).expect("valid ts");
    let salience_rows = vec![
        SalienceFixtureRow {
            acl_ref: acl_public,
            source_id: work.clone(),
            slug: public_slug.clone(),
            emotional_weight: 0.6,
            take_count: 2,
            effective_us: t0,
        },
        SalienceFixtureRow {
            acl_ref: acl_private,
            source_id: work.clone(),
            slug: private_slug.clone(),
            emotional_weight: 0.9,
            take_count: 4,
            effective_us: t0,
        },
        SalienceFixtureRow {
            acl_ref: acl_briefing,
            source_id: work.clone(),
            slug: briefing_slug,
            emotional_weight: 1.0,
            take_count: 5,
            effective_us: t0,
        },
        SalienceFixtureRow {
            acl_ref: acl_labelled,
            source_id: work,
            slug: labelled_slug,
            emotional_weight: 0.7,
            take_count: 1,
            effective_us: t0,
        },
    ];

    let f1 = FactId::new(1).expect("id");
    let f2 = FactId::new(2).expect("id");
    let f3 = FactId::new(3).expect("id");
    let f4 = FactId::new(4).expect("id");
    let facts = vec![
        ScopedFactRow {
            acl_ref: acl_public,
            fact: FactRecord {
                id: f1,
                entity_slug: Some(public_slug.clone()),
                claim: SafeText::new("Acme Example contract renewal is pending review")
                    .expect("safe"),
                supersedes: None,
                recorded_at: t0,
                valid_from: None,
                valid_until: None,
                withdrawn: false,
            },
        },
        ScopedFactRow {
            acl_ref: acl_public,
            fact: FactRecord {
                id: f2,
                entity_slug: Some(public_slug.clone()),
                claim: SafeText::new("Acme Example renewal explicitly unsigned as of Q4")
                    .expect("safe"),
                supersedes: Some(f1),
                recorded_at: TimestampUs::from_secs(1_765_700_100).expect("valid ts"),
                valid_from: Some(t0),
                valid_until: None,
                withdrawn: false,
            },
        },
        ScopedFactRow {
            acl_ref: acl_public,
            fact: FactRecord {
                id: f3,
                entity_slug: Some(public_slug),
                claim: SafeText::new("Legacy draft claim withdrawn").expect("safe"),
                supersedes: None,
                recorded_at: t0,
                valid_from: None,
                valid_until: None,
                withdrawn: true,
            },
        },
        ScopedFactRow {
            acl_ref: acl_private,
            fact: FactRecord {
                id: f4,
                entity_slug: Some(private_slug),
                claim: SafeText::new("Private executive note hidden from unprivileged remote")
                    .expect("safe"),
                supersedes: None,
                recorded_at: t0,
                valid_from: None,
                valid_until: None,
                withdrawn: false,
            },
        },
    ];

    let aliases = vec![
        ScopedAliasRow {
            acl_ref: acl_public,
            alias: "Café Example".to_owned(),
            canonical_entity_id: SafeText::new("companies/cafe-example").expect("safe"),
        },
        ScopedAliasRow {
            acl_ref: acl_public,
            alias: "Straße AG".to_owned(),
            canonical_entity_id: SafeText::new("companies/strasse-ag").expect("safe"),
        },
        ScopedAliasRow {
            acl_ref: acl_public,
            alias: "Acme–Example".to_owned(),
            canonical_entity_id: SafeText::new("companies/acme-example").expect("safe"),
        },
        ScopedAliasRow {
            acl_ref: acl_private,
            alias: "Secret Alias".to_owned(),
            canonical_entity_id: SafeText::new("daily/2026-12-15-private").expect("safe"),
        },
    ];

    let universe_rows = vec![
        ScopedUniverseRow {
            acl_ref: acl_public,
            recorded_at: t0,
            entity_id: SafeText::new("acct-acme-example").expect("safe"),
            state: PredicateState::ExplicitlyFalsified,
            evidence: Some(GroundedEvidence {
                doc_id: SafeText::new("contracts/acme-2026").expect("safe"),
                section_id: SafeText::new("sec-4-renewal").expect("safe"),
                quote: SafeText::new("Renewal status: explicitly unsigned by counterparty.")
                    .expect("safe"),
                predicate_state: PredicateState::ExplicitlyFalsified,
            }),
        },
        ScopedUniverseRow {
            acl_ref: acl_public,
            recorded_at: t0,
            entity_id: SafeText::new("acct-beta-example").expect("safe"),
            state: PredicateState::ExplicitlyFalsified,
            evidence: Some(GroundedEvidence {
                doc_id: SafeText::new("contracts/beta-2026").expect("safe"),
                section_id: SafeText::new("sec-9-addendum").expect("safe"),
                quote: SafeText::new("Counterparty declined signature on Q4 renewal.")
                    .expect("safe"),
                predicate_state: PredicateState::ExplicitlyFalsified,
            }),
        },
        ScopedUniverseRow {
            acl_ref: acl_public,
            recorded_at: t0,
            entity_id: SafeText::new("acct-conflict-example").expect("safe"),
            state: PredicateState::Conflicting,
            evidence: None,
        },
        ScopedUniverseRow {
            acl_ref: acl_public,
            recorded_at: t0,
            entity_id: SafeText::new("acct-missing-sig-example").expect("safe"),
            state: PredicateState::MissingEvidence,
            evidence: None,
        },
    ];

    let proved_zero_rows = vec![
        ScopedUniverseRow {
            acl_ref: acl_public,
            recorded_at: t0,
            entity_id: SafeText::new("acct-signed-example").expect("safe"),
            state: PredicateState::ExplicitPositive,
            evidence: None,
        },
        ScopedUniverseRow {
            acl_ref: acl_public,
            recorded_at: t0,
            entity_id: SafeText::new("acct-conflict-zero-example").expect("safe"),
            state: PredicateState::Conflicting,
            evidence: None,
        },
        ScopedUniverseRow {
            acl_ref: acl_public,
            recorded_at: t0,
            entity_id: SafeText::new("acct-missing-zero-example").expect("safe"),
            state: PredicateState::MissingEvidence,
            evidence: None,
        },
    ];

    let interrupted_rows = vec![
        ScopedUniverseRow {
            acl_ref: acl_public,
            recorded_at: t0,
            entity_id: SafeText::new("acct-page1-signed-example").expect("safe"),
            state: PredicateState::ExplicitPositive,
            evidence: None,
        },
        ScopedUniverseRow {
            acl_ref: acl_public,
            recorded_at: t0,
            entity_id: SafeText::new("acct-page1-unsigned-example").expect("safe"),
            state: PredicateState::ExplicitlyFalsified,
            evidence: Some(GroundedEvidence {
                doc_id: SafeText::new("contracts/page1-2026").expect("safe"),
                section_id: SafeText::new("sec-2-renewal").expect("safe"),
                quote: SafeText::new(
                    "Batch 1 account explicitly unsigned before pagination error.",
                )
                .expect("safe"),
                predicate_state: PredicateState::ExplicitlyFalsified,
            }),
        },
    ];

    DefaultM0State {
        policy_table: table,
        salience_rows,
        facts,
        aliases,
        universe_rows,
        proved_zero_rows,
        interrupted_rows,
    }
}
