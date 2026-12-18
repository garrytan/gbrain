//! Unified epoch `SnapshotBundle`, bounded 3-retry seqlock + `RwLock` fallback (zero 64W livelock),
//! watermarked compaction with automatic 25,000-chunk / 64 MiB triggers (`a11 F4`, `a12 F2`),
//! and deterministic corrupt `bm25.seg` recovery (`a9 F6`).

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, RwLock, RwLockReadGuard, RwLockWriteGuard};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use gbrain_next_domain::{AccessScope, AclRef, PageId, SourceNamespace, TimestampUs};
use gbrain_next_storage::{
    BATCH_RECEIPTS, BatchReceipt, BatchReceiptStatus, CHUNKS, ChunkRow, CommitReceipt,
    IDEMPOTENCY_KEYS, INDEX_LOG, IndexLogEntry, IndexLogOpKind, META_SCHEMA, OpenMode, PAGE_BODIES,
    PAGE_META, POLICY_SETS, PageMetaRow, PolicyKey, STORE_FILE_NAME, Storage, StorageError,
    StoreUnreadableReason, WriteBatch, atomic_write_0600, hydrate_body_range, make_slug_key,
    now_utc_us, prefix_upper_bound,
};
use redb::{
    Builder, ConcurrencyMode, ReadOnlyDatabase, ReadTransaction, ReadableDatabase, ReadableTable,
};
use serde::{Deserialize, Serialize};

use crate::acl::{
    LivePageMap, QueryAclFilter, is_policy_public_world, load_live_acls_and_policies,
    patch_live_acls_and_policies,
};
use crate::error::IndexError;
use crate::search::{
    BaseTombstoneStats, EpochMicroDelta, EpochPageDelta, MicroOverlay, MicroShard,
    PersistentChunkedVec, PinnedSearchInput, SearchRequest, SearchResponse, execute_pinned_search,
};
use crate::segment::{
    Bm25Segment, CURRENT_MANIFEST_FILE, CurrentManifest, DEFAULT_RUN_BUDGET_BYTES,
    SegmentBuildOptions, SegmentBuildReceipt, SegmentBuilder, SegmentIntegrityReport,
    sweep_orphan_files,
};

pub(crate) struct IngestInspectState {
    pub top_page: u64,
    pub top_chunk: u64,
    pub committed_batches: HashMap<u32, TimestampUs>,
    pub existing_chunks: HashMap<PageId, Vec<u64>>,
}
/// Default automatic compaction trigger: 25,000 chunks in `INDEX_LOG` (Draft 3 `a12 F2`).
pub const DEFAULT_COMPACT_CHUNK_THRESHOLD: u64 = 25_000;
/// Default automatic compaction trigger: 64 MiB in `INDEX_LOG` (Draft 3 `a12 F2`).
pub const DEFAULT_COMPACT_BYTES_THRESHOLD: u64 = 64 * 1024 * 1024;
/// Default redb read-only snapshot cache size (8 MiB, low steady PSS).
pub const DEFAULT_REDB_READ_CACHE_BYTES: usize = 8 * 1024 * 1024;
/// Maximum lock-free seqlock retries before bounded `RwLock` fallback (`a11 F4`).
pub const MAX_SEQLOCK_RETRIES: usize = 3;
/// Strictly local atomic `0600` index telemetry and background-error status filename.
pub const INDEX_STATUS_FILE: &str = ".gbrain-index-status.json";
/// Schema version for `.gbrain-index-status.json`.
pub const INDEX_STATUS_SCHEMA_VERSION: u32 = 1;
type Res<T> = Result<T, IndexError>;
type BasePair = Option<(CurrentManifest, Arc<Bm25Segment>)>;
fn lm<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}
fn lr<T>(r: &RwLock<T>) -> RwLockReadGuard<'_, T> {
    r.read().unwrap_or_else(std::sync::PoisonError::into_inner)
}
fn lw<T>(r: &RwLock<T>) -> RwLockWriteGuard<'_, T> {
    r.write().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Automatic compaction trigger execution policy.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CompactionMode {
    /// Bounded opportunistic inline compaction (for direct CLI mode).
    #[default]
    OpportunisticInline,
    /// Dedicated background worker thread (for daemon serve mode).
    Background,
    /// Compact only on explicit `compact()` calls.
    Manual,
    /// Defer automatic compaction during writes until `serve` background worker or explicit `index compact`.
    Defer,
}

impl CompactionMode {
    /// Returns canonical lowercase CLI/status label for this compaction mode.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::OpportunisticInline => "inline",
            Self::Background => "background",
            Self::Manual => "manual",
            Self::Defer => "defer",
        }
    }
}

/// Per-tier immutable segment summary recorded in `.gbrain-index-status.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TierStatus {
    /// Tier index (`2` for base full-corpus segment).
    pub tier: u8,
    /// Active segment count in this tier.
    pub segments: u32,
    /// Total bytes across segments in this tier.
    pub bytes: u64,
}

/// Last background or inline compaction error persisted in `.gbrain-index-status.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IndexStatusError {
    /// Canonical `snake_case` error code.
    pub code: String,
    /// Redacted diagnostic message.
    pub message: String,
    /// False for non-retryable errors (`ENOSPC`, `EACCES`, `rust_next_index_corrupt`, etc.).
    pub retryable: bool,
    /// UTC microsecond timestamp when the error occurred.
    pub at_us: i64,
    /// Cumulative failure count at the time of this error.
    pub attempts: u64,
    /// Suggested operator remediation command.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fix: Option<String>,
    /// Optional local trace path (never forwarded to remote callers).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trace_path: Option<String>,
}

fn default_engine_kind() -> String {
    "rust-next".to_owned()
}
fn default_build_version() -> String {
    env!("CARGO_PKG_VERSION").to_owned()
}

/// Strictly local atomic `0600` status snapshot persisted at `.gbrain-index-status.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IndexStatusSnapshot {
    /// Status schema version (`1`).
    pub schema_version: u32,
    /// Engine family identifier (`"rust-next"`).
    #[serde(default = "default_engine_kind")]
    pub engine_kind: String,
    /// Crate version string of the writer that produced this snapshot.
    #[serde(default = "default_build_version")]
    pub build_version: String,
    /// Storage on-disk format version (`1`).
    #[serde(default)]
    pub store_format: u32,
    /// Lexical segment format version (`2`).
    #[serde(default)]
    pub index_format: u32,
    /// Active compaction mode (`inline`, `background`, `manual`, or `defer`).
    pub mode: String,
    /// Base compacted epoch (`checkpoint_lsn`).
    #[serde(default)]
    pub checkpoint_lsn: u64,
    /// Latest durable storage epoch (`durable_lsn`).
    #[serde(default)]
    pub durable_lsn: u64,
    /// Active immutable segment tier summary.
    pub tiers: Vec<TierStatus>,
    /// Pending uncompacted `INDEX_LOG` chunks.
    pub l0_chunks: u64,
    /// Pending uncompacted `INDEX_LOG` approximate bytes.
    pub pending_bytes: u64,
    /// True while a compaction or rebuild is currently running.
    pub merge_in_flight: bool,
    /// Duration of the last completed compaction in milliseconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_merge_ms: Option<u64>,
    /// Active unrecovered compaction error (cleared upon next successful compaction).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<IndexStatusError>,
    /// Total failed compaction attempts observed.
    pub failed_compactions: u64,
    /// Initial index open duration in milliseconds.
    pub open_ms: u64,
    /// Live non-deleted page count at last update.
    pub page_count: u64,
    /// Peak concurrent UDS clients observed by `serve`.
    pub peak_uds_clients: u64,
    /// Cumulative UDS connection rejections observed by `serve`.
    pub uds_rejections_total: u64,
    /// UTC microsecond timestamp of this snapshot.
    pub updated_at_us: i64,
}

/// Reads `.gbrain-index-status.json` inside `dir` without following symlinks.
pub fn read_index_status(dir: &Path) -> Res<Option<IndexStatusSnapshot>> {
    let path = dir.join(INDEX_STATUS_FILE);
    let f = match crate::segment::open_readonly_nofollow(&path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let mut raw = Vec::new();
    std::io::Read::read_to_end(&mut std::io::Read::take(f, 64 * 1024 + 1), &mut raw)?;
    if raw.len() > 64 * 1024 {
        return Err(IndexError::corrupt(
            ".gbrain-index-status.json exceeds 64 KiB",
        ));
    }
    let parsed: IndexStatusSnapshot = serde_json::from_slice(&raw)
        .map_err(|e| IndexError::corrupt(format!("corrupt .gbrain-index-status.json: {e}")))?;
    Ok(Some(parsed))
}

/// Atomically writes `0600` `.gbrain-index-status.json` inside `dir`.
pub fn write_index_status_atomic(dir: &Path, status: &IndexStatusSnapshot) -> Res<()> {
    let bytes = serde_json::to_vec_pretty(status).map_err(|e| IndexError::io(e.to_string()))?;
    atomic_write_0600(dir, &dir.join(INDEX_STATUS_FILE), &bytes)?;
    Ok(())
}

fn is_index_error_retryable(err: &IndexError) -> bool {
    match err {
        IndexError::Rebuilding { .. } => true,
        IndexError::Corrupt { .. } | IndexError::InvalidArgument { .. } | IndexError::Cancelled => {
            false
        }
        IndexError::Storage(s) => match s {
            StorageError::StoreLocked { .. } => true,
            StorageError::StoreCorrupt { .. }
            | StorageError::KernelPoisoned { .. }
            | StorageError::StoreUnreadable { .. }
            | StorageError::ReadOnly { .. }
            | StorageError::InvalidArgument { .. }
            | StorageError::UnauthorizedScope { .. } => false,
            _ => !message_indicates_non_retryable(&s.to_string()),
        },
        IndexError::IoFailure { message } => !message_indicates_non_retryable(message),
    }
}

fn message_indicates_non_retryable(msg: &str) -> bool {
    let low = msg.to_ascii_lowercase();
    low.contains("enospc")
        || low.contains("no space")
        || low.contains("storage full")
        || low.contains("disk quota")
        || low.contains("eacces")
        || low.contains("eperm")
        || low.contains("permission denied")
        || low.contains("erofs")
        || low.contains("read-only file system")
        || low.contains("rust_next_index_corrupt")
        || low.contains("rust_index_corrupt")
        || low.contains("corrupt")
}

/// Recovery policy when `CURRENT` or `bm25.seg` is corrupt on open (`a9 F6`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CorruptRecoveryPolicy {
    /// Spawn background rebuild and return retryable `rust_index_rebuilding` while rebuilding.
    #[default]
    ReturnRebuildingAndRebuildAsync,
    /// Rebuild synchronously during `open()` before returning.
    RebuildSynchronouslyOnOpen,
}

/// Configuration options for opening a `LexicalIndex`.
#[derive(Debug, Clone, Copy)]
pub struct IndexOptions {
    /// Automatic compaction threshold by pending `INDEX_LOG` chunks (default 25,000).
    pub compact_chunk_threshold: u64,
    /// Automatic compaction threshold by pending `INDEX_LOG` bytes (default 64 MiB).
    pub compact_bytes_threshold: u64,
    /// Compaction execution mode.
    pub compaction_mode: CompactionMode,
    /// Corrupt `bm25.seg` recovery policy on open.
    pub corrupt_recovery: CorruptRecoveryPolicy,
    /// Streaming `SegmentBuilder` in-memory run budget (default 12 MiB).
    pub run_budget_bytes: usize,
    /// Page cache size for the concurrent redb `ReadOnlyDatabase` handle (default 8 MiB).
    pub redb_read_cache_bytes: usize,
    /// Whether to emit non-hanging progress lines to stderr on corrupt rebuilds and large inline compactions.
    pub emit_stderr_progress: bool,
    /// Optional inline compaction time budget in milliseconds; exceeded budget defers cleanly without failing writes.
    pub inline_compact_deadline_ms: Option<u64>,
}
impl Default for IndexOptions {
    fn default() -> Self {
        Self {
            compact_chunk_threshold: DEFAULT_COMPACT_CHUNK_THRESHOLD,
            compact_bytes_threshold: DEFAULT_COMPACT_BYTES_THRESHOLD,
            compaction_mode: CompactionMode::OpportunisticInline,
            corrupt_recovery: CorruptRecoveryPolicy::ReturnRebuildingAndRebuildAsync,
            run_budget_bytes: DEFAULT_RUN_BUDGET_BYTES,
            redb_read_cache_bytes: DEFAULT_REDB_READ_CACHE_BYTES,
            emit_stderr_progress: false,
            inline_compact_deadline_ms: None,
        }
    }
}

/// Immutable unified epoch snapshot published atomically after every commit or compaction.
pub struct SnapshotBundle {
    /// Monotonic committed epoch represented by this bundle.
    pub epoch: u64,
    /// Watermark epoch baked into `base_seg` (0 if none).
    pub base_epoch: u64,
    /// Immutable pure-safe base BM25 segment (if compacted).
    pub base_seg: Option<Arc<Bm25Segment>>,
    /// Active `CURRENT` manifest for `base_seg`.
    pub base_manifest: Option<CurrentManifest>,
    pub(crate) micro_segs: PersistentChunkedVec<Arc<EpochMicroDelta>>,
    pub(crate) micro_overlay: Arc<MicroOverlay>,
    pub(crate) tombstones: Arc<BaseTombstoneStats>,
    /// Copy-on-write bucketed per-page ACL & metadata table indexed by `dense_slot`.
    pub live_page_acls: Arc<LivePageMap>,
    /// Deduplicated ACL policy table indexed by `AclRef`.
    pub policy_sets: Arc<HashMap<AclRef, PolicyKey>>,
    /// Pending uncompacted `INDEX_LOG` chunk count.
    pub pending_index_log_chunks: u64,
    /// Pending uncompacted `INDEX_LOG` approximate byte size.
    pub pending_index_log_bytes: u64,
}
impl SnapshotBundle {
    /// Returns the number of retained post-base micro-segment epochs.
    pub fn micro_segment_count(&self) -> usize {
        self.micro_segs.len()
    }
    /// Returns the epochs of retained post-base micro-segments.
    pub fn micro_segment_epochs(&self) -> Vec<u64> {
        self.micro_segs.iter().map(|m| m.epoch).collect()
    }
}

/// Receipt returned by watermarked compaction.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompactionReceipt {
    /// Watermark epoch `E_c` compacted into the new base segment.
    pub cutoff_epoch: u64,
    /// Latest live epoch after publishing.
    pub latest_epoch: u64,
    /// Number of `INDEX_LOG` entries pruned strictly `<= E_c` (AFTER `CURRENT` + `fsync(dir)`).
    pub pruned_index_log_entries: u64,
    /// Epochs of `micro_segs[> E_c]` preserved across compaction.
    pub preserved_micro_epochs: Vec<u64>,
    /// Underlying streaming `SegmentBuilder` receipt.
    pub build: SegmentBuildReceipt,
}

/// Live telemetry counters for concurrency, seqlock pinning, compaction, and rebuilds.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct IndexStats {
    /// Reads pinned on the lock-free seqlock fast path (`<= 3` retries).
    pub seqlock_fast_hits: u64,
    /// Reads pinned via the bounded `RwLock` fallback.
    pub seqlock_fallback_hits: u64,
    /// Total compactions completed.
    pub compactions_completed: u64,
    /// Total corrupt-segment rebuilds completed.
    pub rebuilds_completed: u64,
    /// Current published snapshot epoch.
    pub epoch: u64,
    /// Current base segment watermark epoch.
    pub base_epoch: u64,
    /// Current retained micro-segment count.
    pub micro_segments: u64,
    /// Current pending `INDEX_LOG` chunks awaiting compaction.
    pub pending_index_log_chunks: u64,
    /// Current pending `INDEX_LOG` bytes awaiting compaction.
    pub pending_index_log_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum RebuildStatus {
    Ready,
    Rebuilding(String),
    FatalCorrupt(String),
}
#[derive(Debug, Clone, Default)]
struct StatusState {
    merge_in_flight: bool,
    last_merge_ms: Option<u64>,
    last_error: Option<IndexStatusError>,
    failed_compactions: u64,
    consecutive_failed_compactions: u64,
    open_ms: u64,
    peak_uds_clients: u64,
    uds_rejections_total: u64,
}
struct EngineCore {
    dir: PathBuf,
    storage: Arc<Storage>,
    read_only: bool,
    ro_db: ReadOnlyDatabase,
    options: IndexOptions,
    ingest_lock: Mutex<()>,
    write_gate: Mutex<()>,
    compact_gate: Mutex<()>,
    publish_lock: RwLock<()>,
    snapshot: RwLock<Arc<SnapshotBundle>>,
    rebuild_status: Mutex<RebuildStatus>,
    status_state: Mutex<StatusState>,
    status_persist_lock: Mutex<()>,
    bg_notify: (Mutex<bool>, Condvar),
    bg_non_retryable_paused: AtomicBool,
    abandoned_merges: AtomicU64,
    shutting_down: AtomicBool,
    cancel_flag: Arc<AtomicBool>,
    counters: [AtomicU64; 4],
    max_alloc_page: AtomicU64,
    max_alloc_chunk: AtomicU64,
    failed_compact_chunks: AtomicU64,
    failed_compact_bytes: AtomicU64,
    last_publish_lock_us: AtomicU64,
    max_publish_lock_us: AtomicU64,
    inject_rebuild_failure: AtomicBool,
}

/// Pure-Rust streaming BM25 lexical index paired with persistent `gbrain-next-storage`.
pub struct LexicalIndex {
    core: Arc<EngineCore>,
    bg_compact: Mutex<Option<JoinHandle<()>>>,
    bg_rebuild: Mutex<Option<JoinHandle<()>>>,
}
impl std::fmt::Debug for LexicalIndex {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "LexicalIndex({}, ep={})",
            self.core.dir.display(),
            self.epoch()
        )
    }
}

fn map_ro_db_err(err: redb::DatabaseError) -> StorageError {
    match err {
        redb::DatabaseError::DatabaseAlreadyOpen => StorageError::StoreLocked {
            message: "redb store already open".into(),
        },
        redb::DatabaseError::UpgradeRequired(v) => StorageError::StoreUnreadable {
            reason: StoreUnreadableReason::UnsupportedFormatVersion,
            message: format!("redb v{v} requires upgrade"),
            remediation: None,
        },
        redb::DatabaseError::RepairAborted => StorageError::StoreUnreadable {
            reason: StoreUnreadableReason::IntegrityFailed,
            message: "unclean store cannot open read-only".into(),
            remediation: Some("reopen ReadWrite to verify".into()),
        },
        redb::DatabaseError::Storage(s) => StorageError::from(s),
        other => StorageError::io(format!("open redb ro: {other}")),
    }
}

fn poison_on_ro_io<T>(storage: &Storage, res: Res<T>) -> Res<T> {
    match res {
        Err(IndexError::Storage(StorageError::IoFailure { ref message })) => Err(
            IndexError::Storage(storage.poison_external("ro_read_io", message)),
        ),
        other => other,
    }
}

impl LexicalIndex {
    /// Opens or attaches a `LexicalIndex` over an open `Storage` directory.
    pub fn open(dir: impl AsRef<Path>, storage: Arc<Storage>, options: IndexOptions) -> Res<Self> {
        let st = Arc::clone(&storage);
        poison_on_ro_io(&st, Self::open_impl(dir.as_ref(), storage, options))
    }
    fn open_impl(dir: &Path, storage: Arc<Storage>, options: IndexOptions) -> Res<Self> {
        let open_t0 = Instant::now();
        let dir = dir.to_path_buf();
        let health = storage.health()?;
        let read_only = health.mode == OpenMode::ReadOnly;
        let ro_file =
            crate::segment::open_readonly_nofollow(&dir.join(STORE_FILE_NAME)).map_err(|e| {
                #[cfg(unix)]
                let is_eloop = e.raw_os_error() == Some(rustix::io::Errno::LOOP.raw_os_error());
                #[cfg(not(unix))]
                let is_eloop = false;
                if is_eloop || e.kind() == std::io::ErrorKind::InvalidInput {
                    IndexError::io(format!("open redb ro file: {e}"))
                } else {
                    IndexError::Storage(StorageError::io(format!("open redb ro file: {e}")))
                }
            })?;
        if ro_file
            .metadata()
            .map_err(|e| IndexError::Storage(StorageError::io(format!("stat redb ro file: {e}"))))?
            .len()
            == 0
        {
            return Err(IndexError::Storage(StorageError::corrupt(
                "store.redb is 0 bytes",
            )));
        }
        let ro_backend = redb::backends::FileBackend::new(ro_file);
        let ro_db = Builder::new()
            .set_cache_size(options.redb_read_cache_bytes)
            .set_concurrency_mode(ConcurrencyMode::SingleWriter)
            .open_read_only_with_backend(ro_backend)
            .map_err(|e| IndexError::Storage(map_ro_db_err(e)))?;
        let (
            base,
            mut corrupt,
            rx,
            ep,
            pols,
            acls,
            micro,
            need_cold_build,
            mut deferred_over_thresh,
        );
        let mut attempts = 0_u8;
        loop {
            attempts += 1;
            let cur_rx = ro_db.begin_read()?;
            let (cur_ep, (cur_pols, cur_acls)) =
                (read_epoch(&cur_rx)?, load_live_acls_and_policies(&cur_rx)?);
            let (cur_pols, cur_acls) = (Arc::new(cur_pols), Arc::new(cur_acls));
            let (mut cur_base, mut cur_corrupt) = match open_current_seg(&dir) {
                Ok(found) => (found, None),
                Err(IndexError::Rebuilding { message, .. }) => (None, Some(message)),
                Err(err) => return Err(err),
            };
            let mut base_ep = cur_base.as_ref().map_or(0, |(_, s)| s.header.epoch);
            if cur_base.is_some() && base_ep > cur_ep {
                (cur_base, base_ep, cur_corrupt) =
                    (None, 0, Some("CURRENT epoch ahead of store".into()));
            }
            let raw = read_raw_deltas(&cur_rx, base_ep)?;
            let contiguous = is_contiguous(&raw, base_ep, cur_ep);
            if cur_base.is_some() && !contiguous {
                (cur_base, cur_corrupt) = (None, Some("INDEX_LOG gap after CURRENT".into()));
            }
            let raw_chunks: u64 = raw
                .iter()
                .map(|(e, _)| {
                    e.mutations
                        .iter()
                        .map(|m| m.chunk_ids.len() as u64)
                        .sum::<u64>()
                })
                .sum();
            let raw_bytes: u64 = raw.iter().map(|(_, b)| *b).sum();
            let raw_cov: HashSet<u32> = raw
                .iter()
                .flat_map(|(e, _)| {
                    e.mutations
                        .iter()
                        .filter(|m| m.kind == IndexLogOpKind::UpsertPage)
                        .map(|m| m.dense_slot)
                })
                .collect();
            let missing_history = cur_base.is_none()
                && cur_corrupt.is_none()
                && cur_ep > 0
                && (!contiguous
                    || cur_acls
                        .iter()
                        .any(|(s, m)| !m.deleted && !raw_cov.contains(s)));
            let cur_deferred_over = cur_corrupt.is_none()
                && cur_ep > base_ep
                && !missing_history
                && (raw_chunks >= options.compact_chunk_threshold
                    || raw_bytes >= options.compact_bytes_threshold);
            let skip_hydrate_for_sync_compact = !read_only
                && cur_deferred_over
                && options.compaction_mode == CompactionMode::OpportunisticInline
                && options.inline_compact_deadline_ms.is_none();
            let cur_micro: Vec<_> =
                if cur_corrupt.is_some() || missing_history || skip_hydrate_for_sync_compact {
                    Vec::new()
                } else {
                    hydrate_deltas(&cur_rx, raw, &cur_acls)?
                        .into_iter()
                        .map(Arc::new)
                        .collect()
                };
            let cur_cold = missing_history;
            if read_only && (cur_corrupt.is_some() || cur_cold) && attempts < 4 {
                thread::yield_now();
                continue;
            }
            (
                base,
                corrupt,
                rx,
                ep,
                pols,
                acls,
                micro,
                need_cold_build,
                deferred_over_thresh,
            ) = (
                cur_base,
                cur_corrupt,
                cur_rx,
                cur_ep,
                cur_pols,
                cur_acls,
                cur_micro,
                cur_cold,
                cur_deferred_over,
            );
            break;
        }
        let initial = match assemble_bundle(ep, base, micro, acls.clone(), pols.clone()) {
            Ok(b) => b,
            Err(IndexError::Rebuilding { message, .. }) => {
                corrupt = Some(message);
                deferred_over_thresh = false;
                assemble_bundle(ep, None, Vec::new(), acls, pols)?
            }
            Err(e) => return Err(e),
        };
        drop(rx);
        if !read_only {
            let active = initial
                .base_manifest
                .as_ref()
                .map(|m| m.segment_file.as_str());
            sweep_orphan_files(&dir, active);
        }
        let open_ms = u64::try_from(open_t0.elapsed().as_millis()).unwrap_or(u64::MAX);
        // Preserve unrecovered last_error / counters from prior .gbrain-index-status.json until a successful compaction clears them.
        let seeded_status = read_index_status(&dir).ok().flatten();
        let init_paused = seeded_status
            .as_ref()
            .and_then(|s| s.last_error.as_ref())
            .is_some_and(|e| !e.retryable);
        let init_state = if let Some(prev) = seeded_status {
            let consecutive = prev.last_error.as_ref().map_or(0, |e| e.attempts);
            StatusState {
                merge_in_flight: false,
                last_merge_ms: prev.last_merge_ms,
                last_error: prev.last_error,
                failed_compactions: prev.failed_compactions,
                consecutive_failed_compactions: consecutive,
                open_ms,
                peak_uds_clients: prev.peak_uds_clients,
                uds_rejections_total: prev.uds_rejections_total,
            }
        } else {
            StatusState {
                open_ms,
                ..StatusState::default()
            }
        };
        let core = Arc::new(EngineCore {
            dir,
            storage,
            read_only,
            ro_db,
            options,
            ingest_lock: Mutex::new(()),
            write_gate: Mutex::new(()),
            compact_gate: Mutex::new(()),
            publish_lock: RwLock::new(()),
            snapshot: RwLock::new(Arc::new(initial)),
            rebuild_status: Mutex::new(RebuildStatus::Ready),
            status_state: Mutex::new(init_state),
            status_persist_lock: Mutex::new(()),
            bg_notify: (Mutex::new(false), Condvar::new()),
            bg_non_retryable_paused: AtomicBool::new(init_paused),
            abandoned_merges: AtomicU64::new(0),
            shutting_down: AtomicBool::new(false),
            cancel_flag: Arc::new(AtomicBool::new(false)),
            counters: std::array::from_fn(|_| AtomicU64::new(0)),
            max_alloc_page: AtomicU64::new(0),
            max_alloc_chunk: AtomicU64::new(0),
            failed_compact_chunks: AtomicU64::new(0),
            failed_compact_bytes: AtomicU64::new(0),
            last_publish_lock_us: AtomicU64::new(0),
            max_publish_lock_us: AtomicU64::new(0),
            inject_rebuild_failure: AtomicBool::new(false),
        });
        core.persist_status_best_effort();
        let bg_compact = (!read_only && options.compaction_mode == CompactionMode::Background)
            .then(|| {
                let bg = core.clone();
                thread::Builder::new()
                    .name("gbrain-bm25-compact".into())
                    .spawn(move || {
                        loop {
                            let mut g = lm(&bg.bg_notify.0);
                            while !*g && !bg.shutting_down.load(Ordering::Acquire) {
                                g = bg
                                    .bg_notify
                                    .1
                                    .wait(g)
                                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                            }
                            if bg.shutting_down.load(Ordering::Acquire) {
                                return;
                            }
                            *g = false;
                            drop(g);
                            if bg.bg_non_retryable_paused.load(Ordering::Acquire) {
                                continue;
                            }
                            if let Err(e) = bg.compact_inner(None, true, None) {
                                if matches!(e, IndexError::Cancelled) {
                                    if bg.shutting_down.load(Ordering::Acquire) {
                                        bg.abandoned_merges.fetch_add(1, Ordering::AcqRel);
                                        return;
                                    }
                                    continue;
                                }
                                if matches!(
                                    e,
                                    IndexError::Storage(StorageError::KernelPoisoned { .. })
                                ) {
                                    return;
                                }
                                let (pc, pb) = {
                                    let s = lr(&bg.snapshot);
                                    (s.pending_index_log_chunks, s.pending_index_log_bytes)
                                };
                                bg.failed_compact_chunks.store(pc.max(1), Ordering::Release);
                                bg.failed_compact_bytes.store(pb.max(1), Ordering::Release);
                                if !is_index_error_retryable(&e) {
                                    bg.bg_non_retryable_paused.store(true, Ordering::Release);
                                    continue;
                                }
                                // Short interruptible backoff respecting shutdown/cancel.
                                for _ in 0..5 {
                                    if bg.shutting_down.load(Ordering::Acquire) {
                                        return;
                                    }
                                    thread::sleep(Duration::from_millis(10));
                                }
                            }
                        }
                    })
            })
            .transpose()?;
        let index = Self {
            core: core.clone(),
            bg_compact: Mutex::new(bg_compact),
            bg_rebuild: Mutex::new(None),
        };
        if read_only {
            if let Some(reason) = corrupt {
                return Err(IndexError::corrupt(format!(
                    "read-only corrupt index: {reason}"
                )));
            }
            if need_cold_build {
                return Err(IndexError::Storage(StorageError::ReadOnly {
                    message: "read-only index requires cold build".into(),
                }));
            }
            return Ok(index);
        }
        if need_cold_build {
            let _ = core.compact_inner(None, false, None)?;
        } else if let Some(reason) = corrupt {
            if options.corrupt_recovery == CorruptRecoveryPolicy::RebuildSynchronouslyOnOpen {
                core.compact_inner(None, false, None).map_err(|e| {
                    if matches!(e, IndexError::Storage(StorageError::KernelPoisoned { .. })) {
                        return e;
                    }
                    let msg = format!("synchronous rebuild failed: {e}");
                    *lm(&core.rebuild_status) = RebuildStatus::FatalCorrupt(msg.clone());
                    IndexError::corrupt(msg)
                })?;
                core.counters[3].fetch_add(1, Ordering::Relaxed);
            } else {
                index.spawn_rebuild(&reason);
            }
        } else if deferred_over_thresh {
            match options.compaction_mode {
                CompactionMode::OpportunisticInline => {
                    let deadline = options
                        .inline_compact_deadline_ms
                        .map(|ms| Instant::now() + Duration::from_millis(ms));
                    match core.compact_inner(None, false, deadline) {
                        Ok(_) | Err(IndexError::Cancelled) => {}
                        Err(e) => return Err(e),
                    }
                }
                CompactionMode::Background => {
                    *lm(&core.bg_notify.0) = true;
                    core.bg_notify.1.notify_one();
                }
                CompactionMode::Defer | CompactionMode::Manual => {}
            }
        }
        Ok(index)
    }
    /// Returns a shared reference to the underlying `Storage` handle.
    pub fn storage(&self) -> &Arc<Storage> {
        &self.core.storage
    }
    /// Returns the currently published `SnapshotBundle` epoch.
    pub fn epoch(&self) -> u64 {
        self.snapshot().epoch
    }
    /// Returns a cloned `Arc` of the current immutable `SnapshotBundle`.
    pub fn snapshot(&self) -> Arc<SnapshotBundle> {
        Arc::clone(&lr(&self.core.snapshot))
    }
    /// Returns live concurrency, seqlock, compaction, and rebuild telemetry.
    pub fn stats(&self) -> IndexStats {
        let (s, c) = (self.snapshot(), &self.core.counters);
        IndexStats {
            seqlock_fast_hits: c[0].load(Ordering::Relaxed),
            seqlock_fallback_hits: c[1].load(Ordering::Relaxed),
            compactions_completed: c[2].load(Ordering::Relaxed),
            rebuilds_completed: c[3].load(Ordering::Relaxed),
            epoch: s.epoch,
            base_epoch: s.base_epoch,
            micro_segments: s.micro_segs.len() as u64,
            pending_index_log_chunks: s.pending_index_log_chunks,
            pending_index_log_bytes: s.pending_index_log_bytes,
        }
    }
    /// Commits a `WriteBatch` to redb and publishes `SnapshotBundle` WITHOUT running `maybe_compact`.
    /// Callers holding outer locks (e.g. `BrainInner.wlock`) MUST release those locks before calling `maybe_compact`.
    pub fn commit_persisted(&self, batch: &WriteBatch) -> Res<CommitReceipt> {
        let (r, sync_err) = {
            let (_wg, _pw) = (lm(&self.core.write_gate), lw(&self.core.publish_lock));
            let r = self.core.storage.commit(batch)?;
            let se = if r.replayed {
                None
            } else {
                self.core.sync_locked().err()
            };
            (r, se)
        };
        if let Some(e @ IndexError::Storage(StorageError::KernelPoisoned { .. })) = sync_err {
            return Err(e);
        }
        if let Some(IndexError::Rebuilding { message, .. }) = sync_err {
            self.spawn_rebuild(&message);
        }
        Ok(r)
    }
    /// Commits a `WriteBatch` to redb, publishes `SnapshotBundle`, and fires auto-compaction if triggered.
    pub fn commit(&self, batch: &WriteBatch) -> Res<CommitReceipt> {
        let r = self.commit_persisted(batch)?;
        if !r.replayed
            && let Err(e @ IndexError::Storage(StorageError::KernelPoisoned { .. })) =
                self.maybe_compact()
        {
            return Err(e);
        }
        Ok(r)
    }
    fn map_rebuilding<T>(&self, r: Res<T>) -> Res<T> {
        match r {
            Err(IndexError::Rebuilding { message, .. }) if self.core.read_only => {
                Err(IndexError::corrupt(message))
            }
            Err(IndexError::Rebuilding { message, .. }) => {
                self.spawn_rebuild(&message);
                Err(IndexError::rebuilding(message))
            }
            other => other,
        }
    }
    /// Catches up `SnapshotBundle` with direct `Storage::commit()` writes WITHOUT running `maybe_compact`.
    pub fn sync_from_storage_persisted(&self) -> Res<u64> {
        if self.core.read_only || self.core.storage.is_poisoned() {
            let _ = self.core.storage.health()?;
        }
        match &*lm(&self.core.rebuild_status) {
            RebuildStatus::Ready => {}
            RebuildStatus::Rebuilding(m) => return Err(IndexError::rebuilding(m.clone())),
            RebuildStatus::FatalCorrupt(m) => return Err(IndexError::corrupt(m.clone())),
        }
        let res = {
            let (_wg, _pw) = (lm(&self.core.write_gate), lw(&self.core.publish_lock));
            self.core.sync_locked().map(|(_, b)| b.epoch)
        };
        let ep = self.map_rebuilding(res)?;
        if self.core.read_only || self.core.storage.is_poisoned() {
            let _ = self.core.storage.health()?;
        }
        Ok(ep)
    }
    /// Catches up `SnapshotBundle` with any direct `Storage::commit()` writes in `INDEX_LOG`.
    pub fn sync_from_storage(&self) -> Res<u64> {
        let ep = self.sync_from_storage_persisted()?;
        if let Err(e @ IndexError::Storage(StorageError::KernelPoisoned { .. })) =
            self.maybe_compact()
        {
            return Err(e);
        }
        Ok(ep)
    }
    /// Returns the last and maximum compaction `publish_lock` hold duration in microseconds.
    pub fn publish_lock_hold_us(&self) -> (u64, u64) {
        (
            self.core.last_publish_lock_us.load(Ordering::Relaxed),
            self.core.max_publish_lock_us.load(Ordering::Relaxed),
        )
    }
    /// Returns the live status snapshot mirrored into `.gbrain-index-status.json`.
    pub fn current_status(&self) -> IndexStatusSnapshot {
        self.core.build_status_snapshot()
    }
    /// Updates local UDS telemetry counters in memory (`O(1)`, zero `fsync` on the accept loop); flushed on compaction/shutdown.
    pub fn record_uds_metrics(&self, peak_uds_clients: u64, uds_rejections_total: u64) {
        let mut st = lm(&self.core.status_state);
        st.peak_uds_clients = st.peak_uds_clients.max(peak_uds_clients);
        st.uds_rejections_total = st.uds_rejections_total.max(uds_rejections_total);
    }
    /// Returns true if the base immutable segment already covers `latest_epoch` with zero pending `INDEX_LOG` entries and no active error.
    pub fn is_base_up_to_date(&self) -> bool {
        let snap = lr(&self.core.snapshot);
        let has_err = lm(&self.core.status_state).last_error.is_some();
        snap.base_manifest.is_some()
            && snap.base_epoch == snap.epoch
            && snap.pending_index_log_chunks == 0
            && !has_err
    }
    /// Explicitly drains any in-flight background compaction/rebuild cleanly without cancelling it.
    pub fn drain_background(&self) -> (bool, u64) {
        self.core.shutting_down.store(true, Ordering::Release);
        *lm(&self.core.bg_notify.0) = true;
        self.core.bg_notify.1.notify_all();
        if let Some(h) = lm(&self.bg_compact).take() {
            let _ = h.join();
        }
        self.wait_for_rebuild();
        self.core.persist_status_best_effort();
        (true, self.core.abandoned_merges.load(Ordering::Acquire))
    }
    pub(crate) fn lock_ingest(&self) -> std::sync::MutexGuard<'_, ()> {
        lm(&self.core.ingest_lock)
    }
    pub(crate) fn record_allocated_ids(&self, max_p: u64, max_c: u64) {
        self.core.max_alloc_page.fetch_max(max_p, Ordering::AcqRel);
        self.core.max_alloc_chunk.fetch_max(max_c, Ordering::AcqRel);
    }
    pub(crate) fn inspect_ingest_state(
        &self,
        src: &SourceNamespace,
        run_id: &str,
    ) -> Res<IngestInspectState> {
        poison_on_ro_io(
            &self.core.storage,
            self.inspect_ingest_state_impl(src, run_id),
        )
    }
    fn inspect_ingest_state_impl(
        &self,
        src: &SourceNamespace,
        run_id: &str,
    ) -> Res<IngestInspectState> {
        let rx = self.core.ro_db.begin_read()?;
        let top_chunk = rx
            .open_table(CHUNKS)?
            .last()?
            .map_or(0, |(k, _)| k.value())
            .max(self.core.max_alloc_chunk.load(Ordering::Acquire));
        let (mut top_page, mut own_slots) = (
            self.core.max_alloc_page.load(Ordering::Acquire),
            HashMap::new(),
        );
        for item in rx.open_table(PAGE_META)?.iter()? {
            let row = PageMetaRow::decode(item?.1.value())?;
            top_page = top_page.max(row.page_id.get());
            if row.source_id == *src {
                own_slots.insert(row.dense_slot, row.page_id);
            }
        }
        let mut run_pfx = make_slug_key(src.as_str(), run_id);
        run_pfx.push(0);
        let receipts_tbl = rx.open_table(BATCH_RECEIPTS)?;
        let idem_tbl = rx.open_table(IDEMPOTENCY_KEYS)?;
        let ub = prefix_upper_bound(&run_pfx);
        let it = if let Some(ref end) = ub {
            receipts_tbl.range(run_pfx.as_slice()..end.as_slice())?
        } else {
            receipts_tbl.range(run_pfx.as_slice()..)?
        };
        let mut committed_batches = HashMap::new();
        for item in it {
            let r = BatchReceipt::decode(item?.1.value())?;
            if r.source_id == *src
                && r.run_id.as_str() == run_id
                && r.status == BatchReceiptStatus::Committed
            {
                let req_key = format!("ingest:{}:{run_id}:{}", src.as_str(), r.batch_index);
                if idem_tbl.get(req_key.as_str())?.is_some() {
                    committed_batches.insert(r.batch_index, r.recorded_at_us);
                }
            }
        }
        let mut existing_chunks: HashMap<PageId, Vec<u64>> = HashMap::new();
        if !committed_batches.is_empty() && !own_slots.is_empty() {
            for item in rx.open_table(CHUNKS)?.iter()? {
                let (k, v) = item?;
                let cr = ChunkRow::decode(v.value())?;
                if let Some(&pid) = own_slots.get(&cr.dense_slot) {
                    existing_chunks.entry(pid).or_default().push(k.value());
                }
            }
        }
        Ok(IngestInspectState {
            top_page,
            top_chunk,
            committed_batches,
            existing_chunks,
        })
    }
    /// Executes an authorized search on a pinned epoch-matched (`ReadTransaction`, `SnapshotBundle`).
    pub fn search(&self, req: &SearchRequest, scope: &AccessScope) -> Res<SearchResponse> {
        let (rx, b) = self.map_rebuilding(self.core.pin_snapshot())?;
        let acl = poison_on_ro_io(
            &self.core.storage,
            QueryAclFilter::build(&rx, scope, &b.policy_sets, &b.live_page_acls),
        )?;
        let inp = PinnedSearchInput {
            rx: &rx,
            epoch: b.epoch,
            base_seg: b.base_seg.as_deref(),
            micro: &b.micro_overlay,
            tombstones: &b.tombstones,
            acl_filter: &acl,
            req,
            scope,
            degraded_notice: None,
        };
        let out = self.map_rebuilding(poison_on_ro_io(
            &self.core.storage,
            execute_pinned_search(inp),
        ))?;
        if self.core.read_only || self.core.storage.is_poisoned() {
            let _ = self.core.storage.health()?;
        }
        Ok(out)
    }
    /// Executes watermarked compaction at current epoch `E_c`.
    pub fn compact(&self) -> Res<CompactionReceipt> {
        self.core
            .compact_inner(None, false, None)?
            .ok_or_else(|| IndexError::io("unexpected empty manual compaction"))
    }
    /// Executes watermarked compaction invoking `before_publish(E_c)` between `CURRENT`+fsync and swap.
    pub fn compact_with_hook<F: FnOnce(u64) + Send + 'static>(
        &self,
        before_publish: F,
    ) -> Res<CompactionReceipt> {
        self.core
            .compact_inner(Some(Box::new(before_publish)), false, None)?
            .ok_or_else(|| IndexError::io("unexpected empty manual compaction"))
    }
    /// Runs full offline integrity verification (streaming SHA-256 + every CRC32C block).
    pub fn verify_integrity(&self) -> Res<SegmentIntegrityReport> {
        let b = self.snapshot();
        match (b.base_seg.as_ref(), b.base_manifest.as_ref()) {
            (Some(seg), Some(m)) => seg.verify_integrity(m),
            _ => Err(IndexError::invalid_argument(
                "segment",
                "no compacted base segment exists yet",
            )),
        }
    }
    /// Advises the OS to evict cached pages of the active base segment.
    pub fn evict_segment_page_cache(&self) -> Res<()> {
        if let Some(ref seg) = self.snapshot().base_seg {
            seg.evict_page_cache()?;
        }
        Ok(())
    }
    /// Waits for any in-flight async corrupt-segment rebuild thread to finish.
    pub fn wait_for_rebuild(&self) {
        if let Some(h) = lm(&self.bg_rebuild).take() {
            let _ = h.join();
        }
    }
    /// Arms or disarms deterministic rebuild failure injection (for testing fatal `rust_index_corrupt`).
    pub fn set_inject_rebuild_failure(&self, enabled: bool) {
        self.core
            .inject_rebuild_failure
            .store(enabled, Ordering::Release);
    }
    /// Runs or schedules automatic compaction strictly AFTER releasing any outer write locks.
    /// Returns `Ok(true)` iff a synchronous inline compaction completed.
    pub fn maybe_compact(&self) -> Res<bool> {
        if self.core.read_only || !self.core.above_compact_threshold() {
            return Ok(false);
        }
        let (p_chunks, p_bytes) = {
            let s = lr(&self.core.snapshot);
            (s.pending_index_log_chunks, s.pending_index_log_bytes)
        };
        let (fc, fb) = (
            self.core.failed_compact_chunks.load(Ordering::Acquire),
            self.core.failed_compact_bytes.load(Ordering::Acquire),
        );
        if (fc > 0 || fb > 0)
            && p_chunks < fc.saturating_add(self.core.options.compact_chunk_threshold)
            && p_bytes < fb.saturating_add(self.core.options.compact_bytes_threshold)
        {
            return Ok(false);
        }
        match self.core.options.compaction_mode {
            CompactionMode::OpportunisticInline => {
                let loud = self.core.options.emit_stderr_progress
                    && (p_chunks >= 1_000 || p_bytes >= 4 * 1024 * 1024);
                let deadline = self
                    .core
                    .options
                    .inline_compact_deadline_ms
                    .map(|ms| Instant::now() + Duration::from_millis(ms));
                let t0 = Instant::now();
                if loud {
                    eprintln!(
                        "[gbrain notice] compacting lexical index ({p_chunks} pending chunks)..."
                    );
                }
                match self.core.compact_inner(None, true, deadline) {
                    Ok(Some(_)) => {
                        if loud {
                            eprintln!(
                                "[gbrain notice] lexical index compacted in {}ms",
                                t0.elapsed().as_millis()
                            );
                        }
                        Ok(true)
                    }
                    Ok(None) => Ok(false),
                    Err(IndexError::Cancelled) => {
                        self.core
                            .failed_compact_chunks
                            .store(p_chunks.max(1), Ordering::Release);
                        self.core
                            .failed_compact_bytes
                            .store(p_bytes.max(1), Ordering::Release);
                        if self.core.options.emit_stderr_progress {
                            eprintln!(
                                "[gbrain notice] inline compaction deferred after {}ms deadline; run 'gbrain-next index compact' to finish",
                                t0.elapsed().as_millis()
                            );
                        }
                        Ok(false)
                    }
                    Err(e) => {
                        self.core
                            .failed_compact_chunks
                            .store(p_chunks.max(1), Ordering::Release);
                        self.core
                            .failed_compact_bytes
                            .store(p_bytes.max(1), Ordering::Release);
                        Err(e)
                    }
                }
            }
            CompactionMode::Background => {
                if self.core.bg_non_retryable_paused.load(Ordering::Acquire) {
                    return Ok(false);
                }
                *lm(&self.core.bg_notify.0) = true;
                self.core.bg_notify.1.notify_one();
                Ok(false)
            }
            CompactionMode::Manual | CompactionMode::Defer => Ok(false),
        }
    }
    fn spawn_rebuild(&self, reason: &str) {
        if self.core.read_only {
            return;
        }
        let mut slot = lm(&self.bg_rebuild);
        {
            let mut st = lm(&self.core.rebuild_status);
            if matches!(
                *st,
                RebuildStatus::Rebuilding(_) | RebuildStatus::FatalCorrupt(_)
            ) {
                return;
            }
            *st = RebuildStatus::Rebuilding(reason.to_owned());
        }
        if self.core.options.emit_stderr_progress {
            eprintln!("[gbrain-next-index] rust_index_rebuilding: {reason}");
        }
        if let Some(prev) = slot.take() {
            let _ = prev.join();
        }
        let core = self.core.clone();
        match thread::Builder::new()
            .name("gbrain-bm25-rebuild".into())
            .spawn(move || match core.compact_inner(None, false, None) {
                Ok(_) => {
                    core.counters[3].fetch_add(1, Ordering::Relaxed);
                }
                Err(
                    IndexError::Cancelled
                    | IndexError::Storage(StorageError::KernelPoisoned { .. }),
                ) => {
                    *lm(&core.rebuild_status) = RebuildStatus::Ready;
                }
                Err(e) => {
                    *lm(&core.rebuild_status) =
                        RebuildStatus::FatalCorrupt(format!("index rebuild failed: {e}"));
                }
            }) {
            Ok(h) => *slot = Some(h),
            Err(e) => {
                *lm(&self.core.rebuild_status) =
                    RebuildStatus::FatalCorrupt(format!("rebuild spawn failed: {e}"));
            }
        }
    }
}

impl Drop for LexicalIndex {
    fn drop(&mut self) {
        self.core.shutting_down.store(true, Ordering::Release);
        self.core.cancel_flag.store(true, Ordering::Release);
        *lm(&self.core.bg_notify.0) = true;
        self.core.bg_notify.1.notify_all();
        if let Some(h) = lm(&self.bg_compact).take() {
            let _ = h.join();
        }
        self.wait_for_rebuild();
        self.core.persist_status_best_effort();
    }
}

impl EngineCore {
    fn above_compact_threshold(&self) -> bool {
        let s = lr(&self.snapshot);
        s.pending_index_log_chunks >= self.options.compact_chunk_threshold
            || s.pending_index_log_bytes >= self.options.compact_bytes_threshold
    }
    fn pin_snapshot(&self) -> Res<(ReadTransaction, Arc<SnapshotBundle>)> {
        poison_on_ro_io(&self.storage, self.pin_snapshot_impl())
    }
    fn pin_snapshot_impl(&self) -> Res<(ReadTransaction, Arc<SnapshotBundle>)> {
        if self.read_only || self.storage.is_poisoned() {
            let _ = self.storage.health()?;
        }
        match &*lm(&self.rebuild_status) {
            RebuildStatus::Ready => {}
            RebuildStatus::Rebuilding(m) => return Err(IndexError::rebuilding(m.clone())),
            RebuildStatus::FatalCorrupt(m) => return Err(IndexError::corrupt(m.clone())),
        }
        for _ in 0..MAX_SEQLOCK_RETRIES {
            let (b, rx) = (Arc::clone(&lr(&self.snapshot)), self.ro_db.begin_read()?);
            if read_epoch(&rx)? == b.epoch {
                self.counters[0].fetch_add(1, Ordering::Relaxed);
                return Ok((rx, b));
            }
            thread::yield_now();
        }
        {
            let _pin = lr(&self.publish_lock);
            let (rx, b) = (self.ro_db.begin_read()?, Arc::clone(&lr(&self.snapshot)));
            let ep = read_epoch(&rx)?;
            if ep == b.epoch {
                self.counters[1].fetch_add(1, Ordering::Relaxed);
                return Ok((rx, b));
            }
            if ep < b.epoch {
                return Err(IndexError::corrupt("store epoch moved backward"));
            }
        }
        let (_wg, _pw) = (lm(&self.write_gate), lw(&self.publish_lock));
        self.counters[1].fetch_add(1, Ordering::Relaxed);
        self.sync_locked()
    }
    fn sync_locked(&self) -> Res<(ReadTransaction, Arc<SnapshotBundle>)> {
        poison_on_ro_io(&self.storage, self.sync_locked_impl())
    }
    fn sync_locked_impl(&self) -> Res<(ReadTransaction, Arc<SnapshotBundle>)> {
        let rx = self.ro_db.begin_read()?;
        let (ep, prev) = (read_epoch(&rx)?, Arc::clone(&lr(&self.snapshot)));
        if ep < prev.epoch {
            return Err(IndexError::corrupt("store epoch moved backward"));
        }
        let ro_newer_current = self.read_only
            && (ep > prev.epoch || !prev.micro_segs.is_empty())
            && matches!(
                Bm25Segment::read_current_manifest(&self.dir),
                Ok(Some(ref m)) if m.epoch > prev.base_epoch && m.epoch <= ep
            );
        if ep == prev.epoch && !ro_newer_current {
            return Ok((rx, prev));
        }
        let raw = read_raw_deltas(&rx, prev.epoch)?;
        let base = prev.base_manifest.clone().zip(prev.base_seg.clone());
        let next = if !ro_newer_current && is_contiguous(&raw, prev.epoch, ep) {
            let mut slots: Vec<u32> = raw
                .iter()
                .flat_map(|(e, _)| e.mutations.iter().map(|m| m.dense_slot))
                .collect();
            slots.sort_unstable();
            slots.dedup();
            let (pols, acls) =
                patch_live_acls_and_policies(&rx, &prev.policy_sets, &prev.live_page_acls, &slots)?;
            let added: Vec<_> = hydrate_deltas(&rx, raw, &acls)?
                .into_iter()
                .map(Arc::new)
                .collect();
            let micro = prev.micro_segs.extend_cloned(&added);
            let tombs = BaseTombstoneStats::extend_with_arc(
                &prev.tombstones,
                prev.base_seg.as_deref(),
                &slots,
            )?;
            let ov = Arc::new(prev.micro_overlay.extend_with(&added));
            Arc::new(build_bundle(
                ep,
                base,
                micro,
                ov,
                tombs,
                Arc::new(acls),
                pols,
            ))
        } else {
            let mut cur_rx = rx;
            let mut cur_ep = ep;
            let mut tries = 0_u8;
            let built = loop {
                tries += 1;
                let (pols, acls) = load_live_acls_and_policies(&cur_rx)?;
                match open_current_seg(&self.dir) {
                    Ok(Some((m, seg))) => {
                        let new_ep = seg.header.epoch;
                        if new_ep <= cur_ep {
                            let (deltas, ok) = load_deltas(&cur_rx, new_ep, cur_ep, &acls)?;
                            if ok {
                                let micro = deltas.into_iter().map(Arc::new).collect();
                                break Arc::new(assemble_bundle(
                                    cur_ep,
                                    Some((m, seg)),
                                    micro,
                                    Arc::new(acls),
                                    Arc::new(pols),
                                )?);
                            }
                        }
                    }
                    Ok(None) | Err(IndexError::Rebuilding { .. }) => {}
                    Err(err) => return Err(err),
                }
                if self.read_only && tries < 4 {
                    thread::yield_now();
                    cur_rx = self.ro_db.begin_read()?;
                    cur_ep = read_epoch(&cur_rx)?;
                    continue;
                }
                return Err(IndexError::rebuilding(
                    "INDEX_LOG gap after CURRENT; reload/rebuild required",
                ));
            };
            *lw(&self.snapshot) = Arc::clone(&built);
            return Ok((cur_rx, built));
        };
        *lw(&self.snapshot) = Arc::clone(&next);
        Ok((rx, next))
    }
    fn build_status_snapshot(&self) -> IndexStatusSnapshot {
        let snap = Arc::clone(&lr(&self.snapshot));
        let st = lm(&self.status_state).clone();
        let tiers = snap
            .base_manifest
            .as_ref()
            .map(|m| {
                vec![TierStatus {
                    tier: 2,
                    segments: 1,
                    bytes: m.file_len,
                }]
            })
            .unwrap_or_default();
        let page_count = snap.live_page_acls.live_non_deleted() as u64;
        IndexStatusSnapshot {
            schema_version: INDEX_STATUS_SCHEMA_VERSION,
            engine_kind: default_engine_kind(),
            build_version: default_build_version(),
            store_format: gbrain_next_storage::STORE_FORMAT_VERSION,
            index_format: crate::segment::SEGMENT_VERSION,
            mode: self.options.compaction_mode.as_str().to_owned(),
            checkpoint_lsn: snap.base_epoch,
            durable_lsn: snap.epoch,
            tiers,
            l0_chunks: snap.pending_index_log_chunks,
            pending_bytes: snap.pending_index_log_bytes,
            merge_in_flight: st.merge_in_flight,
            last_merge_ms: st.last_merge_ms,
            last_error: st.last_error,
            failed_compactions: st.failed_compactions,
            open_ms: st.open_ms,
            page_count,
            peak_uds_clients: st.peak_uds_clients,
            uds_rejections_total: st.uds_rejections_total,
            updated_at_us: now_utc_us(),
        }
    }
    fn persist_status_best_effort(&self) {
        if self.read_only {
            return;
        }
        // Serialize snapshot construction + atomic rename so concurrent threads never regress status.
        let _guard = lm(&self.status_persist_lock);
        let status = self.build_status_snapshot();
        let _ = write_index_status_atomic(&self.dir, &status);
    }
    fn record_compact_error(&self, err: &IndexError) {
        if matches!(err, IndexError::Cancelled) {
            lm(&self.status_state).merge_in_flight = false;
            self.persist_status_best_effort();
            return;
        }
        let retryable = is_index_error_retryable(err);
        let code = match err {
            IndexError::Corrupt { .. } => "rust_next_index_corrupt".to_owned(),
            _ => err.code().to_owned(),
        };
        let fix = if retryable {
            Some("gbrain-next doctor --json".to_owned())
        } else {
            Some(format!(
                "gbrain-next index compact --full --brain '{}'",
                self.dir.display()
            ))
        };
        {
            let mut st = lm(&self.status_state);
            st.merge_in_flight = false;
            st.failed_compactions = st.failed_compactions.saturating_add(1);
            st.consecutive_failed_compactions = st.consecutive_failed_compactions.saturating_add(1);
            st.last_error = Some(IndexStatusError {
                code,
                message: crate::error::sanitize(&err.to_string()),
                retryable,
                at_us: now_utc_us(),
                attempts: st.consecutive_failed_compactions,
                fix,
                trace_path: None,
            });
        }
        self.persist_status_best_effort();
    }
    fn compact_inner(
        &self,
        before_publish: Option<Box<dyn FnOnce(u64) + Send>>,
        auto_triggered: bool,
        deadline: Option<Instant>,
    ) -> Res<Option<CompactionReceipt>> {
        let res = poison_on_ro_io(
            &self.storage,
            self.compact_inner_impl(before_publish, auto_triggered, deadline),
        );
        if let Err(ref e) = res {
            self.record_compact_error(e);
        }
        res
    }
    fn compact_inner_impl(
        &self,
        before_publish: Option<Box<dyn FnOnce(u64) + Send>>,
        auto_triggered: bool,
        deadline: Option<Instant>,
    ) -> Res<Option<CompactionReceipt>> {
        if self.read_only {
            return Err(IndexError::Storage(StorageError::ReadOnly {
                message: "cannot compact ReadOnly LexicalIndex".into(),
            }));
        }
        let _cg = if auto_triggered {
            match self.compact_gate.try_lock() {
                Ok(g) => g,
                Err(std::sync::TryLockError::WouldBlock) => return Ok(None),
                Err(std::sync::TryLockError::Poisoned(p)) => p.into_inner(),
            }
        } else {
            lm(&self.compact_gate)
        };
        if self.storage.is_poisoned() {
            let _ = self.storage.health()?;
        }
        if auto_triggered && !self.above_compact_threshold() {
            return Ok(None);
        }
        if self.inject_rebuild_failure.load(Ordering::Acquire) {
            return Err(IndexError::io("injected rebuild failure"));
        }
        let merge_t0 = Instant::now();
        {
            lm(&self.status_state).merge_in_flight = true;
        }
        self.persist_status_best_effort();
        let cancel = Some(Arc::clone(&self.cancel_flag));
        let (cutoff, build) = {
            let rx = self.ro_db.begin_read()?;
            let e_c = read_epoch(&rx)?;
            (
                e_c,
                stream_build_segment(
                    &self.dir,
                    &rx,
                    e_c,
                    self.options.run_budget_bytes,
                    cancel.as_ref(),
                    deadline,
                )?,
            )
        };
        let new_seg = Arc::new(Bm25Segment::open(
            &self.dir.join(&build.manifest.segment_file),
            Some(cutoff),
        )?);
        if let Some(hook) = before_publish {
            hook(cutoff);
        }
        if self.storage.is_poisoned() {
            let _ = self.storage.health()?;
        }
        let (latest_epoch, preserved_micro_epochs, old_file) = {
            let (_wg, _pw) = (lm(&self.write_gate), lw(&self.publish_lock));
            let pub_t0 = Instant::now();
            let prev = Arc::clone(&lr(&self.snapshot));
            let old = prev.base_manifest.as_ref().map(|m| m.segment_file.clone());
            let rx = self.ro_db.begin_read()?;
            let latest = read_epoch(&rx)?;
            if latest < cutoff {
                return Err(IndexError::rebuilding(
                    "store epoch behind compaction cutoff",
                ));
            }
            let can_reuse_prev = prev.epoch >= cutoff
                && prev.epoch <= latest
                && micro_covers_range(&prev.micro_segs, cutoff, prev.epoch);
            let (next, preserved) = if can_reuse_prev {
                let raw_tail = if latest > prev.epoch {
                    read_raw_deltas(&rx, prev.epoch)?
                } else {
                    Vec::new()
                };
                if is_contiguous(&raw_tail, prev.epoch, latest) {
                    let (pols, acls) = if raw_tail.is_empty() {
                        (
                            Arc::clone(&prev.policy_sets),
                            Arc::clone(&prev.live_page_acls),
                        )
                    } else {
                        let mut tail_slots: Vec<u32> = raw_tail
                            .iter()
                            .flat_map(|(e, _)| e.mutations.iter().map(|m| m.dense_slot))
                            .collect();
                        tail_slots.sort_unstable();
                        tail_slots.dedup();
                        let (p, a) = patch_live_acls_and_policies(
                            &rx,
                            &prev.policy_sets,
                            &prev.live_page_acls,
                            &tail_slots,
                        )?;
                        (p, Arc::new(a))
                    };
                    let mut retained: Vec<Arc<EpochMicroDelta>> = prev
                        .micro_segs
                        .iter()
                        .filter(|m| m.epoch > cutoff)
                        .cloned()
                        .collect();
                    if !raw_tail.is_empty() {
                        retained.extend(
                            hydrate_deltas(&rx, raw_tail, &acls)?
                                .into_iter()
                                .map(Arc::new),
                        );
                    }
                    let preserved: Vec<u64> = retained.iter().map(|m| m.epoch).collect();
                    let next = assemble_compacted_bundle(
                        latest,
                        Some((build.manifest.clone(), new_seg)),
                        retained,
                        acls,
                        pols,
                    )?;
                    (next, preserved)
                } else {
                    let (pols, acls) = load_live_acls_and_policies(&rx)?;
                    let (raw_ret, ok) = load_deltas(&rx, cutoff, latest, &acls)?;
                    if !ok {
                        return Err(IndexError::rebuilding(
                            "INDEX_LOG gap after compaction cutoff",
                        ));
                    }
                    let retained: Vec<_> = raw_ret.into_iter().map(Arc::new).collect();
                    let preserved: Vec<u64> = retained.iter().map(|m| m.epoch).collect();
                    let next = assemble_compacted_bundle(
                        latest,
                        Some((build.manifest.clone(), new_seg)),
                        retained,
                        Arc::new(acls),
                        Arc::new(pols),
                    )?;
                    (next, preserved)
                }
            } else {
                let (pols, acls) = load_live_acls_and_policies(&rx)?;
                let (raw_ret, ok) = load_deltas(&rx, cutoff, latest, &acls)?;
                if !ok {
                    return Err(IndexError::rebuilding(
                        "INDEX_LOG gap after compaction cutoff",
                    ));
                }
                let retained: Vec<_> = raw_ret.into_iter().map(Arc::new).collect();
                let preserved: Vec<u64> = retained.iter().map(|m| m.epoch).collect();
                let next = assemble_compacted_bundle(
                    latest,
                    Some((build.manifest.clone(), new_seg)),
                    retained,
                    Arc::new(acls),
                    Arc::new(pols),
                )?;
                (next, preserved)
            };
            *lw(&self.snapshot) = Arc::new(next);
            let hold_us = u64::try_from(pub_t0.elapsed().as_micros()).unwrap_or(u64::MAX);
            self.last_publish_lock_us.store(hold_us, Ordering::Relaxed);
            self.max_publish_lock_us
                .fetch_max(hold_us, Ordering::Relaxed);
            (latest, preserved, old)
        };
        let pruned_index_log_entries = self.storage.prune_index_log_up_to(cutoff)?;
        *lm(&self.rebuild_status) = RebuildStatus::Ready;
        self.failed_compact_chunks.store(0, Ordering::Release);
        self.failed_compact_bytes.store(0, Ordering::Release);
        self.bg_non_retryable_paused.store(false, Ordering::Release);
        if old_file
            .as_deref()
            .is_some_and(|o| o != build.manifest.segment_file)
        {
            let _ = fs::remove_file(self.dir.join(old_file.unwrap()));
        }
        self.counters[2].fetch_add(1, Ordering::Relaxed);
        let merge_ms = u64::try_from(merge_t0.elapsed().as_millis()).unwrap_or(u64::MAX);
        {
            let mut st = lm(&self.status_state);
            st.merge_in_flight = false;
            st.last_merge_ms = Some(merge_ms);
            st.last_error = None;
            st.consecutive_failed_compactions = 0;
        }
        self.persist_status_best_effort();
        Ok(Some(CompactionReceipt {
            cutoff_epoch: cutoff,
            latest_epoch,
            pruned_index_log_entries,
            preserved_micro_epochs,
            build,
        }))
    }
}
fn open_current_seg(dir: &Path) -> Res<BasePair> {
    let Some(m) = Bm25Segment::read_current_manifest(dir)? else {
        return Ok(None);
    };
    let seg = Bm25Segment::open(&dir.join(&m.segment_file), Some(m.epoch))?;
    if seg.header.file_len != m.file_len {
        return Err(IndexError::rebuilding("seg length mismatch"));
    }
    Ok(Some((m, Arc::new(seg))))
}
fn micro_covers_range(
    micro: &PersistentChunkedVec<Arc<EpochMicroDelta>>,
    after_ep: u64,
    target_ep: u64,
) -> bool {
    if target_ep <= after_ep {
        return true;
    }
    let expected_count = target_ep - after_ep;
    let mut expected_ep = after_ep + 1;
    let mut seen = 0_u64;
    for m in micro.iter() {
        if m.epoch <= after_ep {
            continue;
        }
        if m.epoch != expected_ep {
            return false;
        }
        expected_ep += 1;
        seen += 1;
    }
    seen == expected_count
}
fn build_bundle(
    epoch: u64,
    base: BasePair,
    micro_segs: PersistentChunkedVec<Arc<EpochMicroDelta>>,
    micro_overlay: Arc<MicroOverlay>,
    tombstones: Arc<BaseTombstoneStats>,
    live_page_acls: Arc<LivePageMap>,
    policy_sets: Arc<HashMap<AclRef, PolicyKey>>,
) -> SnapshotBundle {
    let (base_manifest, base_seg) = base.map_or((None, None), |(m, s)| (Some(m), Some(s)));
    SnapshotBundle {
        epoch,
        base_epoch: base_seg.as_ref().map_or(0, |s| s.header.epoch),
        base_seg,
        base_manifest,
        pending_index_log_chunks: micro_segs.iter().map(|m| m.chunk_count).sum(),
        pending_index_log_bytes: micro_segs.iter().map(|m| m.approx_log_bytes).sum(),
        micro_segs,
        micro_overlay,
        tombstones,
        live_page_acls,
        policy_sets,
    }
}
fn assemble_compacted_bundle(
    epoch: u64,
    base: BasePair,
    micro: Vec<Arc<EpochMicroDelta>>,
    acls: Arc<LivePageMap>,
    pols: Arc<HashMap<AclRef, PolicyKey>>,
) -> Res<SnapshotBundle> {
    // Base segment was built strictly at cutoff excluding deleted rows; only post-cutoff mutations can tombstone it.
    let tomb: HashSet<u32> = micro
        .iter()
        .flat_map(|m| m.mutated_slots.iter().copied())
        .collect();
    let ts = Arc::new(BaseTombstoneStats::compute(
        base.as_ref().map(|(_, s)| s.as_ref()),
        tomb,
    )?);
    let ov = Arc::new(MicroOverlay::from_deltas(&micro));
    Ok(build_bundle(
        epoch,
        base,
        PersistentChunkedVec::from_vec(micro),
        ov,
        ts,
        acls,
        pols,
    ))
}
fn assemble_bundle(
    epoch: u64,
    base: BasePair,
    micro: Vec<Arc<EpochMicroDelta>>,
    acls: Arc<LivePageMap>,
    pols: Arc<HashMap<AclRef, PolicyKey>>,
) -> Res<SnapshotBundle> {
    let tomb: HashSet<u32> = micro
        .iter()
        .flat_map(|m| m.mutated_slots.iter().copied())
        .chain(acls.iter().filter(|(_, m)| m.deleted).map(|(&s, _)| s))
        .collect();
    let ts = Arc::new(BaseTombstoneStats::compute(
        base.as_ref().map(|(_, s)| s.as_ref()),
        tomb,
    )?);
    let ov = Arc::new(MicroOverlay::from_deltas(&micro));
    Ok(build_bundle(
        epoch,
        base,
        PersistentChunkedVec::from_vec(micro),
        ov,
        ts,
        acls,
        pols,
    ))
}
fn read_epoch(rx: &ReadTransaction) -> Res<u64> {
    let tbl = rx.open_table(META_SCHEMA)?;
    let Some(g) = tbl.get("counters")? else {
        return Ok(0);
    };
    serde_json::from_slice::<serde_json::Value>(g.value())
        .ok()
        .and_then(|v| v.get("epoch")?.as_u64())
        .ok_or_else(|| IndexError::corrupt("corrupt META_SCHEMA counters"))
}
fn read_raw_deltas(rx: &ReadTransaction, after_ep: u64) -> Res<Vec<(IndexLogEntry, u64)>> {
    let mut out = Vec::new();
    for item in rx
        .open_table(INDEX_LOG)?
        .range(after_ep.saturating_add(1)..)?
    {
        let raw = item?.1.value().to_vec();
        out.push((IndexLogEntry::decode(&raw)?, raw.len() as u64));
    }
    Ok(out)
}
fn is_contiguous(entries: &[(IndexLogEntry, u64)], after_ep: u64, target_ep: u64) -> bool {
    entries.len() as u64 == target_ep.saturating_sub(after_ep)
        && entries
            .iter()
            .enumerate()
            .all(|(i, (e, _))| e.epoch == after_ep + 1 + i as u64)
}
fn hydrate_deltas(
    rx: &ReadTransaction,
    entries: Vec<(IndexLogEntry, u64)>,
    live: &LivePageMap,
) -> Res<Vec<EpochMicroDelta>> {
    let (ch_t, bod_t, mut out) = (
        rx.open_table(CHUNKS)?,
        rx.open_table(PAGE_BODIES)?,
        Vec::with_capacity(entries.len()),
    );
    for (entry, approx_log_bytes) in entries {
        let mut last_idx: HashMap<u32, usize> = HashMap::with_capacity(entry.mutations.len());
        let mut mutated_slots = Vec::with_capacity(entry.mutations.len());
        for (i, m) in entry.mutations.iter().enumerate() {
            if last_idx.insert(m.dense_slot, i).is_none() {
                mutated_slots.push(m.dense_slot);
            }
        }
        let (mut upserted_pages, mut chunk_count) = (Vec::new(), 0_u64);
        for (i, m) in entry.mutations.into_iter().enumerate() {
            if last_idx.get(&m.dense_slot) != Some(&i) {
                continue;
            }
            let Some(meta) = (m.kind == IndexLogOpKind::UpsertPage)
                .then(|| live.get(&m.dense_slot).filter(|x| !x.deleted))
                .flatten()
            else {
                continue;
            };
            let Some(bg) = bod_t.get(m.dense_slot)? else {
                continue;
            };
            let mut chunks = Vec::with_capacity(m.chunk_ids.len());
            for cid in m.chunk_ids {
                if let Some(cg) = ch_t.get(cid.get())? {
                    let cr = ChunkRow::decode(cg.value())?;
                    if cr.dense_slot == m.dense_slot {
                        chunks.push((
                            cid.get(),
                            hydrate_body_range(bg.value(), cr.byte_start, cr.byte_end)?.0,
                        ));
                        chunk_count += 1;
                    }
                }
            }
            upserted_pages.push(EpochPageDelta {
                dense_slot: m.dense_slot,
                is_public_world: meta.is_public_world,
                title: meta.title.as_str().to_owned(),
                chunks,
            });
        }
        let micro_shard = (!upserted_pages.is_empty())
            .then(|| Arc::new(MicroShard::from_pages(entry.epoch, &upserted_pages)));
        out.push(EpochMicroDelta {
            epoch: entry.epoch,
            mutated_slots,
            upserted_pages,
            approx_log_bytes,
            chunk_count,
            micro_shard,
        });
    }
    Ok(out)
}
fn load_deltas(
    rx: &ReadTransaction,
    after_ep: u64,
    target_ep: u64,
    live: &LivePageMap,
) -> Res<(Vec<EpochMicroDelta>, bool)> {
    let raw = read_raw_deltas(rx, after_ep)?;
    let ok = is_contiguous(&raw, after_ep, target_ep);
    Ok((hydrate_deltas(rx, raw, live)?, ok))
}
fn stream_build_segment(
    dir: &Path,
    rx: &ReadTransaction,
    cutoff: u64,
    run_budget_bytes: usize,
    cancel: Option<&Arc<AtomicBool>>,
    deadline: Option<Instant>,
) -> Res<SegmentBuildReceipt> {
    let check_cancel = || -> Res<()> {
        if cancel.as_ref().is_some_and(|f| f.load(Ordering::Acquire))
            || deadline.is_some_and(|d| Instant::now() >= d)
        {
            return Err(IndexError::Cancelled);
        }
        Ok(())
    };
    check_cancel()?;
    let mut b = SegmentBuilder::new(dir, SegmentBuildOptions { run_budget_bytes })?
        .with_cancel(cancel.cloned(), deadline);
    let (mut pub_pols, mut live) = (HashSet::new(), HashMap::new());
    for item in rx.open_table(POLICY_SETS)?.iter()? {
        let (k, v) = item?;
        if is_policy_public_world(&PolicyKey::decode(v.value())?) {
            pub_pols.insert(AclRef(k.value()));
        }
    }
    for (pi, item) in rx.open_table(PAGE_META)?.iter()?.enumerate() {
        if pi.trailing_zeros() >= 6 {
            check_cancel()?;
        }
        let row = PageMetaRow::decode(item?.1.value())?;
        if row.deleted_at_us.is_none() {
            let ip = pub_pols.contains(&row.acl_ref);
            live.insert(row.dense_slot, ip);
            let _ = b.add_title(row.dense_slot, ip, row.title.as_str())?;
        }
    }
    let (bod_t, mut cached) = (rx.open_table(PAGE_BODIES)?, None::<(u32, Vec<u8>)>);
    for (ci, item) in rx.open_table(CHUNKS)?.iter()?.enumerate() {
        if ci.trailing_zeros() >= 6 {
            check_cancel()?;
        }
        let (k, v) = item?;
        let cr = ChunkRow::decode(v.value())?;
        let Some(&ip) = live.get(&cr.dense_slot) else {
            continue;
        };
        if cached.as_ref().is_none_or(|(s, _)| *s != cr.dense_slot) {
            let Some(bg) = bod_t.get(cr.dense_slot)? else {
                continue;
            };
            cached = Some((cr.dense_slot, bg.value().to_vec()));
        }
        let txt =
            hydrate_body_range(&cached.as_ref().expect("set").1, cr.byte_start, cr.byte_end)?.0;
        let _ = b.add_chunk(k.value(), cr.dense_slot, ip, &txt)?;
    }
    b.finish(cutoff, true)
}

/// Returns the path to the active `CURRENT` manifest inside `dir`.
pub fn current_manifest_path(dir: &Path) -> PathBuf {
    dir.join(CURRENT_MANIFEST_FILE)
}
