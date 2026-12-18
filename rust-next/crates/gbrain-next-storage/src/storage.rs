//! Persistent `redb 5.0.1` `Storage` handle: split `PAGE_META`/`PAGE_BODIES`, O(unique policies)
//! `POLICY_SETS`, `SLUG_INDEX` prefix exclusion, open-time durability probing, `d33` reopen
//! verification barrier, and library-safe `fsyncgate` handle poisoning.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::ops::Bound;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, RwLock, RwLockReadGuard, RwLockWriteGuard};

use gbrain_next_domain::{
    AccessScope, AclRef, CallerAccess, ChunkId, ChunkPolicyMeta, CompletenessAxes,
    IncompleteReason, MEMBER_PAGE_PREFIX, PageId, PageSlug, Principal, SafeText, SourceNamespace,
    TimestampUs, TrustCaller, WireCallerAccess, is_valid_folder_prefix, normalize_alias,
};
use redb::{
    BackendError, Builder, CompactionError, CompactionMode, ConcurrencyMode, Database,
    DatabaseError, Durability, ReadOnlyDatabase, ReadTransaction, ReadableDatabase, ReadableTable,
    ReadableTableMetadata, StorageBackend, Table, WriteTransaction, backends::FileBackend,
};

use crate::codec::{
    MAX_DECODE_BLOB_BYTES, MAX_DECODE_STRING_BYTES, SectionSpan, decode_full_body, decode_json_row,
    encode_json_row, hydrate_body_range, hydrate_body_section, make_alias_key, make_backlink_key,
    make_link_key, make_scoped_key, make_slug_key, prefix_upper_bound,
};
use crate::durability::{
    DurabilityMode, OpenMode, OsStorageHooks, OwnerLock, STORE_FILE_NAME, StorageHooks,
    create_store_dir_0700, is_durability_unsupported, next_correlation_id, now_utc_us,
    path_entry_exists, run_open_durability_probe, sync_created_dir_hierarchy, sync_dir,
};
use crate::error::{PoisonRecord, StorageError, StoreUnreadableReason, sanitize};
use crate::overlay::{
    DEFAULT_IDEMPOTENCY_MIN_RETENTION_US, DEFAULT_MAX_IDEMPOTENCY_KEYS, FactWithdrawalInput,
    StagedOp, StagedUpsert, ValidatedBatch, WriteBatch, validate_fact_hashes,
};
use crate::schema::{
    ALIASES, BACKLINKS, BATCH_RECEIPTS, BatchReceipt, BatchReceiptStatus, CHUNKS, ChunkRow,
    EXTRACTION_LEDGER, ExtractionLedgerRow, ExtractionStatus, FACT_PURGES, FACT_WITHDRAWALS,
    FactBlockKind, FactBlockMatch, FactPurgeRow, FactWithdrawalRow, IDEMPOTENCY_KEYS,
    IDEMPOTENCY_ORDER, INDEX_COVERAGE, INDEX_LOG, IdempotencyRecord, IndexCoverageRow,
    IndexLogEntry, IndexLogMutation, IndexLogOpKind, LINKS, LinkRow, META_KEY_COUNTERS,
    META_KEY_FORMAT, META_KEY_WITHDRAWALS_BACKFILL, META_SCHEMA, PAGE_ALIASES, PAGE_BODIES,
    PAGE_CHUNKS, PAGE_ID_TO_SLOT, PAGE_META, POLICY_KEY_TO_REF, POLICY_SETS, PageMetaRow,
    PolicyKey, SLUG_INDEX, SOURCE_MANIFEST, STORE_FORMAT_VERSION, SourceManifestRow, StoreCounters,
    StoreFormatMeta, fact_fingerprint_v1_hex, fact_fingerprint_v2_hex, legacy_withdrawn_prefix_16,
    make_fact_ledger_key,
};

/// Default `redb` page cache budget (64 MiB).
pub const DEFAULT_CACHE_SIZE_BYTES: usize = 64 * 1024 * 1024;
/// Snapshot of live page revisions and slugs keyed by `PageId`.
pub type PageStateSnapshot = (u64, BTreeMap<u64, (u64, String, bool)>);
type Res<T> = Result<T, StorageError>;
type KvRow = (Vec<u8>, Vec<u8>);

fn slot_pfx(slot: u32) -> [u8; 5] {
    let b = slot.to_be_bytes();
    [b[0], b[1], b[2], b[3], 0]
}
fn io_e(ctx: &str, e: impl std::fmt::Display) -> StorageError {
    StorageError::io(format!("{ctx}: {e}"))
}
fn lock_m<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}
fn lock_r<T>(r: &RwLock<T>) -> RwLockReadGuard<'_, T> {
    r.read().unwrap_or_else(std::sync::PoisonError::into_inner)
}
fn lock_w<T>(r: &RwLock<T>) -> RwLockWriteGuard<'_, T> {
    r.write().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Configuration options for opening a `Storage` handle.
#[derive(Debug, Clone, Copy)]
pub struct OpenOptions {
    /// `ReadWrite` (exclusive writer) or `ReadOnly` (concurrent snapshot reader).
    pub mode: OpenMode,
    /// Durability regime (`FullSync` default; `Barrier` always stamps `durable: false`).
    pub durability: DurabilityMode,
    /// Initialize a new store when missing (`ReadWrite` only).
    pub create_if_missing: bool,
    /// `redb` cache size in bytes.
    pub cache_size_bytes: usize,
    /// Hard cap on retained `IDEMPOTENCY_KEYS` rows before FIFO eviction.
    pub max_idempotency_keys: usize,
    /// Minimum retention window for `IDEMPOTENCY_KEYS` in microseconds when under cap.
    pub idempotency_min_retention_us: i64,
    /// Force `fadvise(DontNeed)` + `set_check_integrity_on_open(true)` even after clean close.
    pub verify_integrity_on_open: bool,
}

impl Default for OpenOptions {
    fn default() -> Self {
        Self {
            mode: OpenMode::ReadWrite,
            durability: DurabilityMode::FullSync,
            create_if_missing: true,
            cache_size_bytes: DEFAULT_CACHE_SIZE_BYTES,
            max_idempotency_keys: DEFAULT_MAX_IDEMPOTENCY_KEYS,
            idempotency_min_retention_us: DEFAULT_IDEMPOTENCY_MIN_RETENTION_US,
            verify_integrity_on_open: false,
        }
    }
}

/// Receipt returned by every committed or idempotently replayed `WriteBatch`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitReceipt {
    /// Monotonic store commit epoch.
    pub epoch: u64,
    /// `true` iff served via atomic same-tx `IDEMPOTENCY_KEYS` replay.
    pub replayed: bool,
    /// `true` ONLY when `FullSync` was probed and active; ALWAYS `false` for `Barrier`.
    pub durable: bool,
    /// Active durability mode on this handle.
    pub durability_mode: DurabilityMode,
    /// Operations applied by this batch.
    pub op_count: u32,
}

/// Snapshot of storage health and reopen barrier status.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StorageHealth {
    /// Active open mode.
    pub mode: OpenMode,
    /// Active durability mode.
    pub durability_mode: DurabilityMode,
    /// `true` ONLY when commits are full-sync durable; ALWAYS `false` in `Barrier` mode.
    pub durable: bool,
    /// Whether this handle is currently poisoned.
    pub poisoned: bool,
    /// Whether the universal `d33` reopen verification barrier ran on open.
    pub recovery_barrier_ran: bool,
    /// Whether an existing `poison.marker` was verified and cleared on open.
    pub cleared_poison_marker: bool,
    /// Current committed epoch.
    pub epoch: u64,
    /// Total `PAGE_META` rows.
    pub page_count: u64,
    /// Total `POLICY_SETS` rows (O(unique policies)).
    pub policy_count: u64,
    /// Total `CHUNKS` rows.
    pub chunk_count: u64,
    /// Total `IDEMPOTENCY_KEYS` rows.
    pub idempotency_count: u64,
}

/// Instrumented read counters proving zero `PAGE_BODIES` decompression on `PAGE_META` scans.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct StorageIoStats {
    /// Number of `PAGE_META` scans performed.
    pub page_meta_scans: u64,
    /// Number of `PAGE_BODIES` blobs read from `redb`.
    pub body_reads: u64,
    /// Number of individual `lz4_flex` sections decompressed.
    pub body_sections_decompressed: u64,
}

/// Result of resolving a Unicode alias (`W186`) with explicit collision signaling.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AliasLookup {
    /// Normalized lookup key.
    pub normalized: String,
    /// Matching authorized `(dense_slot, raw_alias)` entries in deterministic order.
    pub matches: Vec<(u32, SafeText)>,
    /// `true` iff more than one distinct page matched this normalized alias.
    pub has_collision: bool,
}

/// Result of structural integrity verification.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IntegritySummary {
    /// Current committed epoch.
    pub epoch: u64,
    /// Verified `PAGE_META` row count.
    pub page_count: u64,
    /// Verified `CHUNKS` row count.
    pub chunk_count: u64,
    /// Verified `POLICY_SETS` row count.
    pub policy_count: u64,
}

enum DbHandle {
    ReadWrite(Database),
    ReadOnly(ReadOnlyDatabase),
}
impl DbHandle {
    fn begin_read(&self) -> Res<ReadTransaction> {
        Ok(match self {
            Self::ReadWrite(db) => db.begin_read()?,
            Self::ReadOnly(db) => db.begin_read()?,
        })
    }
    fn close(self) -> Result<(), DatabaseError> {
        match self {
            Self::ReadWrite(d) => d.close(),
            Self::ReadOnly(d) => d.close(),
        }
    }
}

struct PoisonState {
    record: PoisonRecord,
    trace_path: Option<PathBuf>,
    persist_err: Option<String>,
}
impl PoisonState {
    fn to_err(&self) -> StorageError {
        let message = match &self.persist_err {
            Some(pe) => format!(
                "{} [poison_marker_persist_failed: {pe}]",
                self.record.detail
            ),
            None => self.record.detail.clone(),
        };
        StorageError::KernelPoisoned {
            correlation_id: self.record.correlation_id.clone(),
            trace_path: self.trace_path.clone(),
            message,
        }
    }
}
type IoCounters = [AtomicU64; 3];

/// Persistent pure-Rust embedded ACID storage handle backed by `redb 5.0.1`.
pub struct Storage {
    mode: OpenMode,
    durability_mode: DurabilityMode,
    probe_full_sync_ok: bool,
    recovery_barrier_ran: bool,
    cleared_poison_marker: bool,
    ro_baseline_recovery_gen: u64,
    ro_baseline_poison: Mutex<Option<String>>,
    ro_baseline_unclean_dirty: Mutex<Option<String>>,
    max_idempotency_keys: usize,
    idempotency_min_retention_us: i64,
    hooks: Arc<dyn StorageHooks>,
    owner_lock: Mutex<Option<OwnerLock>>,
    write_gate: Mutex<()>,
    db: RwLock<Option<DbHandle>>,
    closed_cleanly: AtomicBool,
    poisoned: AtomicBool,
    poison_detail: Mutex<Option<PoisonState>>,
    io_counters: IoCounters,
}

impl std::fmt::Debug for Storage {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Storage({:?}/{:?})", self.mode, self.durability_mode)
    }
}

impl Storage {
    /// Opens or creates a filesystem-backed `Storage` store inside `dir`.
    pub fn open(dir: impl AsRef<Path>, options: OpenOptions) -> Res<Self> {
        let p = dir.as_ref().to_path_buf();
        Self::open_fs_with_hooks(&p, options, Arc::new(OsStorageHooks::new(p.clone())))
    }

    /// Opens a filesystem-backed `Storage` store using custom `StorageHooks`.
    pub fn open_fs_with_hooks(
        dir: impl AsRef<Path>,
        options: OpenOptions,
        hooks: Arc<dyn StorageHooks>,
    ) -> Res<Self> {
        let (dir, store_path) = (dir.as_ref(), dir.as_ref().join(STORE_FILE_NAME));
        let owner_lock = if options.mode == OpenMode::ReadWrite {
            if !options.create_if_missing
                && !path_entry_exists(&store_path).map_err(|e| io_e("exists store", e))?
            {
                let has_markers = hooks
                    .has_poison_marker()
                    .map_err(|e| io_e("poison check", e))?
                    || hooks
                        .has_dirty_marker()
                        .map_err(|e| io_e("dirty check", e))?;
                return Err(if has_markers {
                    StorageError::unreadable(
                        StoreUnreadableReason::IntegrityFailed,
                        "store missing while poison or dirty marker exists",
                        None,
                    )
                } else {
                    StorageError::unreadable(
                        StoreUnreadableReason::StoreMissing,
                        "store does not exist",
                        None,
                    )
                });
            }
            let created_dirs =
                create_store_dir_0700(dir).map_err(|e| io_e("create_store_dir", e))?;
            if options.durability == DurabilityMode::FullSync && !created_dirs.is_empty() {
                sync_created_dir_hierarchy(&created_dirs)
                    .map_err(|e| io_e("sync created dirs", e))?;
            }
            Some(OwnerLock::acquire_owner_only(dir)?)
        } else {
            None
        };
        let prep = prepare_open(&*hooks, options, || {
            path_entry_exists(&store_path).map_err(|e| io_e("exists store", e))
        })?;
        let staging = dir.join(".store.redb.init");
        if options.mode == OpenMode::ReadWrite
            && let Err(e) = fs::remove_file(&staging)
            && e.kind() != std::io::ErrorKind::NotFound
        {
            return Err(io_e("remove stale init", e));
        }
        if options.mode == OpenMode::ReadWrite
            && options.create_if_missing
            && !path_entry_exists(&store_path).map_err(|e| io_e("exists store", e))?
        {
            let init_db = open_fs_rw_db(&staging, true, options, false)?;
            init_empty_store(&init_db, Durability::Immediate)?;
            init_db.close().map_err(|e| io_e("init close", e))?;
            fs::rename(&staging, &store_path).map_err(|e| io_e("rename init store", e))?;
            if options.durability == DurabilityMode::FullSync {
                sync_dir(dir).map_err(|e| io_e("sync_dir init", e))?;
            }
        }
        let handle = match options.mode {
            OpenMode::ReadWrite => DbHandle::ReadWrite(open_fs_rw_db(
                &store_path,
                false,
                options,
                prep.must_verify,
            )?),
            OpenMode::ReadOnly => {
                DbHandle::ReadOnly(open_fs_ro_db(&store_path, options, prep.must_verify)?)
            }
        };
        Self::finish_open(handle, false, prep, hooks, owner_lock, options)
    }

    /// Opens or creates a `Storage` store on any `redb::StorageBackend` (used by `SimDisk`).
    pub fn open_with_backend(
        backend: impl StorageBackend,
        hooks: Arc<dyn StorageHooks>,
        options: OpenOptions,
    ) -> Res<Self> {
        let prep = prepare_open(&*hooks, options, || {
            backend
                .len()
                .map(|n| n > 0)
                .map_err(|e| io_e("backend len", e))
        })?;
        let had_init = hooks.has_init_marker().map_err(|e| io_e("init check", e))?;
        let can_recover_init = had_init
            && options.mode == OpenMode::ReadWrite
            && options.create_if_missing
            && !prep.had_poison
            && !prep.had_dirty;
        if can_recover_init {
            backend.set_len(0).map_err(|e| io_e("reset init", e))?;
            if let Err(e) = backend.sync_data()
                && !(options.durability == DurabilityMode::Barrier
                    && is_backend_durability_unsupported(&e))
            {
                return Err(io_e("sync init", e));
            }
        }
        let exists = backend.len().map_err(|e| io_e("backend len", e))? > 0;
        if !exists && options.mode == OpenMode::ReadWrite {
            hooks.set_init_marker().map_err(|e| io_e("set init", e))?;
        }
        let builder = make_builder(
            options,
            ConcurrencyMode::ExclusiveWriter,
            exists && prep.must_verify,
        );
        let (handle, mut newly_created) = match (options.mode, options.durability) {
            (OpenMode::ReadWrite, DurabilityMode::Barrier) => (
                DbHandle::ReadWrite(
                    builder
                        .create_with_backend(BarrierBackend { inner: backend })
                        .map_err(map_db_err)?,
                ),
                !exists,
            ),
            (OpenMode::ReadWrite, DurabilityMode::FullSync) => (
                DbHandle::ReadWrite(builder.create_with_backend(backend).map_err(map_db_err)?),
                !exists,
            ),
            (OpenMode::ReadOnly, _) => (
                DbHandle::ReadOnly(
                    builder
                        .open_read_only_with_backend(backend)
                        .map_err(map_db_err)?,
                ),
                false,
            ),
        };
        if !newly_created && can_recover_init && is_uninitialized_empty_db(&handle)? {
            newly_created = true;
        }
        Self::finish_open(handle, newly_created, prep, hooks, None, options)
    }

    fn finish_open(
        handle: DbHandle,
        newly_created: bool,
        prep: OpenPrep,
        hooks: Arc<dyn StorageHooks>,
        mut owner_lock: Option<OwnerLock>,
        options: OpenOptions,
    ) -> Res<Self> {
        if newly_created {
            if let DbHandle::ReadWrite(ref db) = handle {
                init_empty_store(db, Durability::Immediate)?;
                hooks
                    .clear_init_marker()
                    .map_err(|e| io_e("clear init", e))?;
            }
        } else {
            let rx = handle.begin_read()?;
            verify_format_fence(&rx)?;
            if prep.must_verify {
                verify_structural_integrity(&rx)?;
            }
        }
        let mut cleared_poison_marker = false;
        if options.mode == OpenMode::ReadWrite {
            if prep.had_poison || prep.had_dirty {
                hooks
                    .bump_recovery_generation()
                    .map_err(|e| io_e("bump recovery gen", e))?;
            }
            if let Some(ref mut lock) = owner_lock {
                lock.mark_writer_live()?;
            }
            hooks.set_dirty_marker().map_err(|e| io_e("set dirty", e))?;
            if prep.had_poison {
                hooks
                    .clear_poison_marker()
                    .map_err(|e| io_e("clear poison", e))?;
                cleared_poison_marker = true;
            }
        }
        let st = Self {
            mode: options.mode,
            durability_mode: options.durability,
            probe_full_sync_ok: prep.probe_full_sync_ok,
            recovery_barrier_ran: prep.must_verify,
            cleared_poison_marker,
            ro_baseline_recovery_gen: prep.ro_baseline_recovery_gen,
            ro_baseline_poison: Mutex::new(prep.ro_baseline_poison),
            ro_baseline_unclean_dirty: Mutex::new(prep.ro_baseline_unclean_dirty),
            max_idempotency_keys: options.max_idempotency_keys.max(1),
            idempotency_min_retention_us: options.idempotency_min_retention_us,
            hooks,
            owner_lock: Mutex::new(owner_lock),
            write_gate: Mutex::new(()),
            db: RwLock::new(Some(handle)),
            closed_cleanly: AtomicBool::new(false),
            poisoned: AtomicBool::new(false),
            poison_detail: Mutex::new(None),
            io_counters: [AtomicU64::new(0), AtomicU64::new(0), AtomicU64::new(0)],
        };
        if options.mode == OpenMode::ReadOnly {
            st.ensure_ro_writer_healthy()?;
        }
        Ok(st)
    }

    /// Returns `true` ONLY when commits are full-sync durable (ALWAYS `false` in `Barrier` mode).
    pub const fn is_durable(&self) -> bool {
        matches!(self.durability_mode, DurabilityMode::FullSync) && self.probe_full_sync_ok
    }
    /// Whether this handle was poisoned by an earlier `CommitError` / `fsync` `EIO`.
    pub fn is_poisoned(&self) -> bool {
        self.poisoned.load(Ordering::Acquire)
    }

    /// Poisons this handle due to an external fatal I/O fault (e.g. a sibling read-only handle on
    /// the same store file), reusing canonical poison persistence, `.dirty.marker` preservation,
    /// and `.gbrain-writer-live.lock` release semantics.
    pub fn poison_external(&self, reason: &str, detail: &str) -> StorageError {
        if self.mode == OpenMode::ReadWrite {
            self.poison_handle(reason, detail)
        } else {
            self.latch_ro_poisoned(next_correlation_id(), reason, detail)
        }
    }

    /// Returns a snapshot of instrumented I/O and decompression counters.
    pub fn io_stats(&self) -> StorageIoStats {
        StorageIoStats {
            page_meta_scans: self.io_counters[0].load(Ordering::Relaxed),
            body_reads: self.io_counters[1].load(Ordering::Relaxed),
            body_sections_decompressed: self.io_counters[2].load(Ordering::Relaxed),
        }
    }
    /// Resets instrumented I/O counters.
    pub fn reset_io_stats(&self) {
        self.io_counters
            .iter()
            .for_each(|c| c.store(0, Ordering::Relaxed));
    }

    /// Returns current storage health summary.
    pub fn health(&self) -> Res<StorageHealth> {
        self.with_read(|rx| {
            Ok(StorageHealth {
                mode: self.mode,
                durability_mode: self.durability_mode,
                durable: self.is_durable(),
                poisoned: self.is_poisoned(),
                recovery_barrier_ran: self.recovery_barrier_ran,
                cleared_poison_marker: self.cleared_poison_marker,
                epoch: read_counters(&rx.open_table(META_SCHEMA)?)?.epoch,
                page_count: rx.open_table(PAGE_META)?.len()?,
                policy_count: rx.open_table(POLICY_SETS)?.len()?,
                chunk_count: rx.open_table(CHUNKS)?.len()?,
                idempotency_count: rx.open_table(IDEMPOTENCY_KEYS)?.len()?,
            })
        })
    }

    /// Commits a bounded `WriteBatch` atomically with `INDEX_LOG` and `IDEMPOTENCY_KEYS`.
    /// On ANY `CommitError` / `fsync` `EIO`, writes `0600` `poison.marker` + `poison-<id>.json`
    /// and poisons this handle without ever calling `std::process::exit`.
    pub fn commit(&self, batch: &WriteBatch) -> Res<CommitReceipt> {
        let validated = batch.validate()?;
        self.with_write_tx(|tx| {
            let out = apply_validated_batch(
                tx,
                &validated,
                now_utc_us(),
                self.max_idempotency_keys,
                self.idempotency_min_retention_us,
            )?;
            Ok((matches!(out, BatchTxOutcome::Replayed(_)), out))
        })
        .map(|out| {
            let (epoch, replayed, op_count) = match out {
                BatchTxOutcome::Replayed(r) => (r.committed_epoch, true, r.op_count),
                BatchTxOutcome::Applied { epoch, op_count } => (epoch, false, op_count),
            };
            CommitReceipt {
                epoch,
                replayed,
                durable: self.is_durable(),
                durability_mode: self.durability_mode,
                op_count,
            }
        })
    }

    /// Scans authorized `PAGE_META` rows in `SLUG_INDEX` UTF-8 byte order (`W32`) WITHOUT reading `PAGE_BODIES`.
    pub fn scan_page_meta(
        &self,
        scope: &AccessScope,
        src: Option<&SourceNamespace>,
        slug_prefix: Option<&str>,
    ) -> Res<Vec<PageMetaRow>> {
        self.with_read(|rx| {
            self.io_counters[0].fetch_add(1, Ordering::Relaxed);
            if scope_has_invalid_folder_coverage(scope) {
                return Ok(Vec::new());
            }
            let (slug_tbl, meta_tbl, ps_tbl) = (
                rx.open_table(SLUG_INDEX)?,
                rx.open_table(PAGE_META)?,
                rx.open_table(POLICY_SETS)?,
            );
            let slots: Vec<u32> = if let Some(s) = src {
                scan_u32_prefix(
                    &slug_tbl,
                    &make_slug_key(s.as_str(), slug_prefix.unwrap_or("")),
                )?
            } else {
                slug_tbl
                    .iter()?
                    .map(|r| r.map(|(_, v)| v.value()))
                    .collect::<Result<_, _>>()?
            };
            let (mut policies, mut out) = (HashMap::new(), Vec::new());
            for slot in slots {
                let row = check_slot_access(&meta_tbl, &ps_tbl, &mut policies, slot, scope, false)?;
                if let Some(r) = row.filter(|r| {
                    src.is_some() || slug_prefix.is_none_or(|p| r.slug.as_str().starts_with(p))
                }) {
                    out.push(r);
                }
            }
            Ok(out)
        })
    }

    /// Reads one authorized `PageMetaRow` by `PageId` (opaque `NotFound` if hidden/absent).
    pub fn get_page_meta(&self, page_id: PageId, scope: &AccessScope) -> Res<PageMetaRow> {
        self.with_read(|rx| resolve_authorized_page(&rx, page_id, scope))
    }

    /// Reads one authorized `PageMetaRow` by `(source_id, slug)` without reading `PAGE_BODIES`.
    pub fn get_page_meta_by_slug(
        &self,
        src: &SourceNamespace,
        slug: &PageSlug,
        scope: &AccessScope,
    ) -> Res<PageMetaRow> {
        self.with_read(|rx| {
            let slot = rx
                .open_table(SLUG_INDEX)?
                .get(make_slug_key(src.as_str(), slug.as_str()).as_slice())?
                .map(|g| g.value())
                .ok_or(StorageError::NotFound)?;
            authorize_slot(&rx, slot, scope, false)?.ok_or(StorageError::NotFound)
        })
    }

    /// Checks persistent `FACT_PURGES` then `FACT_WITHDRAWALS` (visibility-free, `GST-2346` member isolation).
    pub fn check_fact_blocked(
        &self,
        source_id: &SourceNamespace,
        page_slug: &PageSlug,
        claim: &str,
    ) -> Res<Option<FactBlockMatch>> {
        self.with_read(|rx| check_fact_blocked_tx(&rx, source_id, page_slug, claim))
    }

    /// Returns whether the one-time legacy `FACT_WITHDRAWALS` backfill marker is persisted in `META_SCHEMA`.
    pub fn has_withdrawals_backfill_marker(&self) -> Res<bool> {
        self.with_read(|rx| {
            let meta = rx.open_table(META_SCHEMA)?;
            Ok(meta.get(META_KEY_WITHDRAWALS_BACKFILL)?.is_some())
        })
    }

    /// Atomically persists backfilled legacy withdrawal rows and sets `META_KEY_WITHDRAWALS_BACKFILL`.
    pub fn record_withdrawals_backfill(&self, rows: &[FactWithdrawalInput]) -> Res<u64> {
        for w in rows {
            validate_fact_hashes(
                w.fp_v2.as_deref(),
                w.fp_v1.as_deref(),
                w.legacy_prefix_16.as_deref(),
            )?;
        }
        self.with_write_tx(|tx| {
            let mut meta = tx.open_table(META_SCHEMA)?;
            if meta.get(META_KEY_WITHDRAWALS_BACKFILL)?.is_some() {
                return Ok((true, 0_u64));
            }
            let mut fw = tx.open_table(FACT_WITHDRAWALS)?;
            let _fp = tx.open_table(FACT_PURGES)?;
            let mut written = 0_u64;
            for w in rows {
                let subj = w.subject.as_ref().map(PageSlug::as_str);
                for hk in w.hash_keys() {
                    let row = FactWithdrawalRow {
                        source_id: w.source_id.clone(),
                        subject: w.subject.clone(),
                        fact_hash: hk.clone(),
                        withdrawn_at_us: w.withdrawn_at_us,
                        reason: w.reason.clone(),
                    };
                    let key = make_fact_ledger_key(w.source_id.as_str(), subj, &hk);
                    fw.insert(key.as_slice(), row.encode().as_slice())?;
                    written += 1;
                }
            }
            meta.insert(META_KEY_WITHDRAWALS_BACKFILL, b"1".as_slice())?;
            Ok((false, written))
        })
    }

    /// Evaluates whether `scope` may read facts from `page_id` (`GBRA-575`).
    pub fn allows_fact_for_page(&self, page_id: PageId, scope: &AccessScope) -> Res<bool> {
        self.with_read(|rx| {
            let t = rx.open_table(PAGE_ID_TO_SLOT)?;
            Ok(match t.get(page_id.get())? {
                Some(g) => authorize_slot(&rx, g.value(), scope, true)?.is_some(),
                None => false,
            })
        })
    }

    /// Hydrates ONLY ONE section `section_id` of `page_id` (`H4` single-section decode).
    pub fn hydrate_section(
        &self,
        page_id: PageId,
        section_id: u16,
        scope: &AccessScope,
    ) -> Res<(SectionSpan, String)> {
        self.with_read(|rx| {
            let meta = resolve_authorized_page(&rx, page_id, scope)?;
            let blob = read_body_blob(&rx, meta.dense_slot)?;
            self.io_counters[1].fetch_add(1, Ordering::Relaxed);
            let Some((span, text)) = hydrate_body_section(&blob, section_id)? else {
                return Err(StorageError::NotFound);
            };
            self.io_counters[2].fetch_add(1, Ordering::Relaxed);
            Ok((span, text))
        })
    }

    /// Hydrates ONLY the chunk span pointed to by `chunk_id` from `PAGE_BODIES`.
    pub fn hydrate_chunk(
        &self,
        chunk_id: ChunkId,
        scope: &AccessScope,
    ) -> Res<(PageMetaRow, ChunkRow, String)> {
        self.with_read(|rx| {
            let chunk = rx
                .open_table(CHUNKS)?
                .get(chunk_id.get())?
                .map(|g| ChunkRow::decode(g.value()))
                .transpose()?
                .ok_or(StorageError::NotFound)?;
            let meta = authorize_slot(&rx, chunk.dense_slot, scope, false)?
                .ok_or(StorageError::NotFound)?;
            let blob = read_body_blob(&rx, chunk.dense_slot)?;
            self.io_counters[1].fetch_add(1, Ordering::Relaxed);
            let (text, n) = hydrate_body_range(&blob, chunk.byte_start, chunk.byte_end)?;
            self.io_counters[2].fetch_add(n as u64, Ordering::Relaxed);
            Ok((meta, chunk, text))
        })
    }

    /// Reads and decompresses the full page body for an authorized `page_id`.
    pub fn read_full_body(
        &self,
        page_id: PageId,
        scope: &AccessScope,
    ) -> Res<(PageMetaRow, String, Vec<SectionSpan>)> {
        self.with_read(|rx| {
            let meta = resolve_authorized_page(&rx, page_id, scope)?;
            let blob = read_body_blob(&rx, meta.dense_slot)?;
            self.io_counters[1].fetch_add(1, Ordering::Relaxed);
            let (body, spans, n) = decode_full_body(&blob)?;
            self.io_counters[2].fetch_add(n as u64, Ordering::Relaxed);
            Ok((meta, body, spans))
        })
    }

    /// Reads outgoing links for an authorized `page_id`, authorizing every target endpoint fail-closed.
    pub fn links_from(&self, page_id: PageId, scope: &AccessScope) -> Res<Vec<LinkRow>> {
        self.with_read(|rx| {
            let meta = resolve_authorized_page(&rx, page_id, scope)?;
            if scope_has_invalid_folder_coverage(scope) {
                return Ok(Vec::new());
            }
            let (slug_tbl, meta_tbl, ps_tbl) = (
                rx.open_table(SLUG_INDEX)?,
                rx.open_table(PAGE_META)?,
                rx.open_table(POLICY_SETS)?,
            );
            let (mut policies, mut out) = (HashMap::new(), Vec::new());
            for (_, v) in scan_kv_prefix(&rx.open_table(LINKS)?, &slot_pfx(meta.dense_slot))? {
                let link = LinkRow::decode(&v)?;
                if authorize_link_target(
                    &slug_tbl,
                    &meta_tbl,
                    &ps_tbl,
                    &mut policies,
                    &link.to_source,
                    &link.to_slug,
                    scope,
                )? {
                    out.push(link);
                }
            }
            Ok(out)
        })
    }

    /// Reads incoming backlinks pointing to `(to_source, to_slug)`, authorizing both endpoints fail-closed.
    pub fn backlinks_to(
        &self,
        to_src: &SourceNamespace,
        to_slug: &PageSlug,
        scope: &AccessScope,
    ) -> Res<Vec<LinkRow>> {
        self.with_read(|rx| {
            if scope_has_invalid_folder_coverage(scope) {
                return Ok(Vec::new());
            }
            let (slug_tbl, meta_tbl, ps_tbl) = (
                rx.open_table(SLUG_INDEX)?,
                rx.open_table(PAGE_META)?,
                rx.open_table(POLICY_SETS)?,
            );
            let mut policies = HashMap::new();
            if !authorize_link_target(
                &slug_tbl,
                &meta_tbl,
                &ps_tbl,
                &mut policies,
                to_src,
                to_slug,
                scope,
            )? {
                return Ok(Vec::new());
            }
            let mut pfx = make_slug_key(to_src.as_str(), to_slug.as_str());
            pfx.push(0);
            let mut out = Vec::new();
            for (_, v) in scan_kv_prefix(&rx.open_table(BACKLINKS)?, &pfx)? {
                let link = LinkRow::decode(&v)?;
                if check_slot_access(
                    &meta_tbl,
                    &ps_tbl,
                    &mut policies,
                    link.from_slot,
                    scope,
                    false,
                )?
                .is_some()
                {
                    out.push(link);
                }
            }
            Ok(out)
        })
    }

    /// Resolves a raw alias via `W186` Unicode normalization, flagging collisions explicitly.
    pub fn resolve_alias(&self, raw_alias: &str, scope: &AccessScope) -> Res<AliasLookup> {
        if raw_alias.contains('\0') {
            return Err(StorageError::invalid_argument(
                "alias",
                "NUL byte forbidden",
            ));
        }
        self.with_read(|rx| {
            let normalized = normalize_alias(raw_alias);
            if normalized.is_empty() || scope_has_invalid_folder_coverage(scope) {
                return Ok(AliasLookup {
                    normalized,
                    matches: Vec::new(),
                    has_collision: false,
                });
            }
            let (meta_tbl, ps_tbl) = (rx.open_table(PAGE_META)?, rx.open_table(POLICY_SETS)?);
            let mut policies = HashMap::new();
            let mut pfx = normalized.as_bytes().to_vec();
            pfx.push(0);
            let mut matches = Vec::new();
            for (kb, vb) in scan_kv_prefix(&rx.open_table(ALIASES)?, &pfx)? {
                if kb.len() != pfx.len() + 4 {
                    return Err(StorageError::corrupt("corrupt ALIASES key len"));
                }
                let slot = u32::from_be_bytes(kb[pfx.len()..pfx.len() + 4].try_into().expect("4B"));
                if check_slot_access(&meta_tbl, &ps_tbl, &mut policies, slot, scope, false)?
                    .is_some()
                {
                    let raw = std::str::from_utf8(&vb)
                        .map_err(|e| StorageError::corrupt(format!("alias utf8: {e}")))?;
                    matches.push((
                        slot,
                        SafeText::new(raw).map_err(|e| StorageError::corrupt(e.to_string()))?,
                    ));
                }
            }
            let has_collision = matches.len() > 1;
            Ok(AliasLookup {
                normalized,
                matches,
                has_collision,
            })
        })
    }

    /// Reads `INDEX_LOG` entries with `epoch > after_epoch` for M2a-2 `rust_bm25`.
    pub fn read_index_log_since(&self, after_epoch: u64) -> Res<Vec<IndexLogEntry>> {
        self.with_read(|rx| {
            rx.open_table(INDEX_LOG)?
                .range((Bound::Excluded(after_epoch), Bound::Unbounded))?
                .map(|r| IndexLogEntry::decode(r?.1.value()))
                .collect()
        })
    }

    /// Prunes `INDEX_LOG` entries with `epoch <= cutoff_epoch`.
    pub fn prune_index_log_up_to(&self, cutoff_epoch: u64) -> Res<u64> {
        self.with_write_tx(|tx| {
            let mut tbl = tx.open_table(INDEX_LOG)?;
            let keys: Vec<u64> = tbl
                .range(..=cutoff_epoch)?
                .map(|r| r.map(|(k, _)| k.value()))
                .collect::<Result<_, _>>()?;
            let n = keys.len() as u64;
            for k in keys {
                tbl.remove(k)?;
            }
            Ok((false, n))
        })
    }

    /// Reads a retained `IdempotencyRecord` by `request_id`.
    pub fn get_idempotency_record(&self, request_id: &str) -> Res<Option<IdempotencyRecord>> {
        self.with_read(|rx| {
            rx.open_table(IDEMPOTENCY_KEYS)?
                .get(request_id)?
                .map(|g| IdempotencyRecord::decode(g.value()))
                .transpose()
        })
    }

    /// Derives M0's strict two-axis `CompletenessAxes` from `INDEX_COVERAGE` (Axis 1 `W34`)
    /// and `SOURCE_MANIFEST` + `EXTRACTION_LEDGER` (Axis 2).
    pub fn compute_completeness(&self, sources: &[SourceNamespace]) -> Res<CompletenessAxes> {
        if sources.is_empty() {
            return Err(StorageError::invalid_argument(
                "sources",
                "must be non-empty",
            ));
        }
        self.with_read(|rx| {
            let (cov_tbl, man_tbl, ext_tbl) = (
                rx.open_table(INDEX_COVERAGE)?,
                rx.open_table(SOURCE_MANIFEST)?,
                rx.open_table(EXTRACTION_LEDGER)?,
            );
            let (mut axis1, mut axis2, mut reasons) = (true, true, Vec::new());
            for src in sources {
                if let Some(g) = cov_tbl.get(src.as_str())? {
                    let c = IndexCoverageRow::decode(g.value())?;
                    if !c.checkpoint_complete
                        || c.failed_batches > 0
                        || c.expected_batches == 0
                        || c.committed_batches < c.expected_batches
                    {
                        axis1 = false;
                        reasons.push(IncompleteReason::InterruptedPagination);
                    }
                } else {
                    axis1 = false;
                    reasons.push(IncompleteReason::UnindexedSource);
                }
                if let Some(g) = man_tbl.get(src.as_str())? {
                    let expected = SourceManifestRow::decode(g.value())?.expected_docs;
                    let rows = scan_kv_prefix(&ext_tbl, &[src.as_str().as_bytes(), &[0]].concat())?;
                    let mut extracted = 0_u64;
                    let mut bad = false;
                    for (_, vb) in rows {
                        if ExtractionLedgerRow::decode(&vb)?.status == ExtractionStatus::Extracted {
                            extracted += 1;
                        } else {
                            bad = true;
                        }
                    }
                    if bad || extracted != expected {
                        axis2 = false;
                        reasons.push(IncompleteReason::IncompleteCorpusExtraction);
                    }
                } else {
                    axis2 = false;
                    reasons.push(IncompleteReason::UnindexedSource);
                }
            }
            reasons.sort();
            reasons.dedup();
            CompletenessAxes::new(axis1, axis2, reasons).map_err(StorageError::from)
        })
    }

    /// Reads `(epoch, {page_id -> (revision, slug, deleted)})` in one atomic snapshot.
    pub fn snapshot_page_state(&self) -> Res<PageStateSnapshot> {
        self.with_read(|rx| {
            let epoch = read_counters(&rx.open_table(META_SCHEMA)?)?.epoch;
            let mut out = BTreeMap::new();
            for item in rx.open_table(PAGE_META)?.iter()? {
                let r = PageMetaRow::decode(item?.1.value())?;
                out.insert(
                    r.page_id.get(),
                    (
                        r.revision,
                        r.slug.as_str().to_owned(),
                        r.deleted_at_us.is_some(),
                    ),
                );
            }
            Ok((epoch, out))
        })
    }

    /// Runs full structural consistency verification across all tables.
    pub fn verify_integrity(&self) -> Res<IntegritySummary> {
        self.with_read(|rx| {
            verify_format_fence(&rx)?;
            verify_structural_integrity(&rx)
        })
    }

    /// Compacts `store.redb` `CoW` pages to reclaim trailing free space.
    pub fn compact(&self) -> Res<bool> {
        self.ensure_not_poisoned()?;
        if self.mode == OpenMode::ReadOnly {
            return Err(StorageError::read_only("cannot compact on ReadOnly handle"));
        }
        let _gate = lock_m(&self.write_gate);
        self.ensure_not_poisoned()?;
        let mut guard = lock_w(&self.db);
        self.ensure_not_poisoned()?;
        let Some(DbHandle::ReadWrite(db)) = guard.as_mut() else {
            return Err(StorageError::read_only("handle closed"));
        };
        match db.compact(CompactionMode::Balanced) {
            Ok(v) => Ok(v),
            Err(CompactionError::Storage(e)) => {
                let (slot, persist_rec) =
                    self.mark_poisoned_in_memory("compact_error", &e.to_string());
                drop(guard);
                Err(self.finish_poison_persistence(slot, persist_rec))
            }
            Err(_) => Ok(false),
        }
    }

    /// Cleanly closes the database, clears `.dirty.marker` (unless poisoned), and releases the lock.
    pub fn close(self) -> Res<()> {
        let was_poisoned = self.is_poisoned();
        let handle = lock_w(&self.db).take();
        if let Some(h) = handle
            && let Err(err) = h.close()
        {
            if self.mode == OpenMode::ReadWrite {
                return Err(self.poison_handle("close_error", &err.to_string()));
            }
            return Err(io_e("redb close", err));
        }
        self.closed_cleanly.store(true, Ordering::Release);
        if self.mode == OpenMode::ReadWrite && !was_poisoned {
            self.hooks
                .clear_dirty_marker()
                .map_err(|e| io_e("clear dirty", e))?;
        }
        Ok(())
    }

    fn latch_ro_poisoned(
        &self,
        correlation_id: String,
        reason: &str,
        detail: &str,
    ) -> StorageError {
        let mut slot = lock_m(&self.poison_detail);
        if slot.is_none() {
            *slot = Some(PoisonState {
                record: PoisonRecord {
                    correlation_id,
                    timestamp_us: now_utc_us(),
                    reason: reason.into(),
                    detail: sanitize(detail),
                },
                trace_path: None,
                persist_err: None,
            });
        }
        self.poisoned.store(true, Ordering::Release);
        slot.as_ref().expect("set above").to_err()
    }

    fn check_ro_recovery_gen(&self) -> Res<()> {
        let cur_gen = self
            .hooks
            .recovery_generation()
            .map_err(|e| io_e("recovery gen check", e))?;
        if cur_gen != self.ro_baseline_recovery_gen {
            return Err(self.latch_ro_poisoned(
                "gnx-ro-recovery-gen".into(),
                "ro_recovery_gen_changed",
                "store underwent unclean/poisoned recovery after ReadOnly handle opened; reopen required",
            ));
        }
        Ok(())
    }

    fn check_ro_poison_marker(&self) -> Res<bool> {
        let cur_poison = self
            .hooks
            .poison_marker_fingerprint()
            .map_err(|e| io_e("poison check", e))?;
        if let Some(ref fp) = cur_poison {
            let matches_baseline = lock_m(&self.ro_baseline_poison).as_deref() == Some(fp.as_str());
            if !matches_baseline {
                let raw_corr = fp.split_once('|').map_or(fp.as_str(), |(_, rhs)| rhs);
                let corr = sanitize(raw_corr.trim());
                return Err(self.latch_ro_poisoned(
                    if corr.is_empty() {
                        "gnx-ro-poisoned".into()
                    } else {
                        corr
                    },
                    "ro_writer_poisoned",
                    "store poisoned by writer after ReadOnly handle opened; reopen required",
                ));
            }
            Ok(false)
        } else {
            Ok(true)
        }
    }

    fn clear_ro_baseline_poison_if_absent(&self, poison_absent: bool) {
        if poison_absent && lock_m(&self.ro_baseline_poison).take().is_some() {
            *lock_m(&self.ro_baseline_unclean_dirty) = None;
        }
    }

    fn ensure_ro_writer_healthy(&self) -> Res<()> {
        if self.mode != OpenMode::ReadOnly {
            return Ok(());
        }
        let poison_absent = self.check_ro_poison_marker()?;
        let cur_dirty = self
            .hooks
            .dirty_marker_fingerprint()
            .map_err(|e| io_e("dirty check", e))?;
        let Some(d1) = cur_dirty else {
            self.check_ro_recovery_gen()?;
            self.clear_ro_baseline_poison_if_absent(poison_absent);
            *lock_m(&self.ro_baseline_unclean_dirty) = None;
            return Ok(());
        };
        if !poison_absent && lock_m(&self.ro_baseline_unclean_dirty).as_deref() == Some(d1.as_str())
        {
            self.check_ro_recovery_gen()?;
            return Ok(());
        }
        if poison_absent
            && lock_m(&self.ro_baseline_poison).is_none()
            && lock_m(&self.ro_baseline_unclean_dirty).as_deref() == Some(d1.as_str())
        {
            self.check_ro_recovery_gen()?;
            return Ok(());
        }
        if self.hooks.is_writer_lock_held() {
            self.check_ro_recovery_gen()?;
            self.clear_ro_baseline_poison_if_absent(poison_absent);
            *lock_m(&self.ro_baseline_unclean_dirty) = None;
            return Ok(());
        }
        let d2 = self
            .hooks
            .dirty_marker_fingerprint()
            .map_err(|e| io_e("dirty recheck", e))?;
        let live_now = self.hooks.is_writer_lock_held();
        if d2.as_deref() == Some(d1.as_str()) && !live_now {
            return Err(self.latch_ro_poisoned(
                "gnx-ro-unclean-writer".into(),
                "ro_writer_unclean",
                "writer terminated uncleanly while ReadOnly handle was open; reopen required",
            ));
        }
        let poison_absent_recheck = self.check_ro_poison_marker()?;
        self.check_ro_recovery_gen()?;
        if let Some(ref d2_fp) = d2
            && !live_now
            && self
                .hooks
                .dirty_marker_fingerprint()
                .map_err(|e| io_e("dirty confirm", e))?
                .as_deref()
                == Some(d2_fp.as_str())
            && !self.hooks.is_writer_lock_held()
        {
            return Err(self.latch_ro_poisoned(
                "gnx-ro-unclean-writer".into(),
                "ro_writer_unclean",
                "writer terminated uncleanly while ReadOnly handle was open; reopen required",
            ));
        }
        self.clear_ro_baseline_poison_if_absent(poison_absent_recheck);
        if live_now || d2.is_none() {
            *lock_m(&self.ro_baseline_unclean_dirty) = None;
        }
        Ok(())
    }

    fn with_read<R>(&self, f: impl FnOnce(ReadTransaction) -> Res<R>) -> Res<R> {
        self.ensure_not_poisoned()?;
        let guard = lock_r(&self.db);
        self.ensure_not_poisoned()?;
        self.ensure_ro_writer_healthy()?;
        let out = match guard
            .as_ref()
            .ok_or_else(|| StorageError::io("handle closed"))?
            .begin_read()
        {
            Ok(rx) => f(rx),
            Err(e) => Err(e),
        };
        if let Err(StorageError::IoFailure { ref message }) = out {
            if self.mode == OpenMode::ReadWrite {
                let (slot, persist_rec) = self.mark_poisoned_in_memory("read_io", message);
                drop(guard);
                return Err(self.finish_poison_persistence(slot, persist_rec));
            }
            drop(guard);
            return Err(self.latch_ro_poisoned("gnx-ro-read-io".into(), "ro_read_io", message));
        }
        drop(guard);
        self.ensure_not_poisoned()?;
        self.ensure_ro_writer_healthy()?;
        out
    }

    fn with_write_tx<R>(&self, f: impl FnOnce(&WriteTransaction) -> Res<(bool, R)>) -> Res<R> {
        self.ensure_not_poisoned()?;
        if self.mode == OpenMode::ReadOnly {
            return Err(StorageError::read_only("cannot write on ReadOnly handle"));
        }
        let _gate = lock_m(&self.write_gate);
        self.ensure_not_poisoned()?;
        let guard = lock_r(&self.db);
        self.ensure_not_poisoned()?;
        let Some(DbHandle::ReadWrite(db)) = guard.as_ref() else {
            return Err(StorageError::read_only("handle closed or read-only"));
        };
        let mut tx = match db.begin_write() {
            Ok(tx) => tx,
            Err(e) => {
                let (slot, persist_rec) =
                    self.mark_poisoned_in_memory("begin_write_io", &e.to_string());
                drop(guard);
                return Err(self.finish_poison_persistence(slot, persist_rec));
            }
        };
        if let Err(e) = tx.set_durability(Durability::Immediate) {
            let _ = tx.abort();
            let (slot, persist_rec) =
                self.mark_poisoned_in_memory("set_durability_io", &e.to_string());
            drop(guard);
            return Err(self.finish_poison_persistence(slot, persist_rec));
        }
        let res = f(&tx);
        if res.as_ref().map_or(true, |&(abort, _)| abort) {
            let abort_err = tx.abort().err();
            if let Err(StorageError::IoFailure { message }) = res {
                let (slot, persist_rec) = self.mark_poisoned_in_memory("write_tx_io", &message);
                drop(guard);
                return Err(self.finish_poison_persistence(slot, persist_rec));
            }
            if let Some(e) = abort_err {
                let (slot, persist_rec) = self.mark_poisoned_in_memory("abort_io", &e.to_string());
                drop(guard);
                return Err(self.finish_poison_persistence(slot, persist_rec));
            }
            drop(guard);
            self.ensure_not_poisoned()?;
            return res.map(|(_, v)| v);
        }
        if self.is_poisoned() {
            let _ = tx.abort();
            drop(guard);
            self.ensure_not_poisoned()?;
            return Err(StorageError::KernelPoisoned {
                correlation_id: "gnx-io-poisoned".into(),
                trace_path: None,
                message: "storage handle poisoned".into(),
            });
        }
        let (_, val) = res?;
        if let Err(e) = tx.commit() {
            let (slot, persist_rec) = self.mark_poisoned_in_memory("commit_error", &e.to_string());
            drop(guard);
            return Err(self.finish_poison_persistence(slot, persist_rec));
        }
        drop(guard);
        self.ensure_not_poisoned()?;
        Ok(val)
    }

    fn ensure_not_poisoned(&self) -> Res<()> {
        if !self.poisoned.load(Ordering::Acquire) {
            return Ok(());
        }
        Err(lock_m(&self.poison_detail).as_ref().map_or_else(
            || StorageError::KernelPoisoned {
                correlation_id: "gnx-io-poisoned".into(),
                trace_path: None,
                message: "storage handle poisoned".into(),
            },
            PoisonState::to_err,
        ))
    }

    fn mark_poisoned_in_memory(
        &self,
        reason: &str,
        raw_detail: &str,
    ) -> (MutexGuard<'_, Option<PoisonState>>, Option<PoisonRecord>) {
        let mut slot = lock_m(&self.poison_detail);
        let persist_rec = if slot.is_none() {
            let record = PoisonRecord {
                correlation_id: next_correlation_id(),
                timestamp_us: now_utc_us(),
                reason: reason.into(),
                detail: sanitize(raw_detail),
            };
            *slot = Some(PoisonState {
                record: record.clone(),
                trace_path: None,
                persist_err: None,
            });
            Some(record)
        } else {
            None
        };
        self.poisoned.store(true, Ordering::Release);
        (slot, persist_rec)
    }

    fn finish_poison_persistence(
        &self,
        mut slot: MutexGuard<'_, Option<PoisonState>>,
        persist_rec: Option<PoisonRecord>,
    ) -> StorageError {
        let mut persist_failed = false;
        if let Some(record) = persist_rec {
            let (trace_path, persist_err) = match self.hooks.write_poison_artifacts(&record) {
                Ok(tp) => (tp, None),
                Err(e) => {
                    persist_failed = true;
                    (None, Some(sanitize(&e.to_string())))
                }
            };
            if let Some(state) = slot.as_mut() {
                state.trace_path = trace_path;
                state.persist_err = persist_err;
            }
            if persist_failed && let Some(ref mut lock) = *lock_m(&self.owner_lock) {
                lock.release_writer_live();
            }
        }
        let err = slot
            .as_ref()
            .expect("poison_detail set before finish_poison_persistence")
            .to_err();
        drop(slot);
        if persist_failed {
            let _ = lock_w(&self.db).take();
            let _ = lock_m(&self.owner_lock).take();
        }
        err
    }

    fn poison_handle(&self, reason: &str, raw_detail: &str) -> StorageError {
        let (slot, persist_rec) = self.mark_poisoned_in_memory(reason, raw_detail);
        self.finish_poison_persistence(slot, persist_rec)
    }
}

impl Drop for Storage {
    fn drop(&mut self) {
        if self.closed_cleanly.load(Ordering::Acquire) {
            return;
        }
        let was_poisoned = self.is_poisoned();
        let mut close_ok = true;
        let handle = lock_w(&self.db).take();
        if let Some(h) = handle
            && let Err(err) = h.close()
        {
            close_ok = false;
            if self.mode == OpenMode::ReadWrite && !was_poisoned {
                let _ = self.poison_handle("drop_close_error", &err.to_string());
            }
        }
        if self.mode == OpenMode::ReadWrite
            && !was_poisoned
            && close_ok
            && !std::thread::panicking()
        {
            let _ = self.hooks.clear_dirty_marker();
        }
    }
}

struct OpenPrep {
    probe_full_sync_ok: bool,
    had_poison: bool,
    had_dirty: bool,
    must_verify: bool,
    ro_baseline_recovery_gen: u64,
    ro_baseline_poison: Option<String>,
    ro_baseline_unclean_dirty: Option<String>,
}

fn prepare_open(
    hooks: &dyn StorageHooks,
    options: OpenOptions,
    check_exists: impl Fn() -> Res<bool>,
) -> Res<OpenPrep> {
    let probe_full_sync_ok = if options.mode == OpenMode::ReadWrite {
        run_open_durability_probe(hooks, options.durability)?
    } else {
        false
    };
    let ro_baseline_poison = if options.mode == OpenMode::ReadOnly {
        hooks
            .poison_marker_fingerprint()
            .map_err(|e| io_e("poison check", e))?
    } else {
        None
    };
    let had_poison = if options.mode == OpenMode::ReadOnly {
        ro_baseline_poison.is_some()
    } else {
        hooks
            .has_poison_marker()
            .map_err(|e| io_e("poison check", e))?
    };
    let had_dirty = hooks
        .has_dirty_marker()
        .map_err(|e| io_e("dirty check", e))?;
    let unclean =
        had_dirty && (options.mode == OpenMode::ReadWrite || !hooks.is_writer_lock_held());
    let ro_baseline_unclean_dirty = if options.mode == OpenMode::ReadOnly {
        if unclean {
            match hooks
                .dirty_marker_fingerprint()
                .map_err(|e| io_e("dirty check", e))?
            {
                Some(d1) if !hooks.is_writer_lock_held() => match hooks
                    .dirty_marker_fingerprint()
                    .map_err(|e| {
                    io_e("dirty recheck", e)
                })? {
                    Some(d2) if d1 == d2 && !hooks.is_writer_lock_held() => Some(d2),
                    _ => None,
                },
                _ => None,
            }
        } else if had_poison && had_dirty {
            hooks
                .dirty_marker_fingerprint()
                .map_err(|e| io_e("dirty check", e))?
        } else {
            None
        }
    } else {
        None
    };
    let ro_baseline_recovery_gen = if options.mode == OpenMode::ReadOnly {
        hooks
            .recovery_generation()
            .map_err(|e| io_e("recovery gen check", e))?
    } else {
        0
    };
    let should_evict = had_poison || unclean || options.verify_integrity_on_open;
    if should_evict {
        hooks
            .evict_page_cache()
            .map_err(|e| io_e("fadvise(DontNeed)", e))?;
    }
    let exists = check_exists()?;
    if !exists && (had_poison || had_dirty) {
        return Err(StorageError::unreadable(
            StoreUnreadableReason::IntegrityFailed,
            "store missing while poison or dirty marker exists",
            None,
        ));
    }
    if !exists && (options.mode == OpenMode::ReadOnly || !options.create_if_missing) {
        return Err(StorageError::unreadable(
            StoreUnreadableReason::StoreMissing,
            "store does not exist",
            None,
        ));
    }
    Ok(OpenPrep {
        probe_full_sync_ok,
        had_poison,
        had_dirty,
        must_verify: exists && should_evict,
        ro_baseline_recovery_gen,
        ro_baseline_poison,
        ro_baseline_unclean_dirty,
    })
}

fn make_builder(
    options: OpenOptions,
    concurrency: ConcurrencyMode,
    check_integrity: bool,
) -> Builder {
    let mut b = Builder::new();
    b.set_cache_size(options.cache_size_bytes)
        .set_concurrency_mode(concurrency)
        .set_check_integrity_on_open(check_integrity);
    b
}

fn map_db_err(err: DatabaseError) -> StorageError {
    match err {
        DatabaseError::DatabaseAlreadyOpen => StorageError::StoreLocked {
            message: "redb store already open".into(),
        },
        DatabaseError::UpgradeRequired(v) => StorageError::unreadable(
            StoreUnreadableReason::UnsupportedFormatVersion,
            format!("redb v{v} requires upgrade"),
            None,
        ),
        DatabaseError::RepairAborted => StorageError::unreadable(
            StoreUnreadableReason::IntegrityFailed,
            "unclean store cannot open read-only",
            Some("reopen ReadWrite to verify"),
        ),
        DatabaseError::Storage(s) => StorageError::from(s),
        other => io_e("redb open", other),
    }
}

fn init_empty_store(db: &Database, durability: Durability) -> Res<()> {
    let mut tx = db.begin_write()?;
    tx.set_durability(durability)
        .map_err(|e| io_e("set_durability", e))?;
    {
        let mut meta = tx.open_table(META_SCHEMA)?;
        let fmt = StoreFormatMeta {
            format_version: STORE_FORMAT_VERSION,
            created_at_us: now_utc_us(),
        }
        .encode();
        meta.insert(META_KEY_FORMAT, fmt.as_slice())?;
        meta.insert(
            META_KEY_COUNTERS,
            encode_json_row(&StoreCounters::default()).as_slice(),
        )?;
        meta.insert(META_KEY_WITHDRAWALS_BACKFILL, b"1".as_slice())?;
        let _ = (
            WriteTables::open(&tx)?,
            tx.open_table(INDEX_LOG)?,
            tx.open_table(IDEMPOTENCY_KEYS)?,
            tx.open_table(IDEMPOTENCY_ORDER)?,
            tx.open_table(BATCH_RECEIPTS)?,
            tx.open_table(INDEX_COVERAGE)?,
            tx.open_table(SOURCE_MANIFEST)?,
            tx.open_table(EXTRACTION_LEDGER)?,
            tx.open_table(FACT_WITHDRAWALS)?,
            tx.open_table(FACT_PURGES)?,
        );
    }
    tx.commit().map_err(|e| io_e("init commit", e))
}

fn read_counters<T: ReadableTable<&'static str, &'static [u8]>>(tbl: &T) -> Res<StoreCounters> {
    let g = tbl
        .get(META_KEY_COUNTERS)?
        .ok_or_else(|| StorageError::corrupt("missing META_SCHEMA counters"))?;
    decode_json_row(g.value(), 512)
}

fn verify_format_fence(rx: &ReadTransaction) -> Res<StoreFormatMeta> {
    let miss = |m| StorageError::unreadable(StoreUnreadableReason::MissingFormatMeta, m, None);
    let meta = rx.open_table(META_SCHEMA).map_err(|e| match e {
        redb::TableError::TableDoesNotExist(_) => miss("META_SCHEMA missing"),
        other => StorageError::from(other),
    })?;
    let g = meta
        .get(META_KEY_FORMAT)?
        .ok_or_else(|| miss("META_SCHEMA lacks FORMAT"))?;
    let fmt = StoreFormatMeta::decode(g.value())?;
    if fmt.format_version != STORE_FORMAT_VERSION {
        return Err(StorageError::unreadable(
            StoreUnreadableReason::UnsupportedFormatVersion,
            format!(
                "unsupported format v{} (expected v{STORE_FORMAT_VERSION})",
                fmt.format_version
            ),
            Some("upgrade gbrain-next or restore a v1 store"),
        ));
    }
    Ok(fmt)
}

fn verify_structural_integrity(rx: &ReadTransaction) -> Res<IntegritySummary> {
    let epoch = read_counters(&rx.open_table(META_SCHEMA)?)?.epoch;
    let (pm, pb, p2s, si, ps, ch) = (
        rx.open_table(PAGE_META)?,
        rx.open_table(PAGE_BODIES)?,
        rx.open_table(PAGE_ID_TO_SLOT)?,
        rx.open_table(SLUG_INDEX)?,
        rx.open_table(POLICY_SETS)?,
        rx.open_table(CHUNKS)?,
    );
    let mut live_slots = HashSet::new();
    for item in pm.iter()? {
        let (k, v) = item?;
        let (slot, row) = (k.value(), PageMetaRow::decode(v.value())?);
        let sk = make_slug_key(row.source_id.as_str(), row.slug.as_str());
        if row.dense_slot != slot
            || pb.get(slot)?.is_none()
            || p2s.get(row.page_id.get())?.map(|g| g.value()) != Some(slot)
            || si.get(sk.as_slice())?.map(|g| g.value()) != Some(slot)
            || ps.get(row.acl_ref.0)?.is_none()
        {
            return Err(StorageError::corrupt(format!(
                "inconsistent page index at slot {slot}"
            )));
        }
        live_slots.insert(slot);
    }
    let live_n = live_slots.len() as u64;
    if pb.len()? != live_n || p2s.len()? != live_n || si.len()? != live_n {
        return Err(StorageError::corrupt("orphan page index entry"));
    }
    let mut chunk_count = 0_u64;
    for item in ch.iter()? {
        let r = ChunkRow::decode(item?.1.value())?;
        if !live_slots.contains(&r.dense_slot) {
            return Err(StorageError::corrupt(format!(
                "orphan chunk slot {}",
                r.dense_slot
            )));
        }
        chunk_count += 1;
    }
    let policy_count = ps.iter()?.try_fold(0_u64, |n, it| {
        PolicyKey::decode(it?.1.value()).map(|_| n + 1)
    })?;
    Ok(IntegritySummary {
        epoch,
        page_count: live_slots.len() as u64,
        chunk_count,
        policy_count,
    })
}

struct WriteTables<'tx> {
    pm: Table<'tx, u32, &'static [u8]>,
    pb: Table<'tx, u32, &'static [u8]>,
    p2s: Table<'tx, u64, u32>,
    si: Table<'tx, &'static [u8], u32>,
    ps: Table<'tx, u32, &'static [u8]>,
    pk2r: Table<'tx, &'static [u8], u32>,
    ch: Table<'tx, u64, &'static [u8]>,
    pc: Table<'tx, u32, &'static [u8]>,
    links: Table<'tx, &'static [u8], &'static [u8]>,
    backlinks: Table<'tx, &'static [u8], &'static [u8]>,
    aliases: Table<'tx, &'static [u8], &'static [u8]>,
    page_aliases: Table<'tx, u32, &'static [u8]>,
}

impl<'tx> WriteTables<'tx> {
    fn open(tx: &'tx WriteTransaction) -> Res<Self> {
        Ok(Self {
            pm: tx.open_table(PAGE_META)?,
            pb: tx.open_table(PAGE_BODIES)?,
            p2s: tx.open_table(PAGE_ID_TO_SLOT)?,
            si: tx.open_table(SLUG_INDEX)?,
            ps: tx.open_table(POLICY_SETS)?,
            pk2r: tx.open_table(POLICY_KEY_TO_REF)?,
            ch: tx.open_table(CHUNKS)?,
            pc: tx.open_table(PAGE_CHUNKS)?,
            links: tx.open_table(LINKS)?,
            backlinks: tx.open_table(BACKLINKS)?,
            aliases: tx.open_table(ALIASES)?,
            page_aliases: tx.open_table(PAGE_ALIASES)?,
        })
    }

    fn clear_dependent(&mut self, slot: u32) -> Res<()> {
        if let Some(g) = self.pc.remove(slot)? {
            for cid in decode_json_row::<Vec<ChunkId>>(g.value(), MAX_DECODE_BLOB_BYTES)? {
                let _ = self.ch.remove(cid.get())?;
            }
        }
        for (lk, vb) in scan_kv_prefix(&self.links, &slot_pfx(slot))? {
            let r = LinkRow::decode(&vb)?;
            let _ = self.links.remove(lk.as_slice())?;
            let bk = make_backlink_key(
                r.to_source.as_str(),
                r.to_slug.as_str(),
                r.from_slot,
                r.link_type.as_str(),
            );
            let _ = self.backlinks.remove(bk.as_slice())?;
        }
        if let Some(g) = self.page_aliases.remove(slot)? {
            for norm in decode_json_row::<Vec<String>>(g.value(), MAX_DECODE_BLOB_BYTES)? {
                let _ = self
                    .aliases
                    .remove(make_alias_key(&norm, slot).as_slice())?;
            }
        }
        Ok(())
    }

    fn apply_upsert(
        &mut self,
        up: &StagedUpsert<'_>,
        c: &mut StoreCounters,
    ) -> Res<IndexLogMutation> {
        let p = up.page;
        let existing = self.p2s.get(p.page_id.get())?.map(|g| g.value());
        let new_sk = make_slug_key(p.source_id.as_str(), p.slug.as_str());
        if let Some(owner) = self.si.get(new_sk.as_slice())?.map(|g| g.value())
            && existing != Some(owner)
        {
            return Err(StorageError::conflict(format!(
                "slug '{}/{}' already owned",
                p.source_id, p.slug
            )));
        }
        let (slot, revision) = if let Some(slot) = existing {
            let old = decode_meta(self.pm.get(slot)?)?;
            let old_sk = make_slug_key(old.source_id.as_str(), old.slug.as_str());
            if old_sk != new_sk {
                let _ = self.si.remove(old_sk.as_slice())?;
            }
            self.clear_dependent(slot)?;
            (slot, old.revision.saturating_add(1))
        } else {
            let s = c.next_slot;
            c.next_slot = s
                .checked_add(1)
                .ok_or_else(|| StorageError::io("dense_slot overflow"))?;
            (s, 1)
        };
        let acl_ref = if let Some(r) = self.pk2r.get(up.policy_bytes.as_slice())? {
            AclRef(r.value())
        } else {
            let r = c.next_acl_ref;
            c.next_acl_ref = r
                .checked_add(1)
                .ok_or_else(|| StorageError::io("acl_ref overflow"))?;
            self.pk2r.insert(up.policy_bytes.as_slice(), r)?;
            self.ps.insert(r, up.policy_bytes.as_slice())?;
            AclRef(r)
        };
        let row = PageMetaRow {
            dense_slot: slot,
            page_id: p.page_id,
            source_id: p.source_id.clone(),
            slug: p.slug.clone(),
            title: p.title.clone(),
            member_owner_id: up.member_owner_id.clone(),
            page_type: p.page_type.clone(),
            acl_ref,
            effective_date_us: p.effective_date_us,
            deleted_at_us: None,
            revision,
            body_len: up.body_len,
            chunk_count: p.chunks.len() as u32,
        };
        self.pm.insert(slot, row.encode().as_slice())?;
        self.pb.insert(slot, up.compressed_body_blob.as_slice())?;
        self.p2s.insert(p.page_id.get(), slot)?;
        self.si.insert(new_sk.as_slice(), slot)?;

        let mut chunk_ids = Vec::with_capacity(p.chunks.len());
        for ch in &p.chunks {
            if self
                .ch
                .get(ch.chunk_id.get())?
                .map(|g| ChunkRow::decode(g.value()))
                .transpose()?
                .is_some_and(|c| c.dense_slot != slot)
            {
                return Err(StorageError::conflict(format!(
                    "chunk_id {} already owned",
                    ch.chunk_id
                )));
            }
            let cr = ChunkRow {
                dense_slot: slot,
                section_id: ch.section_id,
                byte_start: ch.byte_start,
                byte_end: ch.byte_end,
                doc_len: ch.doc_len,
            };
            self.ch.insert(ch.chunk_id.get(), cr.encode().as_slice())?;
            chunk_ids.push(ch.chunk_id);
        }
        self.pc
            .insert(slot, encode_json_row(&chunk_ids).as_slice())?;
        for l in &p.links {
            let lr = LinkRow {
                from_slot: slot,
                link_type: l.link_type.clone(),
                to_source: l.to_source.clone(),
                to_slug: l.to_slug.clone(),
                created_at_us: l.created_at_us,
            }
            .encode();
            let (lt, ts, tg) = (
                l.link_type.as_str(),
                l.to_source.as_str(),
                l.to_slug.as_str(),
            );
            self.links
                .insert(make_link_key(slot, lt, ts, tg).as_slice(), lr.as_slice())?;
            self.backlinks.insert(
                make_backlink_key(ts, tg, slot, lt).as_slice(),
                lr.as_slice(),
            )?;
        }
        let mut norms = Vec::with_capacity(up.normalized_aliases.len());
        for (norm, raw) in &up.normalized_aliases {
            self.aliases.insert(
                make_alias_key(norm, slot).as_slice(),
                raw.as_str().as_bytes(),
            )?;
            norms.push(norm.clone());
        }
        self.page_aliases
            .insert(slot, encode_json_row(&norms).as_slice())?;
        Ok(IndexLogMutation {
            kind: IndexLogOpKind::UpsertPage,
            dense_slot: slot,
            page_id: p.page_id,
            source_id: p.source_id.clone(),
            acl_ref,
            chunk_ids,
        })
    }
}

fn decode_meta(g: Option<redb::AccessGuard<'_, &[u8]>>) -> Res<PageMetaRow> {
    PageMetaRow::decode(
        g.ok_or_else(|| StorageError::corrupt("missing PAGE_META"))?
            .value(),
    )
}

enum BatchTxOutcome {
    Replayed(IdempotencyRecord),
    Applied { epoch: u64, op_count: u32 },
}

fn apply_validated_batch(
    tx: &WriteTransaction,
    batch: &ValidatedBatch<'_>,
    now_us: i64,
    max_idem: usize,
    min_ret_us: i64,
) -> Res<BatchTxOutcome> {
    let mut meta_tbl = tx.open_table(META_SCHEMA)?;
    let mut wt = WriteTables::open(tx)?;
    let (mut il, mut ik, mut io_ord) = (
        tx.open_table(INDEX_LOG)?,
        tx.open_table(IDEMPOTENCY_KEYS)?,
        tx.open_table(IDEMPOTENCY_ORDER)?,
    );
    let (mut receipts, mut coverage, mut manifest, mut extraction, mut withdrawals, mut purges) = (
        tx.open_table(BATCH_RECEIPTS)?,
        tx.open_table(INDEX_COVERAGE)?,
        tx.open_table(SOURCE_MANIFEST)?,
        tx.open_table(EXTRACTION_LEDGER)?,
        tx.open_table(FACT_WITHDRAWALS)?,
        tx.open_table(FACT_PURGES)?,
    );
    if let Some(g) = ik.get(batch.request_id.as_str())? {
        let rec = IdempotencyRecord::decode(g.value())?;
        return if rec.request_sha256 == batch.request_sha256 {
            Ok(BatchTxOutcome::Replayed(rec))
        } else {
            Err(StorageError::conflict(format!(
                "idempotency key '{}' reused with different payload",
                batch.request_id
            )))
        };
    }
    let mut c = read_counters(&meta_tbl)?;
    c.epoch = c
        .epoch
        .checked_add(1)
        .ok_or_else(|| StorageError::io("epoch overflow"))?;
    c.next_idem_seq = c
        .next_idem_seq
        .checked_add(1)
        .ok_or_else(|| StorageError::io("idem seq overflow"))?;
    let mut log_mutations = Vec::new();

    for op in &batch.ops {
        match op {
            StagedOp::UpsertPage(up) => {
                log_mutations.push(wt.apply_upsert(up, &mut c)?);
            }
            StagedOp::SoftDeletePage {
                page_id,
                deleted_at_us,
            } => {
                let slot = wt
                    .p2s
                    .get(page_id.get())?
                    .ok_or(StorageError::NotFound)?
                    .value();
                let mut row = decode_meta(wt.pm.get(slot)?)?;
                row.deleted_at_us = Some(*deleted_at_us);
                row.revision = row.revision.saturating_add(1);
                let encoded = row.encode();
                if encoded.len() > MAX_DECODE_STRING_BYTES {
                    return Err(StorageError::BatchLimitExceeded {
                        message: format!(
                            "PAGE_META exceeds cap ({} > {MAX_DECODE_STRING_BYTES})",
                            encoded.len()
                        ),
                    });
                }
                wt.pm.insert(slot, encoded.as_slice())?;
                log_mutations.push(IndexLogMutation {
                    kind: IndexLogOpKind::SoftDeletePage,
                    dense_slot: slot,
                    page_id: *page_id,
                    source_id: row.source_id,
                    acl_ref: row.acl_ref,
                    chunk_ids: Vec::new(),
                });
            }
            StagedOp::PurgePage { page_id } => {
                let slot = wt
                    .p2s
                    .remove(page_id.get())?
                    .ok_or(StorageError::NotFound)?
                    .value();
                let row = decode_meta(wt.pm.remove(slot)?)?;
                let _ = wt.pb.remove(slot)?;
                let _ = wt
                    .si
                    .remove(make_slug_key(row.source_id.as_str(), row.slug.as_str()).as_slice())?;
                wt.clear_dependent(slot)?;
                log_mutations.push(IndexLogMutation {
                    kind: IndexLogOpKind::PurgePage,
                    dense_slot: slot,
                    page_id: *page_id,
                    source_id: row.source_id,
                    acl_ref: row.acl_ref,
                    chunk_ids: Vec::new(),
                });
            }
            StagedOp::RecordBatchReceipt(r) => {
                apply_batch_receipt(r, &mut c, &mut meta_tbl, &mut receipts, &mut coverage)?;
            }
            StagedOp::UpdateSourceManifest(m) => {
                manifest.insert(m.source_id.as_str(), m.encode().as_slice())?;
            }
            StagedOp::RecordExtractionStatus(e) => {
                extraction.insert(
                    make_scoped_key(e.source_id.as_str(), e.doc_id.as_str()).as_slice(),
                    e.encode().as_slice(),
                )?;
            }
            StagedOp::RecordFactWithdrawal(w) => {
                insert_fact_withdrawal(&mut withdrawals, w)?;
            }
            StagedOp::RecordFactWithdrawals(ws) => {
                for w in *ws {
                    insert_fact_withdrawal(&mut withdrawals, w)?;
                }
            }
            StagedOp::RecordFactPurge(p) => {
                insert_fact_purge(&mut purges, p)?;
            }
            StagedOp::RecordFactPurges(ps) => {
                for p in *ps {
                    insert_fact_purge(&mut purges, p)?;
                }
            }
        }
    }

    il.insert(
        c.epoch,
        IndexLogEntry {
            epoch: c.epoch,
            mutations: log_mutations,
        }
        .encode()
        .as_slice(),
    )?;
    let op_count = batch.ops.len() as u32;
    let idem = IdempotencyRecord {
        request_sha256: batch.request_sha256,
        committed_epoch: c.epoch,
        seq: c.next_idem_seq,
        created_at_us: now_us,
        op_count,
    };
    ik.insert(batch.request_id.as_str(), idem.encode().as_slice())?;
    io_ord.insert(c.next_idem_seq, batch.request_id.as_str())?;
    evict_idempotency_keys(
        &mut ik,
        &mut io_ord,
        max_idem,
        c.next_idem_seq,
        now_us,
        min_ret_us,
    )?;
    meta_tbl.insert(META_KEY_COUNTERS, encode_json_row(&c).as_slice())?;
    Ok(BatchTxOutcome::Applied {
        epoch: c.epoch,
        op_count,
    })
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct W34RunMeta {
    run_seq: u64,
    first_recorded_at_us: TimestampUs,
    #[serde(default)]
    min_floor_us: Option<TimestampUs>,
    expected_batches: u32,
    committed_batches: u32,
    failed_batches: u32,
}

fn insert_fact_withdrawal(
    withdrawals: &mut Table<'_, &[u8], &[u8]>,
    w: &crate::overlay::FactWithdrawalInput,
) -> Res<()> {
    let subj = w.subject.as_ref().map(PageSlug::as_str);
    for hk in w.hash_keys() {
        let row = FactWithdrawalRow {
            source_id: w.source_id.clone(),
            subject: w.subject.clone(),
            fact_hash: hk.clone(),
            withdrawn_at_us: w.withdrawn_at_us,
            reason: w.reason.clone(),
        };
        let key = make_fact_ledger_key(w.source_id.as_str(), subj, &hk);
        withdrawals.insert(key.as_slice(), row.encode().as_slice())?;
    }
    Ok(())
}

fn insert_fact_purge(
    purges: &mut Table<'_, &[u8], &[u8]>,
    p: &crate::overlay::FactPurgeInput,
) -> Res<()> {
    let subj = p.subject.as_ref().map(PageSlug::as_str);
    for hk in p.hash_keys() {
        let row = FactPurgeRow {
            source_id: p.source_id.clone(),
            subject: p.subject.clone(),
            fact_hash: hk.clone(),
            purged_at_us: p.purged_at_us,
        };
        let key = make_fact_ledger_key(p.source_id.as_str(), subj, &hk);
        purges.insert(key.as_slice(), row.encode().as_slice())?;
    }
    Ok(())
}

fn w34_effective_watermark(m: &W34RunMeta) -> TimestampUs {
    m.min_floor_us.map_or(m.first_recorded_at_us, |floor| {
        floor.max(m.first_recorded_at_us)
    })
}

fn w34_run_meta_key(source_id: &str, run_id: &str) -> String {
    format!("w34_run:{}:{source_id}:{run_id}", source_id.len())
}

fn load_or_backfill_w34_run_meta(
    source_id: &str,
    run_id: &str,
    counters: &mut StoreCounters,
    meta_tbl: &mut Table<'_, &str, &[u8]>,
    receipts: &Table<'_, &[u8], &[u8]>,
    assign_active_seq: bool,
) -> Res<Option<W34RunMeta>> {
    let meta_key = w34_run_meta_key(source_id, run_id);
    if let Some(g) = meta_tbl.get(meta_key.as_str())? {
        return Ok(Some(decode_json_row(g.value(), 512)?));
    }
    let mut run_pfx = make_scoped_key(source_id, run_id);
    run_pfx.push(0);
    let existing = scan_kv_prefix(receipts, &run_pfx)?;
    if existing.is_empty() {
        return Ok(None);
    }
    let (mut first_ts, mut expected_batches, mut committed, mut failed) =
        (None, None, 0_u32, 0_u32);
    for (_, vb) in existing {
        let r = BatchReceipt::decode(&vb)?;
        if r.expected_batches == 0 || r.batch_index >= r.expected_batches {
            return Err(StorageError::corrupt(
                "invalid expected_batches or batch_index in BATCH_RECEIPTS",
            ));
        }
        match expected_batches {
            None => expected_batches = Some(r.expected_batches),
            Some(exp) if exp != r.expected_batches => {
                return Err(StorageError::corrupt(
                    "inconsistent expected_batches in BATCH_RECEIPTS",
                ));
            }
            Some(_) => {}
        }
        first_ts = Some(first_ts.map_or(r.recorded_at_us, |cur: TimestampUs| {
            cur.min(r.recorded_at_us)
        }));
        match r.status {
            BatchReceiptStatus::Committed => committed = committed.saturating_add(1),
            BatchReceiptStatus::Failed => failed = failed.saturating_add(1),
        }
    }
    let first_recorded_at_us = first_ts.expect("non-empty");
    let run_seq = if assign_active_seq {
        counters.next_w34_run_seq = counters
            .next_w34_run_seq
            .checked_add(1)
            .ok_or_else(|| StorageError::io("w34 run seq overflow"))?;
        counters.next_w34_run_seq
    } else {
        0
    };
    let meta = W34RunMeta {
        run_seq,
        first_recorded_at_us,
        min_floor_us: None,
        expected_batches: expected_batches.expect("non-empty"),
        committed_batches: committed,
        failed_batches: failed,
    };
    meta_tbl.insert(meta_key.as_str(), encode_json_row(&meta).as_slice())?;
    Ok(Some(meta))
}

fn apply_batch_receipt(
    receipt: &BatchReceipt,
    counters: &mut StoreCounters,
    meta_tbl: &mut Table<'_, &str, &[u8]>,
    receipts: &mut Table<'_, &[u8], &[u8]>,
    coverage: &mut Table<'_, &str, &[u8]>,
) -> Res<()> {
    let mut full_key = make_scoped_key(receipt.source_id.as_str(), receipt.run_id.as_str());
    full_key.push(0);
    full_key.extend_from_slice(&receipt.batch_index.to_be_bytes());
    let prev_batch = receipts
        .get(full_key.as_slice())?
        .map(|g| BatchReceipt::decode(g.value()))
        .transpose()?;
    if let Some(ref prev) = prev_batch {
        if prev.expected_batches == 0 || prev.batch_index >= prev.expected_batches {
            return Err(StorageError::corrupt(
                "invalid expected_batches or batch_index in BATCH_RECEIPTS",
            ));
        }
        if prev.expected_batches != receipt.expected_batches {
            return Err(StorageError::conflict("run changed expected_batches"));
        }
    }

    let prev_cov = coverage
        .get(receipt.source_id.as_str())?
        .map(|g| IndexCoverageRow::decode(g.value()))
        .transpose()?;
    let active_meta = if let Some(ref prev) = prev_cov
        && prev.run_id != receipt.run_id
    {
        load_or_backfill_w34_run_meta(
            receipt.source_id.as_str(),
            prev.run_id.as_str(),
            counters,
            meta_tbl,
            receipts,
            true,
        )?
    } else {
        None
    };

    let meta_key = w34_run_meta_key(receipt.source_id.as_str(), receipt.run_id.as_str());
    let mut run_meta = if let Some(m) = load_or_backfill_w34_run_meta(
        receipt.source_id.as_str(),
        receipt.run_id.as_str(),
        counters,
        meta_tbl,
        receipts,
        active_meta.is_none(),
    )? {
        if m.expected_batches != receipt.expected_batches {
            return Err(StorageError::conflict("run changed expected_batches"));
        }
        m
    } else {
        counters.next_w34_run_seq = counters
            .next_w34_run_seq
            .checked_add(1)
            .ok_or_else(|| StorageError::io("w34 run seq overflow"))?;
        W34RunMeta {
            run_seq: counters.next_w34_run_seq,
            first_recorded_at_us: receipt.recorded_at_us,
            min_floor_us: None,
            expected_batches: receipt.expected_batches,
            committed_batches: 0,
            failed_batches: 0,
        }
    };

    let is_retry = prev_batch.is_some();
    if !is_retry {
        run_meta.first_recorded_at_us = run_meta.first_recorded_at_us.min(receipt.recorded_at_us);
    }
    if let Some(prev) = prev_batch {
        match prev.status {
            BatchReceiptStatus::Committed => {
                run_meta.committed_batches = run_meta.committed_batches.saturating_sub(1);
            }
            BatchReceiptStatus::Failed => {
                run_meta.failed_batches = run_meta.failed_batches.saturating_sub(1);
            }
        }
    }
    match receipt.status {
        BatchReceiptStatus::Committed => {
            run_meta.committed_batches = run_meta.committed_batches.saturating_add(1);
        }
        BatchReceiptStatus::Failed => {
            run_meta.failed_batches = run_meta.failed_batches.saturating_add(1);
        }
    }

    let should_update = match prev_cov {
        None => true,
        Some(ref prev) if prev.run_id == receipt.run_id => true,
        Some(_) => match active_meta {
            Some(ref active) => {
                !is_retry
                    && run_meta.run_seq > active.run_seq
                    && run_meta.first_recorded_at_us >= w34_effective_watermark(active)
            }
            None => true,
        },
    };
    if should_update && let Some(ref active) = active_meta {
        let prior_wm = w34_effective_watermark(active);
        run_meta.min_floor_us = Some(
            run_meta
                .min_floor_us
                .map_or(prior_wm, |cur| cur.max(prior_wm)),
        );
    }

    receipts.insert(full_key.as_slice(), receipt.encode().as_slice())?;
    meta_tbl.insert(meta_key.as_str(), encode_json_row(&run_meta).as_slice())?;

    if should_update {
        let cov = IndexCoverageRow {
            run_id: receipt.run_id.clone(),
            expected_batches: receipt.expected_batches,
            committed_batches: run_meta.committed_batches,
            failed_batches: run_meta.failed_batches,
            checkpoint_complete: run_meta.failed_batches == 0
                && receipt.expected_batches > 0
                && run_meta.committed_batches == receipt.expected_batches,
        };
        coverage.insert(receipt.source_id.as_str(), cov.encode().as_slice())?;
    }
    Ok(())
}

fn evict_idempotency_keys(
    ik: &mut Table<'_, &str, &[u8]>,
    io_ord: &mut Table<'_, u64, &str>,
    max_keys: usize,
    current_seq: u64,
    now_us: i64,
    min_ret_us: i64,
) -> Res<()> {
    let over_cap = (ik.len()? as usize).saturating_sub(max_keys);
    let expire_before = (min_ret_us > 0).then(|| now_us.saturating_sub(min_ret_us));
    let (mut victims, mut expired_pruned) = (Vec::new(), 0_usize);
    for item in io_ord.iter()? {
        let (k, v) = item?;
        let (seq, req_id) = (k.value(), v.value().to_owned());
        if seq == current_seq {
            continue;
        }
        if victims.len() < over_cap {
            victims.push((seq, req_id));
            continue;
        }
        let Some(cutoff) = expire_before else {
            break;
        };
        if expired_pruned >= 64 {
            break;
        }
        let expired = match ik.get(req_id.as_str())? {
            Some(g) => IdempotencyRecord::decode(g.value())?.created_at_us < cutoff,
            None => true,
        };
        if expired {
            victims.push((seq, req_id));
            expired_pruned += 1;
        } else {
            break;
        }
    }
    for (seq, req_id) in victims {
        let _ = io_ord.remove(seq)?;
        let _ = ik.remove(req_id.as_str())?;
    }
    Ok(())
}

fn scope_has_invalid_folder_coverage(scope: &AccessScope) -> bool {
    let TrustCaller::Remote(access) = scope.caller() else {
        return false;
    };
    access.folder_coverage.iter().any(|entry| {
        let (src, pfx) = (entry.source_id.as_str(), entry.prefix.as_str());
        !SourceNamespace::is_valid(src) || (!pfx.is_empty() && !is_valid_folder_prefix(pfx))
    })
}

fn authorize_link_target(
    slug_tbl: &redb::ReadOnlyTable<&[u8], u32>,
    meta_tbl: &redb::ReadOnlyTable<u32, &[u8]>,
    ps_tbl: &redb::ReadOnlyTable<u32, &[u8]>,
    policies: &mut HashMap<AclRef, PolicyKey>,
    to_src: &SourceNamespace,
    to_slug: &PageSlug,
    scope: &AccessScope,
) -> Res<bool> {
    if let Some(g) = slug_tbl.get(make_slug_key(to_src.as_str(), to_slug.as_str()).as_slice())? {
        return Ok(
            check_slot_access(meta_tbl, ps_tbl, policies, g.value(), scope, false)?.is_some(),
        );
    }
    if scope.is_remote() {
        return Ok(false);
    }
    Ok(ChunkPolicyMeta::public_world(to_src.clone(), to_slug.clone()).allows(scope))
}

fn read_body_blob(rx: &ReadTransaction, slot: u32) -> Res<Vec<u8>> {
    let pb = rx.open_table(PAGE_BODIES)?;
    Ok(pb
        .get(slot)?
        .ok_or_else(|| StorageError::corrupt("missing PAGE_BODIES"))?
        .value()
        .to_vec())
}

fn eval_meta_policy(
    meta: PageMetaRow,
    policy: &PolicyKey,
    scope: &AccessScope,
    for_fact: bool,
) -> Option<PageMetaRow> {
    let cm = policy.to_chunk_policy_meta(meta.slug.clone(), meta.deleted_at_us.is_some());
    let ok = (if for_fact {
        cm.allows_fact(scope)
    } else {
        cm.allows(scope)
    }) && enforce_member_owner_guard(&meta, &cm, scope, for_fact);
    ok.then_some(meta)
}

fn authorize_slot(
    rx: &ReadTransaction,
    slot: u32,
    scope: &AccessScope,
    for_fact: bool,
) -> Res<Option<PageMetaRow>> {
    let (pm, ps) = (rx.open_table(PAGE_META)?, rx.open_table(POLICY_SETS)?);
    let Some(mg) = pm.get(slot)? else {
        return Ok(None);
    };
    let meta = PageMetaRow::decode(mg.value())?;
    let Some(pg) = ps.get(meta.acl_ref.0)? else {
        return Ok(None);
    };
    Ok(eval_meta_policy(
        meta,
        &PolicyKey::decode(pg.value())?,
        scope,
        for_fact,
    ))
}

fn resolve_authorized_page(
    rx: &ReadTransaction,
    page_id: PageId,
    scope: &AccessScope,
) -> Res<PageMetaRow> {
    let slot = rx
        .open_table(PAGE_ID_TO_SLOT)?
        .get(page_id.get())?
        .map(|g| g.value())
        .ok_or(StorageError::NotFound)?;
    authorize_slot(rx, slot, scope, false)?.ok_or(StorageError::NotFound)
}

fn check_slot_access(
    meta_tbl: &redb::ReadOnlyTable<u32, &[u8]>,
    ps_tbl: &redb::ReadOnlyTable<u32, &[u8]>,
    policies: &mut HashMap<AclRef, PolicyKey>,
    slot: u32,
    scope: &AccessScope,
    for_fact: bool,
) -> Res<Option<PageMetaRow>> {
    let Some(mg) = meta_tbl.get(slot)? else {
        return Ok(None);
    };
    let meta = PageMetaRow::decode(mg.value())?;
    if let std::collections::hash_map::Entry::Vacant(e) = policies.entry(meta.acl_ref) {
        let Some(pg) = ps_tbl.get(meta.acl_ref.0)? else {
            return Ok(None);
        };
        e.insert(PolicyKey::decode(pg.value())?);
    }
    Ok(policies
        .get(&meta.acl_ref)
        .and_then(|p| eval_meta_policy(meta, p, scope, for_fact)))
}

fn enforce_member_owner_guard(
    meta: &PageMetaRow,
    cm: &gbrain_next_domain::ChunkPolicyMeta,
    scope: &AccessScope,
    for_fact: bool,
) -> bool {
    let TrustCaller::Remote(access) = scope.caller() else {
        return true;
    };
    let Some(owner) = meta.member_owner_id.as_ref() else {
        return true;
    };
    let caller_member = access.identity.iter().find_map(Principal::member_id);
    if access.owner_reads_restricted && caller_member != Some(owner.as_str()) {
        let mut w: WireCallerAccess = (***access).clone();
        w.owner_reads_restricted = false;
        let Ok(narrowed_caller) = CallerAccess::from_wire(w) else {
            return false;
        };
        let narrowed = AccessScope::remote(
            narrowed_caller,
            scope.source_filter().cloned(),
            scope.policy_capabilities_required(),
        );
        if !(if for_fact {
            cm.allows_fact(&narrowed)
        } else {
            cm.allows(&narrowed)
        }) {
            return false;
        }
    }
    !(for_fact
        && access.labelled_only
        && (!access.lineage || access.owner)
        && caller_member != Some(owner.as_str()))
}

fn scan_prefix<V: redb::Value + 'static, R>(
    tbl: &impl ReadableTable<&'static [u8], V>,
    pfx: &[u8],
    mut f: impl FnMut(&[u8], V::SelfType<'_>) -> R,
) -> Res<Vec<R>> {
    let upper = prefix_upper_bound(pfx);
    let iter = match upper.as_deref() {
        Some(end) => tbl.range(pfx..end)?,
        None => tbl.range(pfx..)?,
    };
    let mut out = Vec::new();
    for item in iter {
        let (k, v) = item?;
        out.push(f(k.value(), v.value()));
    }
    Ok(out)
}
fn scan_u32_prefix(tbl: &impl ReadableTable<&'static [u8], u32>, pfx: &[u8]) -> Res<Vec<u32>> {
    scan_prefix(tbl, pfx, |_, v| v)
}
fn scan_kv_prefix(
    tbl: &impl ReadableTable<&'static [u8], &'static [u8]>,
    pfx: &[u8],
) -> Res<Vec<KvRow>> {
    scan_prefix(tbl, pfx, |k, v| (k.to_vec(), v.to_vec()))
}

fn open_fs_rw_db(
    path: &Path,
    create: bool,
    options: OpenOptions,
    must_verify: bool,
) -> Res<Database> {
    let mut opts = fs::OpenOptions::new();
    opts.read(true).write(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::custom_flags(
        &mut opts,
        (rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::NONBLOCK)
            .bits()
            .cast_signed(),
    );
    if create {
        opts.create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
    }
    let f = opts.open(path).map_err(|e| io_e("open store", e))?;
    let meta = f.metadata().map_err(|e| io_e("stat store", e))?;
    if !meta.is_file() {
        return Err(StorageError::io("store.redb is not a regular file"));
    }
    #[cfg(unix)]
    crate::durability::tighten_fd_mode(&f, 0o600).map_err(|e| io_e("chmod store", e))?;
    if !create && meta.len() == 0 {
        return Err(StorageError::corrupt("store.redb is 0 bytes"));
    }
    let builder = make_builder(options, ConcurrencyMode::SingleWriter, must_verify);
    match options.durability {
        DurabilityMode::Barrier => builder.create_with_backend(BarrierBackend {
            inner: FileBackend::new(f),
        }),
        DurabilityMode::FullSync => {
            let sync_fd = f.try_clone().map_err(|e| io_e("clone store fd", e))?;
            builder.create_with_backend(FullSyncBackend {
                inner: FileBackend::new(f),
                sync_fd,
            })
        }
    }
    .map_err(map_db_err)
}

fn open_fs_ro_db(path: &Path, options: OpenOptions, must_verify: bool) -> Res<ReadOnlyDatabase> {
    let mut opts = fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::custom_flags(
        &mut opts,
        (rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::NONBLOCK)
            .bits()
            .cast_signed(),
    );
    let f = opts.open(path).map_err(|e| io_e("open store ro", e))?;
    let meta = f.metadata().map_err(|e| io_e("stat store ro", e))?;
    if !meta.is_file() {
        return Err(StorageError::io("store.redb is not a regular file"));
    }
    if meta.len() == 0 {
        return Err(StorageError::corrupt("store.redb is 0 bytes"));
    }
    make_builder(options, ConcurrencyMode::SingleWriter, must_verify)
        .open_read_only_with_backend(FileBackend::new(f))
        .map_err(map_db_err)
}

fn is_uninitialized_empty_db(handle: &DbHandle) -> Res<bool> {
    let rx = handle.begin_read()?;
    Ok(rx.open_table(META_SCHEMA).is_err() && rx.list_tables()?.next().is_none())
}

macro_rules! fwd_range {
    ($($name:ident -> $ret:ty),+ $(,)?) => { $(
        fn $name(&self, s: Bound<u64>, e: Bound<u64>) -> Result<$ret, BackendError> { self.inner.$name(s, e) }
    )+ };
}
/// O(1) check whether either `FACT_PURGES` or `FACT_WITHDRAWALS` holds at least one entry.
pub fn has_any_fact_tombstones(rx: &ReadTransaction) -> Res<bool> {
    for table_def in [FACT_PURGES, FACT_WITHDRAWALS] {
        match rx.open_table(table_def) {
            Ok(tbl) => {
                if !tbl.is_empty()? {
                    return Ok(true);
                }
            }
            Err(redb::TableError::TableDoesNotExist(_)) => {}
            Err(e) => return Err(e.into()),
        }
    }
    Ok(false)
}

/// Checks persistent `FACT_PURGES` then `FACT_WITHDRAWALS` within an active `ReadTransaction`
/// (visibility-free, `GST-2346` member isolation).
pub fn check_fact_blocked_tx(
    rx: &ReadTransaction,
    source_id: &SourceNamespace,
    page_slug: &PageSlug,
    claim: &str,
) -> Res<Option<FactBlockMatch>> {
    let v2 = fact_fingerprint_v2_hex(claim);
    let v1 = fact_fingerprint_v1_hex(claim);
    let l16_v0 = legacy_withdrawn_prefix_16(claim);
    let v2_prefix = v2[..16].to_owned();
    let mut keys = Vec::with_capacity(4);
    keys.push(format!("v2:{v2}"));
    keys.push(format!("v1:{v1}"));
    keys.push(format!("l16:{l16_v0}"));
    if v2_prefix != l16_v0 {
        keys.push(format!("l16:{v2_prefix}"));
    }
    let is_member_page = page_slug.as_str().starts_with(MEMBER_PAGE_PREFIX);
    let subjects: &[Option<&str>] = if is_member_page {
        &[Some(page_slug.as_str())]
    } else {
        &[Some(page_slug.as_str()), None]
    };
    let probe =
        |table_def: redb::TableDefinition<'static, &'static [u8], &'static [u8]>| -> Res<bool> {
            let tbl = match rx.open_table(table_def) {
                Ok(t) => t,
                Err(redb::TableError::TableDoesNotExist(_)) => return Ok(false),
                Err(e) => return Err(e.into()),
            };
            for &subj in subjects {
                for hk in &keys {
                    let k = make_fact_ledger_key(source_id.as_str(), subj, hk);
                    if tbl.get(k.as_slice())?.is_some() {
                        return Ok(true);
                    }
                }
            }
            Ok(false)
        };
    if probe(FACT_PURGES)? {
        return Ok(Some(FactBlockMatch {
            kind: FactBlockKind::Purged,
            fingerprint_prefix: v2_prefix,
        }));
    }
    if probe(FACT_WITHDRAWALS)? {
        return Ok(Some(FactBlockMatch {
            kind: FactBlockKind::Withdrawn,
            fingerprint_prefix: v2_prefix,
        }));
    }
    Ok(None)
}

fn is_backend_durability_unsupported(err: &BackendError) -> bool {
    matches!(err, BackendError::Unsupported)
        || matches!(err, BackendError::Io(e) if is_durability_unsupported(e))
}

#[derive(Debug)]
struct FullSyncBackend {
    inner: FileBackend,
    sync_fd: fs::File,
}

#[derive(Debug)]
struct BarrierBackend<B: StorageBackend> {
    inner: B,
}
macro_rules! fwd_op {
    ($($name:ident($($a:ident: $t:ty),*) -> $ret:ty),+ $(,)?) => { $(
        fn $name(&self, $($a: $t),*) -> Result<$ret, BackendError> { self.inner.$name($($a),*) }
    )+ };
}
impl StorageBackend for FullSyncBackend {
    fwd_op!(len() -> u64, read(o: u64, out: &mut [u8]) -> (), set_len(l: u64) -> (), write(o: u64, d: &[u8]) -> (), close() -> ());
    fn sync_data(&self) -> Result<(), BackendError> {
        crate::durability::full_sync_file(&self.sync_fd).map_err(BackendError::Io)
    }
    fwd_range!(try_lock_range -> bool, try_lock_shared_range -> bool, lock_range -> (), lock_shared_range -> (), unlock_range -> (), query_lock_range -> bool);
}

impl<B: StorageBackend> StorageBackend for BarrierBackend<B> {
    fwd_op!(len() -> u64, read(o: u64, out: &mut [u8]) -> (), set_len(l: u64) -> (), write(o: u64, d: &[u8]) -> (), close() -> ());
    fn sync_data(&self) -> Result<(), BackendError> {
        match self.inner.sync_data() {
            Ok(()) => Ok(()),
            Err(ref e) if is_backend_durability_unsupported(e) => Ok(()),
            Err(e) => Err(e),
        }
    }
    fwd_range!(try_lock_range -> bool, try_lock_shared_range -> bool, lock_range -> (), lock_shared_range -> (), unlock_range -> (), query_lock_range -> bool);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    #[derive(Debug)]
    struct FailPoisonWrap {
        inner: OsStorageHooks,
        evicts: Arc<AtomicUsize>,
    }

    impl StorageHooks for FailPoisonWrap {
        fn probe_full_sync(&self) -> std::io::Result<()> {
            self.inner.probe_full_sync()
        }
        fn evict_page_cache(&self) -> std::io::Result<()> {
            self.evicts.fetch_add(1, Ordering::SeqCst);
            self.inner.evict_page_cache()
        }
        fn has_poison_marker(&self) -> std::io::Result<bool> {
            self.inner.has_poison_marker()
        }
        fn write_poison_artifacts(
            &self,
            _record: &PoisonRecord,
        ) -> std::io::Result<Option<PathBuf>> {
            Err(std::io::Error::other("simulated poison persist EIO"))
        }
        fn clear_poison_marker(&self) -> std::io::Result<()> {
            self.inner.clear_poison_marker()
        }
        fn has_dirty_marker(&self) -> std::io::Result<bool> {
            self.inner.has_dirty_marker()
        }
        fn set_dirty_marker(&self) -> std::io::Result<()> {
            self.inner.set_dirty_marker()
        }
        fn clear_dirty_marker(&self) -> std::io::Result<()> {
            self.inner.clear_dirty_marker()
        }
        fn is_writer_lock_held(&self) -> bool {
            self.inner.is_writer_lock_held()
        }
        fn poison_marker_fingerprint(&self) -> std::io::Result<Option<String>> {
            self.inner.poison_marker_fingerprint()
        }
        fn dirty_marker_fingerprint(&self) -> std::io::Result<Option<String>> {
            self.inner.dirty_marker_fingerprint()
        }
        fn recovery_generation(&self) -> std::io::Result<u64> {
            self.inner.recovery_generation()
        }
        fn bump_recovery_generation(&self) -> std::io::Result<u64> {
            self.inner.bump_recovery_generation()
        }
    }

    #[test]
    fn poison_persist_fail_releases_owner_lock_before_waiting_for_readers() {
        let dir = std::env::temp_dir().join(format!(
            "gbrain-p2-poison-lock-{}-{}",
            std::process::id(),
            now_utc_us()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let os_hooks = OsStorageHooks::new(dir.clone());
        let writer_evicts = Arc::new(AtomicUsize::new(0));
        let st = Arc::new(
            Storage::open_fs_with_hooks(
                &dir,
                OpenOptions::default(),
                Arc::new(FailPoisonWrap {
                    inner: os_hooks.clone(),
                    evicts: Arc::clone(&writer_evicts),
                }),
            )
            .unwrap(),
        );
        assert!(
            os_hooks.is_writer_lock_held(),
            "positive control: real flock must be held by open ReadWrite Storage"
        );

        let (read_locked_tx, read_locked_rx) = mpsc::channel();
        let (release_read_tx, release_read_rx) = mpsc::channel();
        let st_reader = Arc::clone(&st);
        let reader_thread = std::thread::spawn(move || {
            let _guard = lock_r(&st_reader.db);
            read_locked_tx.send(()).unwrap();
            release_read_rx.recv().unwrap();
        });
        read_locked_rx.recv().unwrap();

        let st_poison = Arc::clone(&st);
        let poison_thread = std::thread::spawn(move || {
            st_poison.poison_handle("commit_error", "simulated commit eio")
        });

        let deadline = Instant::now() + Duration::from_secs(2);
        let mut released_while_reading = false;
        while Instant::now() < deadline {
            if !os_hooks.is_writer_lock_held() {
                released_while_reading = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }

        let reader_evicts = Arc::new(AtomicUsize::new(0));
        if released_while_reading {
            let ro = Storage::open_fs_with_hooks(
                &dir,
                OpenOptions {
                    mode: OpenMode::ReadOnly,
                    ..OpenOptions::default()
                },
                Arc::new(FailPoisonWrap {
                    inner: os_hooks.clone(),
                    evicts: Arc::clone(&reader_evicts),
                }),
            )
            .unwrap();
            ro.close().unwrap();
        }

        // p7/red-team#3: while reader_thread STILL holds lock_r(&st.db), .gbrain-writer-live.lock
        // is already released (so ReadOnly evicts), but .gbrain-owner.lock MUST stay held until
        // self.db is closed so another ReadWrite opener fails fast with StoreLocked (never DatabaseAlreadyOpen).
        assert!(
            matches!(
                Storage::open(&dir, OpenOptions::default()),
                Err(StorageError::StoreLocked { .. })
            ),
            "competing ReadWrite open MUST see StoreLocked while poisoned handle still closes db"
        );

        // While reader_thread STILL holds lock_r(&st.db), ensure_not_poisoned() MUST fail fast
        // without blocking on poison_detail!
        let st_probe = Arc::clone(&st);
        let (probe_tx, probe_rx) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = probe_tx.send(st_probe.ensure_not_poisoned());
        });
        let probe_res = probe_rx
            .recv_timeout(Duration::from_millis(500))
            .expect("ensure_not_poisoned must not stall on poison_detail while readers drain");
        assert!(matches!(
            probe_res,
            Err(StorageError::KernelPoisoned { .. })
        ));

        release_read_tx.send(()).unwrap();
        reader_thread.join().unwrap();
        let err = poison_thread.join().unwrap();
        assert!(
            released_while_reading,
            "owner_lock MUST drop BEFORE blocking on lock_w(&self.db) on persist_failed"
        );
        assert!(
            reader_evicts.load(Ordering::SeqCst) >= 1,
            "concurrent ReadOnly open during persist_failed must evict page cache"
        );
        assert!(matches!(
            err,
            StorageError::KernelPoisoned { ref message, .. }
                if message.contains("poison_marker_persist_failed")
        ));
        assert!(lock_m(&st.owner_lock).is_none());
        assert!(lock_w(&st.db).is_none());

        drop(st);
        let _ = fs::remove_dir_all(&dir);
    }

    #[derive(Debug)]
    struct FailCloseBackend {
        inner: redb::backends::InMemoryBackend,
        fail_close: Arc<AtomicBool>,
    }
    impl StorageBackend for FailCloseBackend {
        fn len(&self) -> Result<u64, BackendError> {
            self.inner.len()
        }
        fn read(&self, offset: u64, out: &mut [u8]) -> Result<(), BackendError> {
            self.inner.read(offset, out)
        }
        fn set_len(&self, len: u64) -> Result<(), BackendError> {
            self.inner.set_len(len)
        }
        fn sync_data(&self) -> Result<(), BackendError> {
            if self.fail_close.load(Ordering::SeqCst) {
                return Err(BackendError::Io(std::io::Error::other(
                    "simulated close EIO",
                )));
            }
            self.inner.sync_data()
        }
        fn write(&self, offset: u64, data: &[u8]) -> Result<(), BackendError> {
            self.inner.write(offset, data)
        }
        fn close(&self) -> Result<(), BackendError> {
            if self.fail_close.load(Ordering::SeqCst) {
                return Err(BackendError::Io(std::io::Error::other(
                    "simulated close EIO",
                )));
            }
            self.inner.close()
        }
        fwd_range!(try_lock_range -> bool, try_lock_shared_range -> bool, lock_range -> (), lock_shared_range -> (), unlock_range -> (), query_lock_range -> bool);
    }

    #[derive(Debug)]
    struct FailDirtyHooks {
        cleared_poison: Arc<AtomicBool>,
    }
    impl StorageHooks for FailDirtyHooks {
        fn probe_full_sync(&self) -> std::io::Result<()> {
            Ok(())
        }
        fn evict_page_cache(&self) -> std::io::Result<()> {
            Ok(())
        }
        fn has_poison_marker(&self) -> std::io::Result<bool> {
            Ok(true)
        }
        fn write_poison_artifacts(
            &self,
            _record: &PoisonRecord,
        ) -> std::io::Result<Option<PathBuf>> {
            Err(std::io::Error::other("poison persist EIO"))
        }
        fn clear_poison_marker(&self) -> std::io::Result<()> {
            self.cleared_poison.store(true, Ordering::SeqCst);
            Ok(())
        }
        fn has_dirty_marker(&self) -> std::io::Result<bool> {
            Ok(false)
        }
        fn set_dirty_marker(&self) -> std::io::Result<()> {
            Err(std::io::Error::other("set_dirty_marker EEXIST"))
        }
        fn clear_dirty_marker(&self) -> std::io::Result<()> {
            Ok(())
        }
        fn is_writer_lock_held(&self) -> bool {
            false
        }
        fn poison_marker_fingerprint(&self) -> std::io::Result<Option<String>> {
            Ok(Some("fail-dirty-poison".into()))
        }
        fn dirty_marker_fingerprint(&self) -> std::io::Result<Option<String>> {
            Ok(None)
        }
        fn recovery_generation(&self) -> std::io::Result<u64> {
            Ok(0)
        }
        fn bump_recovery_generation(&self) -> std::io::Result<u64> {
            Ok(1)
        }
    }

    #[test]
    fn close_and_drop_do_not_deadlock_and_dirty_fail_keeps_poison_marker() {
        // 1. p3/red-team#1: correlated close() + poison persist failure must NOT self-deadlock!
        for via_close in [true, false] {
            let dir = std::env::temp_dir().join(format!(
                "gbrain-p3-close-deadlock-{via_close}-{}-{}",
                std::process::id(),
                now_utc_us()
            ));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            let fail_close = Arc::new(AtomicBool::new(false));
            let backend = FailCloseBackend {
                inner: redb::backends::InMemoryBackend::new(),
                fail_close: Arc::clone(&fail_close),
            };
            let hooks = Arc::new(FailPoisonWrap {
                inner: OsStorageHooks::new(dir.clone()),
                evicts: Arc::new(AtomicUsize::new(0)),
            });
            let st = Storage::open_with_backend(backend, hooks, OpenOptions::default()).unwrap();
            fail_close.store(true, Ordering::SeqCst);
            let (done_tx, done_rx) = mpsc::channel();
            std::thread::spawn(move || {
                let res = if via_close {
                    st.close()
                } else {
                    drop(st);
                    Ok(())
                };
                let _ = done_tx.send(res);
            });
            let outcome = done_rx.recv_timeout(Duration::from_secs(2)).expect(
                "close()/Drop must NOT self-deadlock on correlated close + poison persist failure",
            );
            if via_close {
                assert!(matches!(outcome, Err(StorageError::KernelPoisoned { .. })));
            }
            let _ = fs::remove_dir_all(&dir);
        }

        // 2. p3/red-team#2: finish_open must NOT clear poison.marker when set_dirty_marker fails!
        let dir_fd = std::env::temp_dir().join(format!(
            "gbrain-p3-dirty-poison-{}-{}",
            std::process::id(),
            now_utc_us()
        ));
        let _ = fs::remove_dir_all(&dir_fd);
        fs::create_dir_all(&dir_fd).unwrap();
        let st_init = Storage::open(&dir_fd, OpenOptions::default()).unwrap();
        st_init.close().unwrap();
        let cleared = Arc::new(AtomicBool::new(false));
        let res = Storage::open_fs_with_hooks(
            &dir_fd,
            OpenOptions::default(),
            Arc::new(FailDirtyHooks {
                cleared_poison: Arc::clone(&cleared),
            }),
        );
        assert!(res.is_err());
        assert!(
            !cleared.load(Ordering::SeqCst),
            "poison.marker must NOT be cleared when set_dirty_marker fails"
        );
        let _ = fs::remove_dir_all(&dir_fd);
    }

    #[test]
    fn with_read_post_lock_poison_returns_kernel_poisoned() {
        use std::sync::{Arc, mpsc};
        use std::time::Duration;

        let dir = std::env::temp_dir().join(format!(
            "gbrain-p5-read-poison-{}-{}",
            std::process::id(),
            now_utc_us()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let st = Arc::new(Storage::open(&dir, OpenOptions::default()).unwrap());

        // Hold write lock on self.db (as compact() does) and park a reader past the pre-lock check.
        let mut db_guard = lock_w(&st.db);
        let st_r = Arc::clone(&st);
        let (entered_tx, entered_rx) = mpsc::channel();
        let (res_tx, res_rx) = mpsc::channel();
        let reader = std::thread::spawn(move || {
            let _ = entered_tx.send(());
            let r = st_r.with_read(|_| Ok(()));
            let _ = res_tx.send(r);
        });
        entered_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        std::thread::sleep(Duration::from_millis(25));

        // Poison in-memory BEFORE releasing db_guard (matching compact()/with_write_tx() fix)
        // and also clear db_guard to verify KernelPoisoned wins over "handle closed".
        let (slot, persist_rec) =
            st.mark_poisoned_in_memory("compact_error", "simulated fsync EIO");
        *db_guard = None;
        drop(db_guard);
        let _ = st.finish_poison_persistence(slot, persist_rec);

        let reader_res = res_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("parked reader must unblock and return KernelPoisoned");
        reader.join().unwrap();
        assert!(
            matches!(reader_res, Err(StorageError::KernelPoisoned { .. })),
            "parked reader must get KernelPoisoned (not Ok or IoFailure(handle closed)), got: {reader_res:?}"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pass6_rw_mid_read_poison_read_io_and_poison_wait_barrier() {
        use std::sync::{Arc, Barrier, mpsc};
        use std::time::Duration;

        #[derive(Debug)]
        struct BarrierPoisonHooks {
            inner: OsStorageHooks,
            in_write: Arc<Barrier>,
            allow_finish: Arc<Barrier>,
        }
        impl StorageHooks for BarrierPoisonHooks {
            fn probe_full_sync(&self) -> std::io::Result<()> {
                self.inner.probe_full_sync()
            }
            fn evict_page_cache(&self) -> std::io::Result<()> {
                self.inner.evict_page_cache()
            }
            fn has_poison_marker(&self) -> std::io::Result<bool> {
                self.inner.has_poison_marker()
            }
            fn write_poison_artifacts(
                &self,
                record: &PoisonRecord,
            ) -> std::io::Result<Option<PathBuf>> {
                self.in_write.wait();
                self.allow_finish.wait();
                self.inner.write_poison_artifacts(record)
            }
            fn clear_poison_marker(&self) -> std::io::Result<()> {
                self.inner.clear_poison_marker()
            }
            fn has_dirty_marker(&self) -> std::io::Result<bool> {
                self.inner.has_dirty_marker()
            }
            fn set_dirty_marker(&self) -> std::io::Result<()> {
                self.inner.set_dirty_marker()
            }
            fn clear_dirty_marker(&self) -> std::io::Result<()> {
                self.inner.clear_dirty_marker()
            }
            fn is_writer_lock_held(&self) -> bool {
                self.inner.is_writer_lock_held()
            }
            fn poison_marker_fingerprint(&self) -> std::io::Result<Option<String>> {
                self.inner.poison_marker_fingerprint()
            }
            fn dirty_marker_fingerprint(&self) -> std::io::Result<Option<String>> {
                self.inner.dirty_marker_fingerprint()
            }
            fn recovery_generation(&self) -> std::io::Result<u64> {
                self.inner.recovery_generation()
            }
            fn bump_recovery_generation(&self) -> std::io::Result<u64> {
                self.inner.bump_recovery_generation()
            }
        }

        // 1. p6/specialist-batched#3: mid-read poisoning on ReadWrite fails closed even on Ok(()) or Err(NotFound)!
        let dir = std::env::temp_dir().join(format!(
            "gbrain-p6-mid-read-{}-{}",
            std::process::id(),
            now_utc_us()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        for return_not_found in [false, true] {
            let sub = dir.join(format!("case-{return_not_found}"));
            fs::create_dir_all(&sub).unwrap();
            let st = Arc::new(Storage::open(&sub, OpenOptions::default()).unwrap());
            let entered = Arc::new(Barrier::new(2));
            let poisoned_bar = Arc::new(Barrier::new(2));
            let st_r = Arc::clone(&st);
            let e_r = Arc::clone(&entered);
            let p_r = Arc::clone(&poisoned_bar);
            let t = std::thread::spawn(move || {
                st_r.with_read(|_| {
                    e_r.wait();
                    p_r.wait();
                    if return_not_found {
                        Err(StorageError::NotFound)
                    } else {
                        Ok(())
                    }
                })
            });
            entered.wait();
            let _ = st.poison_handle("commit_error", "mid-read fsync EIO");
            poisoned_bar.wait();
            let res = t.join().unwrap();
            assert!(
                matches!(res, Err(StorageError::KernelPoisoned { .. })),
                "ReadWrite mid-read poison (not_found={return_not_found}) must fail closed, got: {res:?}"
            );
        }

        // 2. p6/red-team#4: ReadWrite read-path IoFailure poisons Storage + writes poison.marker!
        let dir_rio = dir.join("read-io");
        fs::create_dir_all(&dir_rio).unwrap();
        let st_rio = Storage::open(&dir_rio, OpenOptions::default()).unwrap();
        let err = st_rio
            .with_read(|_| Err::<(), _>(StorageError::io("simulated pread EIO")))
            .unwrap_err();
        assert!(matches!(err, StorageError::KernelPoisoned { .. }));
        assert!(st_rio.is_poisoned());
        assert!(
            dir_rio
                .join(crate::durability::POISON_MARKER_FILE_NAME)
                .exists()
        );
        assert!(matches!(
            st_rio.health(),
            Err(StorageError::KernelPoisoned { .. })
        ));
        st_rio.close().unwrap();

        // 3. p6/specialist-batched#1: ensure_not_poisoned waits until write_poison_artifacts finishes!
        let dir_bar = dir.join("poison-wait");
        fs::create_dir_all(&dir_bar).unwrap();
        let in_write = Arc::new(Barrier::new(2));
        let allow_finish = Arc::new(Barrier::new(2));
        let st_bar = Arc::new(
            Storage::open_fs_with_hooks(
                &dir_bar,
                OpenOptions::default(),
                Arc::new(BarrierPoisonHooks {
                    inner: OsStorageHooks::new(dir_bar.clone()),
                    in_write: Arc::clone(&in_write),
                    allow_finish: Arc::clone(&allow_finish),
                }),
            )
            .unwrap(),
        );
        let st_p = Arc::clone(&st_bar);
        let t_p = std::thread::spawn(move || st_p.poison_handle("commit_error", "eio"));
        in_write.wait();
        let st_c = Arc::clone(&st_bar);
        let (tx, rx) = mpsc::channel();
        let t_c = std::thread::spawn(move || {
            let _ = tx.send(st_c.ensure_not_poisoned());
        });
        assert!(
            rx.recv_timeout(Duration::from_millis(80)).is_err(),
            "ensure_not_poisoned must wait until poison.marker is persisted"
        );
        allow_finish.wait();
        let caller_err = rx
            .recv_timeout(Duration::from_secs(2))
            .unwrap()
            .unwrap_err();
        let _ = t_p.join().unwrap();
        t_c.join().unwrap();
        assert!(
            dir_bar
                .join(crate::durability::POISON_MARKER_FILE_NAME)
                .exists()
        );
        assert!(matches!(
            caller_err,
            StorageError::KernelPoisoned {
                trace_path: Some(_),
                ..
            }
        ));

        // 4. p6/specialist-batched#10: closing an actually-poisoned writer (which keeps .dirty.marker on disk)
        //    must NOT invalidate a ReadOnly handle opened post-poison while the writer still held its lock!
        let dir_pp = dir.join("post-poison-close");
        fs::create_dir_all(&dir_pp).unwrap();
        let writer_pp = Storage::open(&dir_pp, OpenOptions::default()).unwrap();
        let _ = writer_pp.poison_handle("commit_error", "simulated fsync EIO");
        let reader_pp = Storage::open(
            &dir_pp,
            OpenOptions {
                mode: OpenMode::ReadOnly,
                ..OpenOptions::default()
            },
        )
        .unwrap();
        writer_pp.close().unwrap();
        assert!(
            dir_pp
                .join(crate::durability::DIRTY_MARKER_FILE_NAME)
                .exists(),
            "poisoned writer close must keep .dirty.marker on disk"
        );
        assert!(
            reader_pp.health().is_ok(),
            "post-poison ReadOnly handle must remain usable after poisoned writer closes"
        );
        let ro_io_err = reader_pp
            .with_read(|_| Err::<(), _>(StorageError::io("simulated ro pread EIO")))
            .unwrap_err();
        assert!(matches!(ro_io_err, StorageError::KernelPoisoned { .. }));
        assert!(reader_pp.is_poisoned());
        reader_pp.close().unwrap();

        let _ = fs::remove_dir_all(&dir);
    }

    #[derive(Debug)]
    struct PauseOnEvictHooks {
        inner: OsStorageHooks,
        evicts: Arc<AtomicUsize>,
        pause: Option<(Arc<std::sync::Barrier>, Arc<std::sync::Barrier>)>,
    }
    impl StorageHooks for PauseOnEvictHooks {
        fn probe_full_sync(&self) -> std::io::Result<()> {
            self.inner.probe_full_sync()
        }
        fn evict_page_cache(&self) -> std::io::Result<()> {
            self.evicts.fetch_add(1, Ordering::SeqCst);
            if let Some((ref entered, ref release)) = self.pause {
                entered.wait();
                release.wait();
            }
            self.inner.evict_page_cache()
        }
        fn has_poison_marker(&self) -> std::io::Result<bool> {
            self.inner.has_poison_marker()
        }
        fn write_poison_artifacts(
            &self,
            record: &PoisonRecord,
        ) -> std::io::Result<Option<PathBuf>> {
            self.inner.write_poison_artifacts(record)
        }
        fn clear_poison_marker(&self) -> std::io::Result<()> {
            self.inner.clear_poison_marker()
        }
        fn has_dirty_marker(&self) -> std::io::Result<bool> {
            self.inner.has_dirty_marker()
        }
        fn set_dirty_marker(&self) -> std::io::Result<()> {
            self.inner.set_dirty_marker()
        }
        fn clear_dirty_marker(&self) -> std::io::Result<()> {
            self.inner.clear_dirty_marker()
        }
        fn is_writer_lock_held(&self) -> bool {
            self.inner.is_writer_lock_held()
        }
        fn poison_marker_fingerprint(&self) -> std::io::Result<Option<String>> {
            self.inner.poison_marker_fingerprint()
        }
        fn dirty_marker_fingerprint(&self) -> std::io::Result<Option<String>> {
            self.inner.dirty_marker_fingerprint()
        }
        fn recovery_generation(&self) -> std::io::Result<u64> {
            self.inner.recovery_generation()
        }
        fn bump_recovery_generation(&self) -> std::io::Result<u64> {
            self.inner.bump_recovery_generation()
        }
    }

    #[derive(Debug)]
    struct PauseOnNthPoisonFpHooks {
        inner: OsStorageHooks,
        calls: Arc<AtomicUsize>,
        target_call: usize,
        entered: Arc<std::sync::Barrier>,
        release: Arc<std::sync::Barrier>,
    }
    impl StorageHooks for PauseOnNthPoisonFpHooks {
        fn probe_full_sync(&self) -> std::io::Result<()> {
            self.inner.probe_full_sync()
        }
        fn evict_page_cache(&self) -> std::io::Result<()> {
            self.inner.evict_page_cache()
        }
        fn has_poison_marker(&self) -> std::io::Result<bool> {
            self.inner.has_poison_marker()
        }
        fn write_poison_artifacts(
            &self,
            record: &PoisonRecord,
        ) -> std::io::Result<Option<PathBuf>> {
            self.inner.write_poison_artifacts(record)
        }
        fn clear_poison_marker(&self) -> std::io::Result<()> {
            self.inner.clear_poison_marker()
        }
        fn has_dirty_marker(&self) -> std::io::Result<bool> {
            self.inner.has_dirty_marker()
        }
        fn set_dirty_marker(&self) -> std::io::Result<()> {
            self.inner.set_dirty_marker()
        }
        fn clear_dirty_marker(&self) -> std::io::Result<()> {
            self.inner.clear_dirty_marker()
        }
        fn is_writer_lock_held(&self) -> bool {
            self.inner.is_writer_lock_held()
        }
        fn poison_marker_fingerprint(&self) -> std::io::Result<Option<String>> {
            let n = self.calls.fetch_add(1, Ordering::SeqCst) + 1;
            if n == self.target_call {
                self.entered.wait();
                self.release.wait();
            }
            self.inner.poison_marker_fingerprint()
        }
        fn dirty_marker_fingerprint(&self) -> std::io::Result<Option<String>> {
            self.inner.dirty_marker_fingerprint()
        }
        fn recovery_generation(&self) -> std::io::Result<u64> {
            self.inner.recovery_generation()
        }
        fn bump_recovery_generation(&self) -> std::io::Result<u64> {
            self.inner.bump_recovery_generation()
        }
    }

    #[derive(Debug)]
    struct FailOnReadBackend {
        inner: redb::backends::InMemoryBackend,
        fail_reads: Arc<AtomicBool>,
    }
    impl StorageBackend for FailOnReadBackend {
        fn len(&self) -> Result<u64, BackendError> {
            self.inner.len()
        }
        fn read(&self, offset: u64, out: &mut [u8]) -> Result<(), BackendError> {
            if self.fail_reads.load(Ordering::SeqCst) {
                return Err(BackendError::Io(std::io::Error::other(
                    "simulated pread EIO",
                )));
            }
            self.inner.read(offset, out)
        }
        fn set_len(&self, len: u64) -> Result<(), BackendError> {
            self.inner.set_len(len)
        }
        fn sync_data(&self) -> Result<(), BackendError> {
            self.inner.sync_data()
        }
        fn write(&self, offset: u64, data: &[u8]) -> Result<(), BackendError> {
            self.inner.write(offset, data)
        }
        fn close(&self) -> Result<(), BackendError> {
            self.inner.close()
        }
        fwd_range!(try_lock_range -> bool, try_lock_shared_range -> bool, lock_range -> (), lock_shared_range -> (), unlock_range -> (), query_lock_range -> bool);
    }

    #[test]
    fn p7_crit1_ro_evicts_and_precrash_ro_poisons_during_rw_recovery() {
        let dir = std::env::temp_dir().join(format!(
            "gbrain-p7-crit1-{}-{}",
            std::process::id(),
            now_utc_us()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let os_hooks = OsStorageHooks::new(dir.clone());

        let rw1 = Storage::open(&dir, OpenOptions::default()).unwrap();
        let ro_pre = Storage::open(
            &dir,
            OpenOptions {
                mode: OpenMode::ReadOnly,
                ..OpenOptions::default()
            },
        )
        .unwrap();
        rw1.close().unwrap();
        // Simulate unclean writer crash: .dirty.marker remains, no live writer lock.
        os_hooks.set_dirty_marker().unwrap();

        let entered = Arc::new(std::sync::Barrier::new(2));
        let release = Arc::new(std::sync::Barrier::new(2));
        let rw_evicts = Arc::new(AtomicUsize::new(0));
        let dir_rw = dir.clone();
        let hooks_rw = Arc::new(PauseOnEvictHooks {
            inner: os_hooks.clone(),
            evicts: Arc::clone(&rw_evicts),
            pause: Some((Arc::clone(&entered), Arc::clone(&release))),
        });
        let rw_thread = std::thread::spawn(move || {
            Storage::open_fs_with_hooks(&dir_rw, OpenOptions::default(), hooks_rw)
        });

        entered.wait();
        let live_during_recovery = os_hooks.is_writer_lock_held();
        let reader_evict_count = Arc::new(AtomicUsize::new(0));
        let ro_new = Storage::open_fs_with_hooks(
            &dir,
            OpenOptions {
                mode: OpenMode::ReadOnly,
                ..OpenOptions::default()
            },
            Arc::new(PauseOnEvictHooks {
                inner: os_hooks.clone(),
                evicts: Arc::clone(&reader_evict_count),
                pause: None,
            }),
        )
        .unwrap();
        let ro_new_barrier = ro_new.recovery_barrier_ran;
        let ro_pre_res = ro_pre.health();
        ro_new.close().unwrap();

        release.wait();
        let rw2 = rw_thread.join().unwrap().unwrap();
        assert!(
            !live_during_recovery,
            "writer live lock MUST NOT be held before recovery + integrity verification complete"
        );
        assert!(
            reader_evict_count.load(Ordering::SeqCst) >= 1 && ro_new_barrier,
            "ReadOnly opened during unclean RW recovery MUST still run d33 eviction & integrity verify"
        );
        assert!(
            matches!(ro_pre_res, Err(StorageError::KernelPoisoned { .. })),
            "pre-crash ReadOnly MUST latch KernelPoisoned during unclean RW recovery, got: {ro_pre_res:?}"
        );
        assert!(os_hooks.is_writer_lock_held());
        assert_eq!(os_hooks.recovery_generation().unwrap(), 1);
        ro_pre.close().unwrap();
        rw2.close().unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn p7_crit2_ro_post_read_latches_poison_when_rw_recovers_between_gen_and_markers() {
        let dir = std::env::temp_dir().join(format!(
            "gbrain-p7-crit2-{}-{}",
            std::process::id(),
            now_utc_us()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let os_hooks = OsStorageHooks::new(dir.clone());

        let rw1 = Storage::open(&dir, OpenOptions::default()).unwrap();
        let entered = Arc::new(std::sync::Barrier::new(2));
        let release = Arc::new(std::sync::Barrier::new(2));
        let calls = Arc::new(AtomicUsize::new(0));
        // Call 1 = prepare_open, Call 2 = finish_open, Call 3 = with_read pre-check, Call 4 = with_read post-check.
        let ro_pre = Arc::new(
            Storage::open_fs_with_hooks(
                &dir,
                OpenOptions {
                    mode: OpenMode::ReadOnly,
                    ..OpenOptions::default()
                },
                Arc::new(PauseOnNthPoisonFpHooks {
                    inner: os_hooks.clone(),
                    calls: Arc::clone(&calls),
                    target_call: 4,
                    entered: Arc::clone(&entered),
                    release: Arc::clone(&release),
                }),
            )
            .unwrap(),
        );

        let ro_bg = Arc::clone(&ro_pre);
        let ro_thread = std::thread::spawn(move || ro_bg.health());
        entered.wait();

        // While pre-poison RO is paused right at poison_marker_fingerprint() in post-read check,
        // RW1 crashes poisoned and RW2 recovers (bumping .recovery.gen and clearing poison.marker).
        let _ = rw1.poison_handle("commit_error", "simulated fsync EIO");
        rw1.close().unwrap();
        let rw2 = Storage::open(&dir, OpenOptions::default()).unwrap();
        assert_eq!(os_hooks.recovery_generation().unwrap(), 1);

        release.wait();
        let ro_res = ro_thread.join().unwrap();
        assert!(
            matches!(ro_res, Err(StorageError::KernelPoisoned { .. })),
            "pre-poison ReadOnly MUST latch KernelPoisoned when RW recovers mid-seqlock, got: {ro_res:?}"
        );
        rw2.close().unwrap();
        drop(ro_pre);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn p7_crit3_rw_commit_aborts_when_concurrent_read_io_poisons_handle() {
        let dir = std::env::temp_dir().join(format!(
            "gbrain-p7-crit3-{}-{}",
            std::process::id(),
            now_utc_us()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let os_hooks = Arc::new(OsStorageHooks::new(dir.clone()));
        let fail_reads = Arc::new(AtomicBool::new(false));
        let backend = FailOnReadBackend {
            inner: redb::backends::InMemoryBackend::new(),
            fail_reads: Arc::clone(&fail_reads),
        };
        let st = Arc::new(
            Storage::open_with_backend(backend, os_hooks, OpenOptions::default()).unwrap(),
        );

        // 1. Pre-commit abort when concurrent with_read() triggers IoFailure -> poison.
        let in_tx = Arc::new(std::sync::Barrier::new(2));
        let poison_done = Arc::new(std::sync::Barrier::new(2));
        let st_w = Arc::clone(&st);
        let in_tx_w = Arc::clone(&in_tx);
        let poison_done_w = Arc::clone(&poison_done);
        let write_thread = std::thread::spawn(move || {
            st_w.with_write_tx(|tx| {
                let mut meta = tx.open_table(META_SCHEMA)?;
                meta.insert("p7_mutated", b"should_not_commit".as_slice())?;
                in_tx_w.wait();
                poison_done_w.wait();
                Ok((false, ()))
            })
        });

        in_tx.wait();
        fail_reads.store(true, Ordering::SeqCst);
        let read_err = st.with_read(|_| Err::<(), _>(StorageError::io("concurrent read EIO")));
        assert!(matches!(read_err, Err(StorageError::KernelPoisoned { .. })));
        fail_reads.store(false, Ordering::SeqCst);
        poison_done.wait();

        let write_res = write_thread.join().unwrap();
        assert!(
            matches!(write_res, Err(StorageError::KernelPoisoned { .. })),
            "in-flight write_tx MUST abort and return KernelPoisoned when concurrent read poisons handle, got: {write_res:?}"
        );
        // Verify mutation did NOT commit to redb.
        {
            let guard = lock_r(&st.db);
            let rx = guard.as_ref().unwrap().begin_read().unwrap();
            let meta = rx.open_table(META_SCHEMA).unwrap();
            assert!(
                meta.get("p7_mutated").unwrap().is_none(),
                "aborted write_tx MUST NOT have committed p7_mutated after poison"
            );
        }
        drop(st);

        // 2. Abort / idempotent-replay path must ALSO return KernelPoisoned when poisoned mid-tx.
        let dir2 = dir.join("abort-path");
        fs::create_dir_all(&dir2).unwrap();
        let os_hooks2 = Arc::new(OsStorageHooks::new(dir2.clone()));
        let st2 = Arc::new(
            Storage::open_with_backend(
                redb::backends::InMemoryBackend::new(),
                os_hooks2,
                OpenOptions::default(),
            )
            .unwrap(),
        );
        let abort_enter = Arc::new(std::sync::Barrier::new(2));
        let abort_release = Arc::new(std::sync::Barrier::new(2));
        let abort_handle = Arc::clone(&st2);
        let abort_enter_bg = Arc::clone(&abort_enter);
        let abort_release_bg = Arc::clone(&abort_release);
        let abort_thread = std::thread::spawn(move || {
            abort_handle.with_write_tx(|_tx| {
                abort_enter_bg.wait();
                abort_release_bg.wait();
                Ok((true, 42_u64))
            })
        });
        abort_enter.wait();
        let _ = st2.with_read(|_| Err::<(), _>(StorageError::io("concurrent read EIO 2")));
        abort_release.wait();
        let abort_res = abort_thread.join().unwrap();
        assert!(
            matches!(abort_res, Err(StorageError::KernelPoisoned { .. })),
            "abort/replay path in with_write_tx MUST return KernelPoisoned when poisoned mid-tx, got: {abort_res:?}"
        );
        drop(st2);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn p7_info4_verify_format_fence_preserves_io_error() {
        let dir = std::env::temp_dir().join(format!(
            "gbrain-p7-info4-{}-{}",
            std::process::id(),
            now_utc_us()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let os_hooks = Arc::new(OsStorageHooks::new(dir.clone()));
        let fail_reads = Arc::new(AtomicBool::new(false));
        let backend = FailOnReadBackend {
            inner: redb::backends::InMemoryBackend::new(),
            fail_reads: Arc::clone(&fail_reads),
        };
        let st = Storage::open_with_backend(
            backend,
            os_hooks,
            OpenOptions {
                cache_size_bytes: 0,
                ..OpenOptions::default()
            },
        )
        .unwrap();
        // Exercise verify_format_fence(&rx) directly with backend read EIO: MUST return IoFailure,
        // NOT StoreUnreadable(MissingFormatMeta).
        {
            let guard = lock_r(&st.db);
            let rx = guard.as_ref().unwrap().begin_read().unwrap();
            fail_reads.store(true, Ordering::SeqCst);
            let direct_err = verify_format_fence(&rx).unwrap_err();
            fail_reads.store(false, Ordering::SeqCst);
            assert!(
                matches!(direct_err, StorageError::IoFailure { .. }),
                "verify_format_fence MUST preserve TableError::Storage(Io) as IoFailure, got: {direct_err:?}"
            );
        }
        // And through verify_integrity(), read EIO poisons the handle cleanly.
        fail_reads.store(true, Ordering::SeqCst);
        let err = st.verify_integrity().unwrap_err();
        fail_reads.store(false, Ordering::SeqCst);
        assert!(
            matches!(err, StorageError::KernelPoisoned { .. }),
            "verify_integrity read EIO MUST poison handle instead of MissingFormatMeta, got: {err:?}"
        );
        assert!(st.is_poisoned());
        let _ = st.close();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn poison_external_rw_marks_poisoned_and_releases_live_lock_on_persist_fail() {
        use crate::{DIRTY_MARKER_FILE_NAME, POISON_MARKER_FILE_NAME};
        let dir = std::env::temp_dir().join(format!(
            "gbrain-storage-poison-ext-{}-{}",
            std::process::id(),
            now_utc_us()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let rw = Arc::new(Storage::open(&dir, OpenOptions::default()).unwrap());
        let extra_clone = Arc::clone(&rw);
        let ro = Storage::open(
            &dir,
            OpenOptions {
                mode: OpenMode::ReadOnly,
                ..OpenOptions::default()
            },
        )
        .unwrap();
        assert!(ro.health().is_ok());

        // Force write_poison_artifacts to fail with EISDIR on every OS/UID (modeling ENOSPC/0500).
        fs::create_dir_all(dir.join(POISON_MARKER_FILE_NAME).join("block")).unwrap();
        let err = rw.poison_external("ro_read_io", "simulated sibling ro EIO");
        assert!(matches!(err, StorageError::KernelPoisoned { .. }));
        assert!(rw.is_poisoned());

        // Remove the EISDIR blocker so poison.marker is absent (modeling ENOSPC where no marker was written).
        fs::remove_dir_all(dir.join(POISON_MARKER_FILE_NAME)).unwrap();
        let hooks = OsStorageHooks::new(dir.clone());
        assert!(
            !hooks.is_writer_lock_held(),
            "poison_external must release .gbrain-writer-live.lock on persist failure even while extra Arc<Storage> clones exist"
        );
        assert!(dir.join(DIRTY_MARKER_FILE_NAME).exists());
        assert!(
            matches!(ro.health(), Err(StorageError::KernelPoisoned { .. })),
            "concurrent ReadOnly handle must fail closed with KernelPoisoned"
        );
        drop(ro);
        drop(extra_clone);
        drop(rw);
        assert!(
            dir.join(DIRTY_MARKER_FILE_NAME).exists(),
            ".dirty.marker must remain intact after drop"
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
