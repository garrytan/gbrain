#![forbid(unsafe_code)]

use gbrain_bm25::{
    Bm25ChunkInput, Bm25Hit, Bm25SearchOptions, Bm25SearchStats, CompactionMode, TieredBm25Engine,
};
use gbrain_contract::{
    ConsistentSnapshot, DowngradeToV1Receipt, LinkKind, Lsn, PackedEdgeDelta,
    PredicateState, StructuredAssertionRecord, TwoAxisCompletenessHeader, WalChunkPayload, WalOp,
    WriteRequestReceiptV2,
};
use gbrain_meta_graph::{
    AclPolicyRule, CsrEdge, DemandMetaStore, DemandRoaringIndex, EMB_EMPTY, EMB_NULL, EMB_PENDING,
    EMB_QUARANTINED, EMB_READY, FactStore, FLAG_DELETED, FLAG_MEMBER_PAGE,
    FLAG_OVERSIZED, FLAG_PUBLIC_WORLD, FLAG_QUARANTINED, MetaBuildEntry, PackedCsrGraph,
    PageChunkRange, PageView, Policy5AclCache, RoaringBuildInput, fact_fingerprint_v1,
    fact_fingerprint_v2,
};
use gbrain_vector::{
    DIM, Fp16DirEntry, IvfPqBuildConfig, VectorEngine, VectorSearchOptions,
    encode_f32_slice_to_fp16,
};
use crate::v355_state::{V355MutationOp, V355StateStore};
use gbrain_contract::DurableFs;
use gbrain_wal::{CommitReceipt, OsDurableFs, WalConfig, WalEngine, WalError};
use roaring::RoaringBitmap;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

const PENDING_PURGES_FILE: &str = "pending_purges.json";

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
struct PendingPurges {
    #[serde(default)]
    page_slots: Vec<u32>,
    #[serde(default)]
    scrub_up_to_lsn: u64,
}

fn load_pending_purges(root: &Path) -> io::Result<PendingPurges> {
    let p = root.join(PENDING_PURGES_FILE);
    if !p.exists() {
        return Ok(PendingPurges::default());
    }
    let raw = std::fs::read(&p)?;
    serde_json::from_slice(&raw).map_err(|e| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            format!("corrupt {PENDING_PURGES_FILE}: {e}"),
        )
    })
}

fn save_pending_purges(fs: &dyn DurableFs, pp: &PendingPurges) -> io::Result<()> {
    let raw = serde_json::to_vec(pp).map_err(|e| io::Error::other(e.to_string()))?;
    fs.write_atomic_0600(Path::new(PENDING_PURGES_FILE), &raw)
}

fn clear_pending_purges(root: &Path, fs: &dyn DurableFs) -> io::Result<()> {
    let p = root.join(PENDING_PURGES_FILE);
    if p.exists() {
        std::fs::remove_file(&p)?;
        fs.sync_dir(Path::new(""))?;
    }
    Ok(())
}

pub fn now_us() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_micros() as i64)
        .unwrap_or(0)
}

#[derive(Debug, Clone)]
pub struct EngineOpenConfig {
    pub wal: WalConfig,
    pub fp16_cache_mb: usize,
    pub ivf_part_cache_mb: usize,
    pub compaction_mode: CompactionMode,
    pub auto_l0_flush_chunks: usize,
}

impl Default for EngineOpenConfig {
    fn default() -> Self {
        Self {
            wal: WalConfig::default(),
            fp16_cache_mb: 48,
            ivf_part_cache_mb: 48,
            compaction_mode: CompactionMode::Background,
            auto_l0_flush_chunks: 1_000,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QueryMode {
    Hybrid,
    Vector,
    Lexical,
}

/// Calibrated vector-weighted RRF fusion parameters + score-gated NULL-vector rescue lane.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct RrfCalibration {
    pub w_vec: f64,
    pub k_vec: f64,
    pub w_lex: f64,
    pub k_lex: f64,
    pub w_graph: f64,
    /// Minimum normalized ratio to top BM25 score for a NULL-vector chunk to enter rescue lane.
    pub null_rescue_ratio: f64,
    /// Minimum raw BM25 score for a NULL-vector chunk to enter rescue lane.
    pub null_rescue_min_bm25: f64,
    /// Max NULL-vector rescue slots guaranteed at bottom of top-K when vector hits dominate.
    pub null_rescue_max_slots: usize,
}

impl Default for RrfCalibration {
    fn default() -> Self {
        Self {
            w_vec: 1.0,
            k_vec: 20.0,
            w_lex: 0.22,
            k_lex: 60.0,
            w_graph: 0.008,
            null_rescue_ratio: 1.0,
            null_rescue_min_bm25: 1.5,
            null_rescue_max_slots: 2,
        }
    }
}

#[derive(Debug, Clone)]
pub struct QueryRequest {
    pub text: Option<String>,
    pub vector: Option<[f32; DIM]>,
    pub mode: QueryMode,
    pub top_k: usize,
    pub caller_id: Option<String>,
    pub page_type: Option<String>,
    pub type_id: Option<u32>,
    pub source_id: Option<u32>,
    pub tag_id: Option<u32>,
    pub public_world_idf: bool,
    pub use_graph_boost: bool,
    pub parallel_hybrid: bool,
    pub rrf: RrfCalibration,
    pub nprobe_override: Option<usize>,
    pub rerank_k_override: Option<usize>,
    pub max_scan_threads_override: Option<usize>,
}

impl Default for QueryRequest {
    fn default() -> Self {
        Self {
            text: None,
            vector: None,
            mode: QueryMode::Hybrid,
            top_k: 10,
            caller_id: None,
            page_type: None,
            type_id: None,
            source_id: None,
            tag_id: None,
            public_world_idf: false,
            use_graph_boost: true,
            parallel_hybrid: true,
            rrf: RrfCalibration::default(),
            nprobe_override: None,
            rerank_k_override: None,
            max_scan_threads_override: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FusedHit {
    pub dense_slot: u32,
    pub chunk_id: u64,
    pub score: f64,
    pub vec_rank: Option<usize>,
    pub lex_rank: Option<usize>,
    pub vec_cosine: Option<f64>,
    pub bm25_score: Option<f64>,
    pub from_null_vector_rescue: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct QueryTimingBreakdown {
    pub roaring_prefilter_ms: f64,
    pub bm25_ms: f64,
    pub ivfpq_ms: f64,
    pub fp16_rerank_ms: f64,
    pub vector_total_ms: f64,
    pub csr_1hop_ms: f64,
    pub rrf_merge_ms: f64,
    pub total_ms: f64,
}

#[derive(Debug, Clone)]
pub struct QueryResponse {
    pub hits: Vec<FusedHit>,
    pub snapshot_lsn: Lsn,
    pub used_exact_vector_fallback: bool,
    pub clusters_probed: usize,
    pub bm25_stats: Bm25SearchStats,
    pub fp16_preads_delta: u64,
    pub timing: QueryTimingBreakdown,
}

#[derive(Debug, Clone)]
pub struct PutPageInput {
    pub dense_slot: Option<u32>,
    pub page_id: Option<u64>,
    pub source_id: String,
    pub slug: String,
    pub title: String,
    pub page_type: String,
    pub body: String,
    pub acl_ref: u32,
    pub is_public_world: bool,
    pub member_owner_id: Option<String>,
    #[allow(clippy::type_complexity)]
    pub chunks: Vec<(u64, u16, u8, String, Option<Vec<u8>>)>,
    pub edge_deltas: Vec<PackedEdgeDelta>,
    pub request_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct BulkBuildPage {
    pub dense_slot: u32,
    pub page_id: u64,
    pub slug: String,
    pub title: String,
    pub body: String,
    pub type_id: u16,
    pub source_id: u16,
    pub acl_ref: u32,
    pub is_public_world: bool,
    pub is_deleted: bool,
    pub is_quarantined: bool,
    pub is_oversized: bool,
    pub tags: Vec<u32>,
    pub chunks: Vec<BulkBuildChunk>,
}

#[derive(Debug, Clone)]
pub struct BulkBuildChunk {
    pub chunk_id: u64,
    pub section_id: u16,
    pub emb_state: u8,
    pub text: String,
    /// Optional 2048-byte IEEE-754 FP16 unit-L2 vector.
    pub fp16_vec: Option<Vec<u8>>,
}

/// ONE single integrated Stage 1 engine combining:
/// - 3A Preallocated Single-LSN WAL + Group Commit + Format V2 Fence
/// - 1A Demand-Paged 64B FixedPageMeta + Roaring Bitmaps + Policy-5 ACL Cache + Packed CSR (`LinkKind::Supersedes = 4`) + B-privacy Facts
/// - 2A Tiered Immutable LSM BM25 (`GBBM2503`) + Length-Ordered Block-Max WAND + Rare Pushdown
/// - 1B Partitioned Residual IVF-PQ (`M=128`) + L0 Vector Buffer + Non-Resident FP16 Rerank + Deterministic Exact `<10k` Fallback
pub struct IntegratedEngine {
    pub root: PathBuf,
    pub cfg: EngineOpenConfig,
    pub wal: Arc<WalEngine>,
    pub meta: Arc<DemandMetaStore>,
    pub roaring: Arc<DemandRoaringIndex>,
    pub acl: Arc<Policy5AclCache>,
    pub csr: Arc<PackedCsrGraph>,
    pub facts: Arc<FactStore>,
    pub bm25: Arc<TieredBm25Engine>,
    pub vector: Arc<VectorEngine>,
    pub v355: Arc<V355StateStore>,
    v355_write_lock: Mutex<()>,
    next_page_id: AtomicU64,
    next_chunk_id: AtomicU64,
    purged_slots: RwLock<HashSet<u32>>,
    torn_tail_fenced: bool,
    pending_purges_unscrubbed: bool,
    /// Serializes competing explicit & background compact_and_checkpoint() calls so shared .tmp files never race (H2).
    checkpoint_lock: Mutex<()>,
    /// Exclusive OS filesystem lock (`store.lock`) retained for writable engine instances so
    /// two independent processes never commit conflicting WAL frames to the same directory.
    _owner_lock: Option<std::fs::File>,
    /// Serializes WAL commit order with derived-view publication across concurrent writers so
    /// derived views never apply an older LSN over a newer committed LSN.
    write_apply_lock: Mutex<()>,
    /// Shared lock taken by normal writes & checkpoints; exclusive lock taken only by irreversible physical purge + WAL scrub.
    purge_lock: RwLock<()>,
    /// Tracks in-flight mutators between WAL commit and derived-view apply so checkpoints never advance past unapplied writes.
    in_flight_writes: Mutex<HashMap<u64, u64>>,
    next_write_ticket: AtomicU64,
    active_hybrid: AtomicUsize,
}

impl Drop for IntegratedEngine {
    fn drop(&mut self) {
        if let Some(ref lock_file) = self._owner_lock {
            let _ = rustix::fs::flock(lock_file, rustix::fs::FlockOperation::Unlock);
        }
    }
}

struct ActiveHybridGuard<'a>(&'a AtomicUsize);
impl Drop for ActiveHybridGuard<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

struct WriteFlightGuard<'a> {
    engine: &'a IntegratedEngine,
    ticket: u64,
}

impl Drop for WriteFlightGuard<'_> {
    fn drop(&mut self) {
        self.engine.in_flight_writes.lock().unwrap().remove(&self.ticket);
    }
}

impl IntegratedEngine {
    fn begin_write_flight(&self) -> WriteFlightGuard<'_> {
        let ticket = self.next_write_ticket.fetch_add(1, Ordering::Relaxed);
        let floor_lsn = self.wal.durable_lsn().get();
        self.in_flight_writes
            .lock()
            .unwrap()
            .insert(ticket, floor_lsn);
        WriteFlightGuard {
            engine: self,
            ticket,
        }
    }

    /// Returns the highest LSN guaranteed to be already applied to ALL in-memory derived views.
    fn safe_applied_lsn(&self) -> Lsn {
        let guard = self.in_flight_writes.lock().unwrap();
        if let Some(&min_floor) = guard.values().min() {
            Lsn(min_floor)
        } else {
            self.wal.durable_lsn()
        }
    }

    /// Opens an existing v2 integrated store (or initializes an empty one) and replays
    /// any uncheckpointed WAL tail ops cleanly across all derived views!
    pub fn open_or_create(root: impl AsRef<Path>, cfg: EngineOpenConfig) -> Result<Arc<Self>, WalError> {
        let root = root.as_ref().to_path_buf();
        let owner_lock = if !cfg.wal.read_only {
            std::fs::create_dir_all(&root)?;
            let lock_path = root.join("store.lock");
            let lock_file = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .open(&lock_path)?;
            rustix::fs::flock(&lock_file, rustix::fs::FlockOperation::NonBlockingLockExclusive)
                .map_err(|e| {
                    WalError::Io(format!(
                        "store_lock_busy ({}): exclusive writer lock already held ({e})",
                        root.display()
                    ))
                })?;
            Some(lock_file)
        } else {
            None
        };
        let fs = Arc::new(OsDurableFs::new(&root)?);
        let store_uuid = derive_uuid(&root);
        let (wal, recovered) = WalEngine::open_or_create(fs, cfg.wal.clone(), store_uuid)?;

        let meta = Arc::new(DemandMetaStore::open_or_empty(&root)?);
        let roaring = Arc::new(DemandRoaringIndex::open_or_empty(&root)?);
        let acl = Arc::new(Policy5AclCache::open_or_empty(&root)?);
        let (acl_pe, acl_ge) = acl.epochs();
        wal.ensure_min_epochs(acl_pe, acl_ge);
        let csr = Arc::new(PackedCsrGraph::open_or_empty(&root)?);
        let facts = Arc::new(FactStore::open_or_empty(&root)?);
        let bm25 = TieredBm25Engine::open_or_empty(&root)?;
        let vector = VectorEngine::open_or_empty(&root, cfg.fp16_cache_mb, cfg.ivf_part_cache_mb)?;
        let v355 = Arc::new(V355StateStore::open_or_empty(&root)?);
        let v355_cp_lsn = v355.checkpoint_lsn();

        let mut pending_purges = load_pending_purges(&root)?;
        let mut max_page_id = u64::from(meta.slot_count()) + 1;
        let mut max_chunk_id = u64::from(vector.fp16.num_vectors()) + 1;

        // Replay strictly post-checkpoint WAL ops across ALL derived views for 100% crash recovery!
        for (op_lsn, op) in &recovered.recovered_ops {
            if let WalOp::V355Mutation {
                request_id,
                payload_json,
            } = op
            {
                // G4-H2: Fail-closed propagation on corrupted, truncated, or malformed JSON payload.
                let mut_op: V355MutationOp = serde_json::from_str(payload_json).map_err(|e| {
                    WalError::InvalidOp(format!(
                        "corrupt V355Mutation JSON payload at LSN {}: {e}",
                        op_lsn.get()
                    ))
                })?;
                let is_v355_purge = matches!(
                    mut_op,
                    V355MutationOp::PurgePage { .. } | V355MutationOp::PurgeFact { .. }
                );
                if op_lsn.get() > v355_cp_lsn {
                    v355.apply_committed(mut_op, op_lsn.get(), request_id.as_deref());
                }
                if is_v355_purge {
                    pending_purges.scrub_up_to_lsn =
                        pending_purges.scrub_up_to_lsn.max(op_lsn.get());
                }
                continue;
            }
            match op {
                WalOp::PutPage {
                    page_id, chunks, ..
                } => {
                    max_page_id = max_page_id.max(*page_id + 1);
                    for c in chunks {
                        max_chunk_id = max_chunk_id.max(c.chunk_id + 1);
                    }
                }
                WalOp::UpsertVectorChunk { chunk_id, .. } => {
                    max_chunk_id = max_chunk_id.max(*chunk_id + 1);
                }
                _ => {}
            }
            if *op_lsn <= recovered.checkpoint_lsn {
                continue;
            }
            match op {
                WalOp::PutPage {
                    dense_slot,
                    source_id,
                    page_type,
                    is_public_world,
                    chunks,
                    edge_deltas,
                    ..
                } => {
                    meta.apply_wal_op(op);
                    let tid = meta.lookup_type_id(page_type);
                    let sid = meta.lookup_source_id(source_id);
                    roaring.apply_wal_op(op, tid, sid);
                    acl.apply_wal_op(op);
                    csr.apply_deltas(edge_deltas);
                    let bm_chunks: Vec<(u64, u16, u8, String)> = chunks
                        .iter()
                        .map(|c| (c.chunk_id, c.section_id, c.emb_state, c.text.clone()))
                        .collect();
                    bm25.apply_put_page(*dense_slot, *op_lsn, *is_public_world, bm_chunks);
                    vector.remove_slot_l0(*dense_slot);
                }
                WalOp::DeletePage { dense_slot, .. } => {
                    meta.apply_wal_op(op);
                    roaring.apply_wal_op(op, None, None);
                    acl.apply_wal_op(op);
                    bm25.apply_delete_or_purge_page(*dense_slot, *op_lsn);
                    vector.remove_slot_l0(*dense_slot);
                }
                WalOp::PurgePage { dense_slot, .. } => {
                    let origin = meta.slug_and_source_for_slot(*dense_slot).ok().flatten();
                    meta.apply_wal_op(op);
                    roaring.apply_wal_op(op, None, None);
                    acl.apply_wal_op(op);
                    csr.mark_slot_purged(*dense_slot);
                    facts.purge_page_by_slot_or_slug(
                        *dense_slot,
                        origin.as_ref().map(|(s, _)| s.as_str()),
                        origin.as_ref().map(|(_, sl)| sl.as_str()),
                    );
                    bm25.apply_delete_or_purge_page(*dense_slot, *op_lsn);
                    vector.remove_slot_l0(*dense_slot);
                    if !pending_purges.page_slots.contains(dense_slot) {
                        pending_purges.page_slots.push(*dense_slot);
                    }
                    pending_purges.scrub_up_to_lsn =
                        pending_purges.scrub_up_to_lsn.max(op_lsn.get());
                }
                WalOp::UpdatePolicy {
                    acl_ref,
                    is_public_world,
                    affected_slots,
                    ..
                } => {
                    let existing_for_acl = if *acl_ref == 0 && *is_public_world {
                        roaring::RoaringBitmap::new()
                    } else {
                        roaring.by_acl(*acl_ref).unwrap_or_default()
                    };
                    meta.apply_wal_op(op);
                    if *acl_ref == 0 && *is_public_world {
                        if !affected_slots.is_empty() {
                            meta.apply_policy_visibility_to_slots(
                                *acl_ref,
                                *is_public_world,
                                affected_slots.iter().copied(),
                            );
                        }
                    } else if !existing_for_acl.is_empty() && existing_for_acl.len() <= 65_536 {
                        meta.apply_policy_visibility_to_slots(
                            *acl_ref,
                            *is_public_world,
                            existing_for_acl.iter(),
                        );
                    }
                    roaring.apply_wal_op(op, None, None);
                    acl.apply_wal_op(op);
                }
                WalOp::RevokeGrant { .. } => {
                    meta.apply_wal_op(op);
                    roaring.apply_wal_op(op, None, None);
                    acl.apply_wal_op(op);
                }
                WalOp::GrantPrincipal { .. } => {
                    acl.apply_wal_op(op);
                }
                WalOp::MutateEdgesPacked { deltas, .. } => {
                    csr.apply_deltas(deltas);
                }
                WalOp::UpsertVectorChunk {
                    chunk_id,
                    dense_slot,
                    vector_space_id,
                    vector_bytes,
                } => {
                    let _ = vector.upsert_l0_vector(
                        *chunk_id,
                        *dense_slot,
                        if vector_bytes.is_some() { EMB_READY } else { EMB_NULL },
                        *vector_space_id,
                        *op_lsn,
                        vector_bytes.clone(),
                    );
                }
                WalOp::AssertStructuredFact { .. } | WalOp::WithdrawFact { .. } => {
                    facts.apply_wal_op(op);
                }
                WalOp::PurgeFact { .. } => {
                    facts.apply_wal_op(op);
                    pending_purges.scrub_up_to_lsn =
                        pending_purges.scrub_up_to_lsn.max(op_lsn.get());
                }
                _ => {}
            }
        }

        let mut initial_purged_slots: HashSet<u32> = HashSet::new();
        for &slot in &pending_purges.page_slots {
            initial_purged_slots.insert(slot);
        }
        let torn_tail_fenced = recovered.torn_tail_fenced;
        let has_pending_purges =
            !pending_purges.page_slots.is_empty() || pending_purges.scrub_up_to_lsn > 0;
        let pending_purges_unscrubbed = cfg.wal.read_only && has_pending_purges;

        // Complete any interrupted physical purge before accepting new traffic so crashed purges
        // NEVER leave surviving plaintext canary bytes in disk files or WAL segments!
        if !cfg.wal.read_only && has_pending_purges {
            let scrub_lsn = Lsn(pending_purges
                .scrub_up_to_lsn
                .max(wal.durable_lsn().get()));
            let _ = meta.checkpoint_flush(wal.fs().as_ref())?;
            for &slot in &pending_purges.page_slots {
                meta.physical_purge_slot(slot)?;
                csr.mark_slot_purged(slot);
                facts.purge_page_by_slot_or_slug(slot, None, None);
            }
            roaring.persist_acl_and_live_updates()?;
            let (pe, ge) = wal.epochs();
            acl.persist(pe, ge)?;
            if !pending_purges.page_slots.is_empty() {
                csr.compact_contraction(meta.slot_count())?;
            } else {
                csr.persist_deltas()?;
            }
            facts.persist()?;
            bm25.flush_and_compact_uncancellable(
                !pending_purges.page_slots.is_empty(),
                &initial_purged_slots,
            )?;
            for &slot in &pending_purges.page_slots {
                vector.physical_purge_slot(slot)?;
            }
            vector.persist_l0()?;
            v355.persist(scrub_lsn.get())?;
            v355.mark_wal_scrubbed(scrub_lsn.get())?;
            wal.fs().sync_dir(Path::new(""))?;
            wal.physical_scrub_wal(scrub_lsn)?;
            acl.invalidate_cache();
            clear_pending_purges(&root, wal.fs().as_ref())?;
            initial_purged_slots.clear();
        }

        Ok(Arc::new(Self {
            root,
            cfg,
            wal,
            meta,
            roaring,
            acl,
            csr,
            facts,
            bm25,
            vector,
            v355,
            v355_write_lock: Mutex::new(()),
            next_page_id: AtomicU64::new(max_page_id),
            next_chunk_id: AtomicU64::new(max_chunk_id),
            purged_slots: RwLock::new(initial_purged_slots),
            torn_tail_fenced,
            pending_purges_unscrubbed,
            _owner_lock: owner_lock,
            write_apply_lock: Mutex::new(()),
            checkpoint_lock: Mutex::new(()),
            purge_lock: RwLock::new(()),
            in_flight_writes: Mutex::new(HashMap::new()),
            next_write_ticket: AtomicU64::new(1),
            active_hybrid: AtomicUsize::new(0),
        }))
    }

    /// Bulk-builds a full integrated v2 store (1A FixedPageMeta + Roaring + CSR + 2A BM25 + 1B IVF-PQ/FP16 + 3A Preallocated WAL)
    /// cleanly from an in-memory corpus snapshot!
    pub fn build_bulk(
        root: impl AsRef<Path>,
        pages: &[BulkBuildPage],
        edges: &[(u32, u32, LinkKind)],
        type_names: &HashMap<String, u16>,
        source_names: &HashMap<String, u16>,
        ivf_cfg: &IvfPqBuildConfig,
        open_cfg: EngineOpenConfig,
    ) -> Result<Arc<Self>, WalError> {
        let root = root.as_ref();
        std::fs::create_dir_all(root)?;

        let num_slots = pages
            .iter()
            .map(|p| p.dense_slot + 1)
            .max()
            .unwrap_or(0);

        // 1. Build 1A DemandMetaStore + 1A RoaringBitmaps + 2A BM25 inputs + 1B FP16 inputs
        let mut meta_entries = Vec::with_capacity(pages.len());
        let mut r_in = RoaringBuildInput {
            page_chunk_ranges: vec![PageChunkRange::default(); num_slots as usize],
            ..Default::default()
        };
        let mut bm_inputs = Vec::with_capacity(pages.len() * 3);
        let mut fp16_entries = Vec::with_capacity(pages.len() * 3);
        let mut fp16_bytes = Vec::new();

        for p in pages {
            let first_cid = p.chunks.first().map(|c| c.chunk_id as u32).unwrap_or(0);
            let mut flags = 0_u16;
            if p.is_public_world {
                flags |= FLAG_PUBLIC_WORLD;
            }
            if p.is_deleted {
                flags |= FLAG_DELETED;
            }
            if p.is_quarantined {
                flags |= FLAG_QUARANTINED;
            }
            if p.is_oversized {
                flags |= FLAG_OVERSIZED;
            }
            if p.slug.starts_with("memory/members/") {
                flags |= FLAG_MEMBER_PAGE;
            }

            meta_entries.push(MetaBuildEntry {
                dense_slot: p.dense_slot,
                page_id: p.page_id,
                revision: 1,
                effective_date_us: 1_700_000_000_000_000,
                deleted_at_us: if p.is_deleted { 1_700_000_000_000_001 } else { 0 },
                slug: p.slug.clone(),
                title: p.title.clone(),
                body: p.body.clone(),
                acl_ref: p.acl_ref,
                type_id: p.type_id,
                source_id: p.source_id,
                first_chunk_id: first_cid,
                chunk_count: p.chunks.len() as u16,
                flags,
            });

            if p.is_deleted {
                r_in.deleted_pages.insert(p.dense_slot);
            } else {
                r_in.live_pages.insert(p.dense_slot);
            }
            if p.is_public_world && !p.is_deleted {
                r_in.public_pages.insert(p.dense_slot);
            }
            if p.is_quarantined {
                r_in.quarantined_pages.insert(p.dense_slot);
            }
            r_in.by_type
                .entry(u32::from(p.type_id))
                .or_default()
                .insert(p.dense_slot);
            r_in.by_source
                .entry(u32::from(p.source_id))
                .or_default()
                .insert(p.dense_slot);
            for &t in &p.tags {
                r_in.by_tag.entry(t).or_default().insert(p.dense_slot);
            }
            r_in.by_acl
                .entry(p.acl_ref)
                .or_default()
                .insert(p.dense_slot);
            r_in.page_chunk_ranges[p.dense_slot as usize] = PageChunkRange {
                first_chunk_id: first_cid,
                chunk_count: p.chunks.len() as u16,
                flags,
            };

            if !p.is_deleted {
                for c in &p.chunks {
                    let st_idx = (c.emb_state as usize).min(4);
                    r_in.emb_states[st_idx].insert(c.chunk_id as u32);
                    let eff_state = if p.is_quarantined {
                        EMB_QUARANTINED
                    } else {
                        c.emb_state
                    };
                    bm_inputs.push(Bm25ChunkInput {
                        chunk_id: c.chunk_id,
                        dense_slot: p.dense_slot,
                        section_id: c.section_id,
                        emb_state: eff_state,
                        is_public_at_build: p.is_public_world,
                        text: c.text.clone(),
                        pre_tokens: None,
                    });
                    if eff_state == EMB_READY
                        && let Some(vb) = &c.fp16_vec
                            && vb.len() == DIM * 2 {
                                fp16_entries.push(Fp16DirEntry {
                                    chunk_id: c.chunk_id,
                                    dense_slot: p.dense_slot,
                                    emb_state: eff_state,
                                    vector_space_id: 1,
                                    flags: 0,
                                });
                                fp16_bytes.extend_from_slice(vb);
                            }
                }
            }
        }

        let _meta = DemandMetaStore::build_from_entries(root, &meta_entries, type_names, source_names)?;
        let _roaring = DemandRoaringIndex::build(root, &r_in)?;
        let _csr = PackedCsrGraph::build(root, num_slots, edges)?;
        let _bm25 = TieredBm25Engine::build_initial_segment(root, Lsn(1), &bm_inputs)?;
        if !fp16_entries.is_empty() {
            let _vec = VectorEngine::build(
                root,
                &fp16_entries,
                &fp16_bytes,
                num_slots,
                Lsn(1),
                ivf_cfg,
                open_cfg.fp16_cache_mb,
                open_cfg.ivf_part_cache_mb,
            )?;
        }

        // Initialize v2 preallocated WAL with initial checkpoint marker
        let fs = Arc::new(OsDurableFs::new(root)?);
        let (wal, _) = WalEngine::open_or_create(fs, open_cfg.wal.clone(), derive_uuid(root))?;
        wal.mark_checkpointed(Lsn(1), 1)?;
        drop(wal);

        Self::open_or_create(root, open_cfg)
    }

    /// Opens ONE atomic `ConsistentSnapshot(checkpoint_lsn, durable_wal_tail)` shared by ALL subsystems!
    pub fn snapshot(&self) -> ConsistentSnapshot {
        let (checkpoint_lsn, durable_lsn, policy_epoch, caller_grant_epoch, wal_tail_mask) =
            self.wal.snapshot_coords();
        ConsistentSnapshot {
            checkpoint_lsn,
            durable_lsn,
            policy_epoch,
            caller_grant_epoch,
            wal_tail_mask,
        }
    }

    pub fn put_page(&self, input: PutPageInput) -> Result<(u32, CommitReceipt), WalError> {
        let _purge_guard = self.purge_lock.read().unwrap();
        let _flight = self.begin_write_flight();
        let _apply_guard = self.write_apply_lock.lock().unwrap();
        let dense_slot = match input.dense_slot {
            Some(s) => s,
            None => match self
                .meta
                .lookup_slug_in_source(&input.source_id, &input.slug)?
            {
                Some(existing) => existing,
                None => self.meta.allocate_slot(),
            },
        };
        let page_id = input
            .page_id
            .unwrap_or_else(|| self.next_page_id.fetch_add(1, Ordering::Relaxed));

        // Write-time supersedes DAG acyclicity check across full edge batch (`LinkKind::Supersedes = 4`)
        let snap = self.snapshot();
        if !self
            .csr
            .check_supersedes_batch_acyclic(&input.edge_deltas, &snap)?
        {
            return Err(WalError::InvalidOp(
                "supersedes cycle rejected in put_page edge batch".into(),
            ));
        }

        let payload_sha256 = input
            .request_id
            .as_ref()
            .map(|_| compute_put_page_payload_sha256(&input));

        let mut wal_chunks = Vec::with_capacity(input.chunks.len());
        let mut vec_ops = Vec::new();
        for (cid, sec, emb_state, text, vec_opt) in &input.chunks {
            let chunk_id = if *cid == 0 {
                self.next_chunk_id.fetch_add(1, Ordering::Relaxed)
            } else {
                *cid
            };
            wal_chunks.push(WalChunkPayload {
                chunk_id,
                section_id: *sec,
                emb_state: *emb_state,
                text: text.clone(),
            });
            if *emb_state != EMB_QUARANTINED
                && let Some(vb) = vec_opt {
                    vec_ops.push(WalOp::UpsertVectorChunk {
                        chunk_id,
                        dense_slot,
                        vector_space_id: 1,
                        vector_bytes: Some(vb.clone()),
                    });
                }
        }

        let put_op = WalOp::PutPage {
            dense_slot,
            page_id,
            source_id: input.source_id.clone(),
            slug: input.slug.clone(),
            title: input.title.clone(),
            page_type: input.page_type.clone(),
            body: input.body.clone(),
            acl_ref: input.acl_ref,
            is_public_world: input.is_public_world,
            member_owner_id: input.member_owner_id.clone(),
            effective_date_us: now_us(),
            revision: 1,
            chunks: wal_chunks.clone(),
            edge_deltas: input.edge_deltas.clone(),
            request_id: input.request_id.clone(),
            payload_sha256,
        };

        let receipt = if vec_ops.is_empty() {
            self.wal.commit_op(put_op.clone())?
        } else {
            let mut batch = Vec::with_capacity(1 + vec_ops.len());
            batch.push(put_op.clone());
            batch.extend(vec_ops.clone());
            self.wal.commit_ops_grouped(batch)?
        };

        if !receipt.idempotent_replay {
            self.purged_slots.write().unwrap().remove(&dense_slot);
            self.acl.apply_wal_op(&put_op);
            let tid = self.meta.lookup_type_id(&input.page_type);
            let sid = self.meta.lookup_source_id(&input.source_id);
            self.roaring.apply_wal_op(&put_op, tid, sid);
            self.meta.apply_wal_op(&put_op);
            let tid_after = self.meta.lookup_type_id(&input.page_type);
            let sid_after = self.meta.lookup_source_id(&input.source_id);
            if tid_after != tid || sid_after != sid {
                self.roaring.apply_wal_op(&put_op, tid_after, sid_after);
            }
            self.csr.apply_deltas(&input.edge_deltas);

            let bm_chunks: Vec<(u64, u16, u8, String)> = input
                .chunks
                .iter()
                .zip(wal_chunks.iter())
                .map(|((_, sec, est, txt, _), wc)| (wc.chunk_id, *sec, *est, txt.clone()))
                .collect();
            self.bm25
                .apply_put_page(dense_slot, receipt.lsn, input.is_public_world, bm_chunks);

            // Replace prior chunks for this dense_slot so repeated page updates never leak stale L0 vectors!
            self.vector.remove_slot_l0(dense_slot);
            for (idx, (_, _, est, _, vec_opt)) in input.chunks.iter().enumerate() {
                let cid = wal_chunks[idx].chunk_id;
                let _ = self.vector.upsert_l0_vector(
                    cid,
                    dense_slot,
                    *est,
                    1,
                    receipt.lsn,
                    vec_opt.clone(),
                );
            }
        }

        Ok((dense_slot, receipt))
    }

    pub fn put_pages_batch(
        &self,
        inputs: Vec<PutPageInput>,
    ) -> Result<Vec<(u32, u64)>, WalError> {
        if inputs.is_empty() {
            return Ok(Vec::new());
        }
        let _purge_guard = self.purge_lock.read().unwrap();
        let _flight = self.begin_write_flight();
        let _apply_guard = self.write_apply_lock.lock().unwrap();
        let snap = self.snapshot();
        let ts_us = now_us();

        // Validate combined Supersedes edge batch across ALL pages in this transaction!
        let combined_edges: Vec<PackedEdgeDelta> = inputs
            .iter()
            .flat_map(|inp| inp.edge_deltas.iter().copied())
            .collect();
        if !self
            .csr
            .check_supersedes_batch_acyclic(&combined_edges, &snap)?
        {
            return Err(WalError::InvalidOp(
                "supersedes cycle rejected in put_pages_batch".into(),
            ));
        }

        struct Prepared {
            dense_slot: u32,
            input: PutPageInput,
            wal_chunks: Vec<WalChunkPayload>,
            put_op: WalOp,
        }

        let mut prepared = Vec::with_capacity(inputs.len());
        let mut all_wal_ops: Vec<WalOp> = Vec::with_capacity(inputs.len() * 2);
        let mut batch_slots: HashMap<(String, String), u32> = HashMap::new();

        for input in inputs {
            let dense_slot = match input.dense_slot {
                Some(s) => s,
                None => {
                    let key = (input.source_id.clone(), input.slug.clone());
                    if let Some(&s) = batch_slots.get(&key) {
                        s
                    } else {
                        let s = match self
                            .meta
                            .lookup_slug_in_source(&input.source_id, &input.slug)?
                        {
                            Some(existing) => existing,
                            None => self.meta.allocate_slot(),
                        };
                        batch_slots.insert(key, s);
                        s
                    }
                }
            };
            let page_id = input
                .page_id
                .unwrap_or_else(|| self.next_page_id.fetch_add(1, Ordering::Relaxed));

            let mut wal_chunks = Vec::with_capacity(input.chunks.len());
            let mut vec_ops = Vec::new();
            for (cid, sec, emb_state, text, vec_opt) in &input.chunks {
                let chunk_id = if *cid == 0 {
                    self.next_chunk_id.fetch_add(1, Ordering::Relaxed)
                } else {
                    *cid
                };
                wal_chunks.push(WalChunkPayload {
                    chunk_id,
                    section_id: *sec,
                    emb_state: *emb_state,
                    text: text.clone(),
                });
                if *emb_state != EMB_QUARANTINED
                    && let Some(vb) = vec_opt
                {
                    vec_ops.push(WalOp::UpsertVectorChunk {
                        chunk_id,
                        dense_slot,
                        vector_space_id: 1,
                        vector_bytes: Some(vb.clone()),
                    });
                }
            }

            let put_op = WalOp::PutPage {
                dense_slot,
                page_id,
                source_id: input.source_id.clone(),
                slug: input.slug.clone(),
                title: input.title.clone(),
                page_type: input.page_type.clone(),
                body: input.body.clone(),
                acl_ref: input.acl_ref,
                is_public_world: input.is_public_world,
                member_owner_id: input.member_owner_id.clone(),
                effective_date_us: ts_us,
                revision: 1,
                chunks: wal_chunks.clone(),
                edge_deltas: input.edge_deltas.clone(),
                request_id: input.request_id.clone(),
                payload_sha256: input
                    .request_id
                    .as_ref()
                    .map(|_| compute_put_page_payload_sha256(&input)),
            };
            all_wal_ops.push(put_op.clone());
            all_wal_ops.extend(vec_ops);
            prepared.push(Prepared {
                dense_slot,
                input,
                wal_chunks,
                put_op,
            });
        }

        let receipt = self.wal.commit_ops_grouped(all_wal_ops)?;
        let mut results = Vec::with_capacity(prepared.len());
        for p in prepared {
            if !receipt.idempotent_replay {
                self.purged_slots.write().unwrap().remove(&p.dense_slot);
                self.acl.apply_wal_op(&p.put_op);
                let tid = self.meta.lookup_type_id(&p.input.page_type);
                let sid = self.meta.lookup_source_id(&p.input.source_id);
                self.roaring.apply_wal_op(&p.put_op, tid, sid);
                self.meta.apply_wal_op(&p.put_op);
                let tid_after = self.meta.lookup_type_id(&p.input.page_type);
                let sid_after = self.meta.lookup_source_id(&p.input.source_id);
                if tid_after != tid || sid_after != sid {
                    self.roaring.apply_wal_op(&p.put_op, tid_after, sid_after);
                }
                self.csr.apply_deltas(&p.input.edge_deltas);

                let bm_chunks: Vec<(u64, u16, u8, String)> = p
                    .input
                    .chunks
                    .iter()
                    .zip(p.wal_chunks.iter())
                    .map(|((_, sec, est, txt, _), wc)| (wc.chunk_id, *sec, *est, txt.clone()))
                    .collect();
                self.bm25.apply_put_page(
                    p.dense_slot,
                    receipt.lsn,
                    p.input.is_public_world,
                    bm_chunks,
                );
                self.vector.remove_slot_l0(p.dense_slot);
                for (idx, (_, _, est, _, vec_opt)) in p.input.chunks.iter().enumerate() {
                    let cid = p.wal_chunks[idx].chunk_id;
                    let _ = self.vector.upsert_l0_vector(
                        cid,
                        p.dense_slot,
                        *est,
                        1,
                        receipt.lsn,
                        vec_opt.clone(),
                    );
                }
            }
            results.push((p.dense_slot, receipt.lsn.get()));
        }
        Ok(results)
    }

    pub fn delete_page(&self, dense_slot: u32, request_id: Option<String>) -> Result<CommitReceipt, WalError> {
        let _purge_guard = self.purge_lock.read().unwrap();
        let _flight = self.begin_write_flight();
        let _apply_guard = self.write_apply_lock.lock().unwrap();
        let op = WalOp::DeletePage {
            dense_slot,
            page_id: u64::from(dense_slot) + 1,
            deleted_at_us: now_us(),
            request_id,
        };
        let receipt = self.wal.commit_op(op.clone())?;
        if !receipt.idempotent_replay {
            self.acl.apply_wal_op(&op);
            self.roaring.apply_wal_op(&op, None, None);
            self.meta.apply_wal_op(&op);
            self.bm25.apply_delete_or_purge_page(dense_slot, receipt.lsn);
            self.vector.remove_slot_l0(dense_slot);
        }
        Ok(receipt)
    }

    /// Irreversible physical `HardPurge` that FIRST durably checkpoints ALL surviving uncheckpointed
    /// state across EVERY subsystem (meta, roaring live/ACL, Policy-5 ACL, CSR, facts, BM25, vector L0)
    /// excluding `dense_slot`, syncs all files + directory, and ONLY THEN invokes `physical_scrub_wal`.
    pub fn purge_page(&self, dense_slot: u32, request_id: Option<String>) -> Result<CommitReceipt, WalError> {
        let _purge_guard = self.purge_lock.write().unwrap();
        let origin_source_slug = self.meta.slug_and_source_for_slot(dense_slot).ok().flatten();
        let op = WalOp::PurgePage {
            dense_slot,
            page_id: u64::from(dense_slot) + 1,
            purged_at_us: now_us(),
            request_id,
        };
        let receipt = self.wal.commit_op(op.clone())?;
        if receipt.idempotent_replay {
            return Ok(receipt);
        }
        let mut pp = load_pending_purges(&self.root)?;
        if !pp.page_slots.contains(&dense_slot) {
            pp.page_slots.push(dense_slot);
        }
        pp.scrub_up_to_lsn = pp.scrub_up_to_lsn.max(receipt.lsn.get());
        save_pending_purges(self.wal.fs().as_ref(), &pp)?;

        self.purged_slots.write().unwrap().insert(dense_slot);
        self.meta.apply_wal_op(&op);
        self.roaring.apply_wal_op(&op, None, None);
        self.acl.apply_wal_op(&op);
        self.csr.mark_slot_purged(dense_slot);
        self.facts.purge_page_by_slot_or_slug(
            dense_slot,
            origin_source_slug.as_ref().map(|(s, _)| s.as_str()),
            origin_source_slug.as_ref().map(|(_, sl)| sl.as_str()),
        );
        self.bm25.apply_delete_or_purge_page(dense_slot, receipt.lsn);
        self.vector.remove_slot_l0(dense_slot);

        // Checkpoint ALL surviving uncheckpointed state across every subsystem BEFORE WAL scrub!
        let _ = self.meta.checkpoint_flush(self.wal.fs().as_ref())?;
        self.meta.physical_purge_slot(dense_slot)?;
        self.roaring.persist_acl_and_live_updates()?;
        let (pe, ge) = self.wal.epochs();
        self.acl.persist(pe, ge)?;
        self.csr.compact_contraction(self.meta.slot_count())?;
        self.facts.persist()?;
        let purged_set = self.purged_slots.read().unwrap().clone();
        self.bm25.flush_and_compact_uncancellable(true, &purged_set)?;
        self.vector.physical_purge_slot(dense_slot)?;
        self.v355.persist(receipt.lsn.get())?;
        self.v355.mark_wal_scrubbed(receipt.lsn.get())?;
        self.wal.fs().sync_dir(Path::new(""))?;

        self.wal.physical_scrub_wal(receipt.lsn)?;
        clear_pending_purges(&self.root, self.wal.fs().as_ref())?;
        self.purged_slots.write().unwrap().remove(&dense_slot);
        self.acl.invalidate_cache();
        Ok(receipt)
    }

    pub fn update_policy(
        &self,
        acl_ref: u32,
        rule: AclPolicyRule,
        affected_slots: Vec<u32>,
    ) -> Result<CommitReceipt, WalError> {
        let _purge_guard = self.purge_lock.read().unwrap();
        let _flight = self.begin_write_flight();
        let _apply_guard = self.write_apply_lock.lock().unwrap();
        let policy_json = serde_json::to_string(&rule).unwrap_or_default();
        let affected_copy = affected_slots.clone();
        let mut op = WalOp::UpdatePolicy {
            acl_ref,
            policy_json,
            is_public_world: rule.is_public_world,
            affected_slots,
            new_policy_epoch: 0,
        };
        let receipt = self.wal.commit_op(op.clone())?;
        if let WalOp::UpdatePolicy {
            ref mut new_policy_epoch,
            ..
        } = op
        {
            *new_policy_epoch = receipt.policy_epoch;
        }
        let existing_for_acl = if acl_ref == 0 && rule.is_public_world {
            roaring::RoaringBitmap::new()
        } else {
            self.roaring.by_acl(acl_ref).unwrap_or_default()
        };
        self.acl.apply_wal_op(&op);
        self.roaring.apply_wal_op(&op, None, None);
        self.meta.apply_wal_op(&op);
        if acl_ref == 0 && rule.is_public_world {
            if !affected_copy.is_empty() {
                self.meta.apply_policy_visibility_to_slots(
                    acl_ref,
                    rule.is_public_world,
                    affected_copy.iter().copied(),
                );
            }
        } else if !existing_for_acl.is_empty() && existing_for_acl.len() <= 65_536 {
            self.meta.apply_policy_visibility_to_slots(
                acl_ref,
                rule.is_public_world,
                existing_for_acl.iter(),
            );
        }
        Ok(receipt)
    }

    pub fn grant_principal(
        &self,
        principal_id: &str,
        acl_ref: u32,
    ) -> Result<CommitReceipt, WalError> {
        let _purge_guard = self.purge_lock.read().unwrap();
        let _flight = self.begin_write_flight();
        let _apply_guard = self.write_apply_lock.lock().unwrap();
        let mut op = WalOp::GrantPrincipal {
            principal_id: principal_id.to_string(),
            acl_ref,
            new_caller_grant_epoch: 0,
            granted_at_us: now_us(),
        };
        let receipt = self.wal.commit_op(op.clone())?;
        if let WalOp::GrantPrincipal {
            ref mut new_caller_grant_epoch,
            ..
        } = op
        {
            *new_caller_grant_epoch = receipt.caller_grant_epoch;
        }
        self.acl.apply_wal_op(&op);
        Ok(receipt)
    }

    pub fn revoke_grant(
        &self,
        principal_id: &str,
        revoked_rule_id: Option<String>,
    ) -> Result<CommitReceipt, WalError> {
        let _purge_guard = self.purge_lock.read().unwrap();
        let _flight = self.begin_write_flight();
        let _apply_guard = self.write_apply_lock.lock().unwrap();
        let mut op = WalOp::RevokeGrant {
            principal_id: principal_id.to_string(),
            revoked_rule_id,
            new_caller_grant_epoch: 0,
            revoked_at_us: now_us(),
        };
        let receipt = self.wal.commit_op(op.clone())?;
        if let WalOp::RevokeGrant {
            ref mut new_caller_grant_epoch,
            ..
        } = op
        {
            *new_caller_grant_epoch = receipt.caller_grant_epoch;
        }
        self.acl.apply_wal_op(&op);
        self.roaring.apply_wal_op(&op, None, None);
        self.meta.apply_wal_op(&op);
        Ok(receipt)
    }

    pub fn is_privileged_admin_caller(caller_id: Option<&str>) -> bool {
        match caller_id {
            None => true,
            Some("__admin__") => true,
            Some(c) if c.starts_with("admin:") => true,
            Some(_) => false,
        }
    }

    pub fn caller_owns_member_subject(caller: &str, subject: &str) -> bool {
        let bare = caller.strip_prefix("member:").unwrap_or(caller);
        subject == format!("memory/members/{bare}") || subject == format!("memory/members/{caller}")
    }

    /// Authorizes a non-admin caller against a single fact subject (read or write).
    /// Fail-closed on revoked/disabled/unknown principals, wildcard subjects, raw group callers,
    /// cross-member subjects, and public/read-only pages when require_write is true.
    pub fn authorize_non_admin_fact_subject(
        &self,
        caller: &str,
        source_id: &str,
        subject: Option<&str>,
        require_write: bool,
    ) -> Result<Option<u32>, String> {
        if caller.is_empty() || caller.starts_with("group:") {
            return Err(format!("invalid non-admin caller {caller:?}"));
        }
        let snap = self.snapshot();
        if self.acl.is_principal_revoked(caller, &snap) {
            return Err(format!("caller {caller:?} has been revoked"));
        }
        if self.v355.is_caller_disabled_or_revoked(caller) {
            return Err(format!(
                "caller {caller:?} is disabled, tombstoned, or not registered"
            ));
        }
        let Some(subj) = subject.filter(|s| !s.is_empty()) else {
            return Err("non-admin caller must provide an explicit authorized subject".into());
        };
        if subj == "*" {
            return Err("non-admin caller cannot target wildcard '*' subject".into());
        }
        if subj.starts_with("memory/members/") {
            if !Self::caller_owns_member_subject(caller, subj) {
                return Err(format!(
                    "caller {caller:?} cannot access another member's subject {subj:?}"
                ));
            }
            let slot = self
                .meta
                .lookup_slug_in_source(source_id, subj)
                .ok()
                .flatten();
            if let Some(sl_id) = slot {
                let bm = if require_write {
                    self.acl
                        .allowed_non_public_pages(caller, &self.roaring, &snap)
                        .map_err(|e| e.to_string())?
                } else {
                    self.acl
                        .allowed_pages(Some(caller), &self.roaring, &snap)
                        .map_err(|e| e.to_string())?
                };
                if !bm.contains(sl_id) {
                    return Err(format!(
                        "caller {caller:?} lacks active ACL authority on member page {subj:?}"
                    ));
                }
            }
            return Ok(slot);
        }
        let Some(slot) = self
            .meta
            .lookup_slug_in_source(source_id, subj)
            .ok()
            .flatten()
        else {
            return Err(format!(
                "caller {caller:?} cannot target unbacked/unknown subject {subj:?}"
            ));
        };
        let allowed = if require_write {
            self.acl
                .allowed_non_public_pages(caller, &self.roaring, &snap)
                .map_err(|e| e.to_string())?
        } else {
            self.acl
                .allowed_pages(Some(caller), &self.roaring, &snap)
                .map_err(|e| e.to_string())?
        };
        if !allowed.contains(slot) {
            return Err(format!(
                "caller {caller:?} lacks {} ACL authority for subject {subj:?}",
                if require_write { "write" } else { "read" }
            ));
        }
        Ok(Some(slot))
    }

    pub fn assert_fact(
        &self,
        assertion_id: u64,
        source_id: &str,
        entity_slug: Option<String>,
        source_markdown_slug: Option<String>,
        claim_text: &str,
        request_id: Option<String>,
    ) -> Result<CommitReceipt, WalError> {
        self.assert_fact_for_caller(
            None,
            assertion_id,
            source_id,
            entity_slug,
            source_markdown_slug,
            claim_text,
            request_id,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn assert_fact_for_caller(
        &self,
        caller_id: Option<&str>,
        assertion_id: u64,
        source_id: &str,
        entity_slug: Option<String>,
        source_markdown_slug: Option<String>,
        claim_text: &str,
        request_id: Option<String>,
    ) -> Result<CommitReceipt, WalError> {
        let _purge_guard = self.purge_lock.read().unwrap();
        let _flight = self.begin_write_flight();
        let _apply_guard = self.write_apply_lock.lock().unwrap();
        if let Some(caller) = caller_id
            && !Self::is_privileged_admin_caller(Some(caller))
        {
            let mut checked_any = false;
            for sl_opt in [source_markdown_slug.as_deref(), entity_slug.as_deref()] {
                let Some(sl) = sl_opt.filter(|s| !s.is_empty()) else {
                    continue;
                };
                checked_any = true;
                if let Err(msg) =
                    self.authorize_non_admin_fact_subject(caller, source_id, Some(sl), true)
                {
                    return Err(WalError::InvalidOp(format!("forbidden: {msg}")));
                }
            }
            if !checked_any {
                return Err(WalError::InvalidOp(
                    "forbidden: non-admin caller must provide an explicit authorized subject"
                        .into(),
                ));
            }
        }
        let snap = self.snapshot();
        let origin_dense_slot = source_markdown_slug
            .as_deref()
            .or(entity_slug.as_deref())
            .and_then(|sl| {
                self.meta
                    .lookup_slug_in_source(source_id, sl)
                    .ok()
                    .flatten()
                    .or_else(|| self.meta.lookup_slug(sl).ok().flatten())
            });
        let op = WalOp::AssertStructuredFact {
            record: StructuredAssertionRecord {
                assertion_id,
                source_id: source_id.to_string(),
                entity_slug,
                source_markdown_slug,
                origin_dense_slot,
                predicate_key: "claim".to_string(),
                predicate_state: PredicateState::ExplicitPositive,
                claim_text: claim_text.to_string(),
                fingerprint_v2: fact_fingerprint_v2(claim_text),
                fingerprint_v1: fact_fingerprint_v1(claim_text),
                supersedes: None,
                recorded_at_us: now_us(),
                valid_from_us: None,
                valid_until_us: None,
                provenance_doc_id: String::new(),
                provenance_section_id: String::new(),
                verbatim_quote: claim_text.to_string(),
                completeness: TwoAxisCompletenessHeader {
                    structured_evidence_completeness: true,
                    originating_document_completeness: true,
                    incomplete_reasons: Vec::new(),
                    snapshot_lsn: snap.durable_lsn,
                    as_of_us: None,
                    batch_run_id: None,
                    batches_completed: 1,
                    batches_expected: 1,
                },
            },
            request_id,
        };
        let receipt = self.wal.commit_op(op.clone())?;
        if !receipt.idempotent_replay {
            self.facts.apply_wal_op(&op);
        }
        Ok(receipt)
    }

    pub fn retract_fact(
        &self,
        source_id: &str,
        subject: Option<String>,
        claim_text: &str,
        physical_purge: bool,
        request_id: Option<String>,
    ) -> Result<CommitReceipt, WalError> {
        self.retract_fact_for_caller(
            None,
            source_id,
            subject,
            claim_text,
            physical_purge,
            request_id,
        )
    }

    pub fn retract_fact_for_caller(
        &self,
        caller_id: Option<&str>,
        source_id: &str,
        subject: Option<String>,
        claim_text: &str,
        physical_purge: bool,
        request_id: Option<String>,
    ) -> Result<CommitReceipt, WalError> {
        if let Some(caller) = caller_id
            && !Self::is_privileged_admin_caller(Some(caller))
            && physical_purge
        {
            return Err(WalError::InvalidOp(format!(
                "forbidden: caller {caller:?} lacks admin authority for physical fact purge"
            )));
        }
        let fp2 = fact_fingerprint_v2(claim_text);
        let fp1 = fact_fingerprint_v1(claim_text);
        if physical_purge {
            let _purge_guard = self.purge_lock.write().unwrap();
            let op = WalOp::PurgeFact {
                source_id: source_id.to_string(),
                subject,
                fingerprint_v2: fp2,
                purged_at_us: now_us(),
                request_id,
            };
            let receipt = self.wal.commit_op(op.clone())?;
            if receipt.idempotent_replay {
                return Ok(receipt);
            }
            let mut pp = load_pending_purges(&self.root)?;
            pp.scrub_up_to_lsn = pp.scrub_up_to_lsn.max(receipt.lsn.get());
            save_pending_purges(self.wal.fs().as_ref(), &pp)?;

            self.facts.apply_wal_op(&op);

            // Durably flush & checkpoint ALL surviving uncheckpointed state across EVERY subsystem
            // BEFORE scrubbing WAL segments (zero lost unrelated acked writes!).
            let purged = self.purged_slots.read().unwrap().clone();
            let _ = self.bm25.flush_and_compact_uncancellable(false, &purged)?;
            let _ = self.meta.checkpoint_flush(self.wal.fs().as_ref())?;
            self.roaring.persist_acl_and_live_updates()?;
            let (pe, ge) = self.wal.epochs();
            self.acl.persist(pe, ge)?;
            self.csr.persist_deltas()?;
            self.vector.persist_l0()?;
            self.facts.persist()?;
            self.v355.persist(receipt.lsn.get())?;
            self.v355.mark_wal_scrubbed(receipt.lsn.get())?;
            self.wal.fs().sync_dir(Path::new(""))?;

            self.wal.physical_scrub_wal(receipt.lsn)?;
            clear_pending_purges(&self.root, self.wal.fs().as_ref())?;
            self.acl.invalidate_cache();
            Ok(receipt)
        } else {
            let _purge_guard = self.purge_lock.read().unwrap();
            let _flight = self.begin_write_flight();
            let _apply_guard = self.write_apply_lock.lock().unwrap();
            if let Some(caller) = caller_id
                && !Self::is_privileged_admin_caller(Some(caller))
                && let Err(msg) = self.authorize_non_admin_fact_subject(
                    caller,
                    source_id,
                    subject.as_deref(),
                    true,
                )
            {
                return Err(WalError::InvalidOp(format!("forbidden: {msg}")));
            }
            let op = WalOp::WithdrawFact {
                source_id: source_id.to_string(),
                subject,
                fingerprint_v2: fp2,
                fingerprint_v1: fp1,
                legacy_prefix_16hex: None,
                withdrawn_at_us: now_us(),
                request_id,
            };
            let receipt = self.wal.commit_op(op.clone())?;
            if !receipt.idempotent_replay {
                self.facts.apply_wal_op(&op);
            }
            Ok(receipt)
        }
    }

    pub fn mutate_edges_packed(
        &self,
        deltas: Vec<PackedEdgeDelta>,
        request_id: Option<String>,
    ) -> Result<CommitReceipt, WalError> {
        let _purge_guard = self.purge_lock.read().unwrap();
        let _flight = self.begin_write_flight();
        let _apply_guard = self.write_apply_lock.lock().unwrap();
        let snap = self.snapshot();
        if !self.csr.check_supersedes_batch_acyclic(&deltas, &snap)? {
            return Err(WalError::InvalidOp("supersedes cycle rejected".into()));
        }
        let op = WalOp::MutateEdgesPacked {
            deltas: deltas.clone(),
            request_id,
        };
        let receipt = self.wal.commit_op(op)?;
        if !receipt.idempotent_replay {
            self.csr.apply_deltas(&deltas);
        }
        Ok(receipt)
    }

    /// Reads one page scoped by `(source_id, slug)` obeying `ConsistentSnapshot` + Policy-5 ACL.
    pub fn get_page_in_source(
        &self,
        source_id: &str,
        slug: &str,
        caller_id: Option<&str>,
    ) -> io::Result<Option<PageView>> {
        let snap = self.snapshot();
        let Some(slot) = self.meta.lookup_slug_in_source(source_id, slug)? else {
            return Ok(None);
        };
        if let Some(caller) = caller_id {
            let allowed = self.acl.allowed_pages(Some(caller), &self.roaring, &snap)?;
            if !allowed.contains(slot) {
                return Ok(None);
            }
        }
        let mut page = self.meta.get_page_by_slot(slot, &snap)?;
        if let Some(p) = &mut page {
            if p.is_quarantined {
                return Ok(None);
            }
            if let Some(rule_pub) = self.acl.policy_is_public(p.acl_ref)
                && (!rule_pub || p.acl_ref != 0)
            {
                p.is_public_world = rule_pub;
            }
        }
        Ok(page)
    }

    /// Reads one page obeying `ConsistentSnapshot` + Policy-5 ACL (ZERO FP16 preads — `#12287`!).
    pub fn get_page(
        &self,
        slug_or_slot: &str,
        caller_id: Option<&str>,
    ) -> io::Result<Option<PageView>> {
        let snap = self.snapshot();
        let slot = if let Ok(s) = slug_or_slot.parse::<u32>() {
            s
        } else {
            match self.meta.lookup_slug(slug_or_slot)? {
                Some(s) => s,
                None => return Ok(None),
            }
        };
        if let Some(caller) = caller_id {
            let allowed = self.acl.allowed_pages(Some(caller), &self.roaring, &snap)?;
            if !allowed.contains(slot) {
                return Ok(None);
            }
        }
        let mut page = self.meta.get_page_by_slot(slot, &snap)?;
        if let Some(p) = &mut page {
            if p.is_quarantined {
                return Ok(None);
            }
            if let Some(rule_pub) = self.acl.policy_is_public(p.acl_ref)
                && (!rule_pub || p.acl_ref != 0)
            {
                p.is_public_world = rule_pub;
            }
        }
        Ok(page)
    }

    /// Reads backlinks from `PackedCsrGraph` in ONE `FileExt::read_at` fused with `wal_tail` + durable live/ACL filter!
    pub fn backlinks(
        &self,
        dst_slot: u32,
        kind_filter: Option<LinkKind>,
        caller_id: Option<&str>,
    ) -> io::Result<Vec<CsrEdge>> {
        let snap = self.snapshot();
        let mut edges = self.csr.backlinks(dst_slot, kind_filter, &snap)?;
        if let Some(caller) = caller_id {
            let allowed = self.acl.allowed_pages(Some(caller), &self.roaring, &snap)?;
            if !allowed.contains(dst_slot) {
                return Ok(Vec::new());
            }
            edges.retain(|e| allowed.contains(e.neighbor));
        } else {
            if snap.wal_tail_mask.is_deleted_or_purged(dst_slot)
                || self
                    .meta
                    .read_fixed_meta(dst_slot)?
                    .is_some_and(|fm| (fm.page_id != 0 || fm.flags != 0) && !fm.is_live())
            {
                return Ok(Vec::new());
            }
            let live = self.roaring.live_pages(&snap)?;
            edges.retain(|e| live.contains(e.neighbor));
        }
        Ok(edges)
    }

    /// Computes effective allowed page Roaring bitmap for a query BEFORE ranking/scoring!
    /// Even when no explicit caller/type/source/tag predicate is given, applies the durable
    /// `live_pages` filter whenever any deleted, purged, or quarantined slot exists so
    /// checkpointed deletes never reappear in vector or lexical results.
    fn resolve_allowed_pages(
        &self,
        req: &QueryRequest,
        snap: &ConsistentSnapshot,
    ) -> io::Result<Option<RoaringBitmap>> {
        let has_predicate = req.caller_id.is_some()
            || req.page_type.is_some()
            || req.type_id.is_some()
            || req.source_id.is_some()
            || req.tag_id.is_some();
        if !has_predicate {
            let live = self.roaring.live_pages(snap)?;
            if live.len() < u64::from(self.meta.slot_count()) {
                return Ok(Some(live));
            }
            return Ok(None);
        }

        let mut allowed = self
            .acl
            .allowed_pages(req.caller_id.as_deref(), &self.roaring, snap)?;

        if let Some(tid) = req.type_id {
            allowed &= self.roaring.by_type(tid)?;
        } else if let Some(tname) = &req.page_type {
            if let Some(tid) = self.meta.lookup_type_id(tname) {
                allowed &= self.roaring.by_type(u32::from(tid))?;
            } else {
                return Ok(Some(RoaringBitmap::new()));
            }
        }
        if let Some(sid) = req.source_id {
            allowed &= self.roaring.by_source(sid)?;
        }
        if let Some(tag) = req.tag_id {
            allowed &= self.roaring.by_tag(tag)?;
        }
        Ok(Some(allowed))
    }

    /// Full integrated query path:
    /// - 1A Demand-Paged Roaring + Policy-5 ACL pre-filter + `ConsistentSnapshot(checkpoint_lsn, wal_tail)`
    /// - 2-thread parallel Vector (1B IVF-PQ/Exact + L0 + FP16) + Lexical (2A Tiered BM25 + WAND/Rare Pushdown) via `std::thread::scope`
    /// - 1A Packed CSR 1-hop graph boost
    /// - Calibrated Vector-Weighted RRF + Score-Gated `NULL`-Vector Lexical Union!
    pub fn query(&self, req: &QueryRequest) -> io::Result<QueryResponse> {
        let t_total = Instant::now();
        let preads_before = self.vector.fp16.pread_count();
        let snap = self.snapshot();

        let t_pre = Instant::now();
        let allowed_opt = self.resolve_allowed_pages(req, &snap)?;
        let roaring_prefilter_ms = t_pre.elapsed().as_secs_f64() * 1000.0;

        if let Some(ref a) = allowed_opt
            && a.is_empty() {
                return Ok(QueryResponse {
                    hits: Vec::new(),
                    snapshot_lsn: snap.durable_lsn,
                    used_exact_vector_fallback: false,
                    clusters_probed: 0,
                    bm25_stats: Bm25SearchStats::default(),
                    fp16_preads_delta: self.vector.fp16.pread_count() - preads_before,
                    timing: QueryTimingBreakdown {
                        roaring_prefilter_ms,
                        total_ms: t_total.elapsed().as_secs_f64() * 1000.0,
                        ..Default::default()
                    },
                });
            }

        let want_vec = matches!(req.mode, QueryMode::Vector | QueryMode::Hybrid) && req.vector.is_some();
        let want_lex = matches!(req.mode, QueryMode::Lexical | QueryMode::Hybrid)
            && req.text.as_deref().is_some_and(|t| !t.trim().is_empty());

        let vec_fetch_k = if want_lex { (req.top_k * 5).max(50) } else { req.top_k };
        let bm_fetch_k = (req.top_k * 2).max(20);
        let mut vec_opts = VectorSearchOptions {
            top_k: vec_fetch_k,
            ..Default::default()
        };
        if let Some(np) = req.nprobe_override {
            vec_opts.nprobe_unfiltered = np;
        }
        if let Some(rk) = req.rerank_k_override {
            vec_opts.rerank_k = rk;
        }
        vec_opts.max_scan_threads_override = req.max_scan_threads_override;
        let (public_added_override, public_removed_override) = if req.public_world_idf {
            let (add_pub, rem_pub) = self.roaring.public_delta_bitmaps();
            (Some(add_pub), Some(rem_pub))
        } else {
            (None, None)
        };
        let bm_opts = Bm25SearchOptions {
            top_k: bm_fetch_k,
            public_world_idf: req.public_world_idf,
            include_null_vector_lane: matches!(req.mode, QueryMode::Hybrid | QueryMode::Lexical),
            public_added_override,
            public_removed_override,
        };

        // Concurrency-adaptive parallel fan-out: spawn 1 thread for Vector while running BM25 inline
        // on the caller thread when concurrent <= 4; stay single-threaded under 100-agent load!
        let concurrent_hyb = self.active_hybrid.fetch_add(1, Ordering::AcqRel) + 1;
        let _hyb_guard = ActiveHybridGuard(&self.active_hybrid);
        let eff_vcpus = self.vector.effective_vcpus();
        let use_parallel = want_vec
            && want_lex
            && req.parallel_hybrid
            && eff_vcpus >= 2
            && concurrent_hyb <= eff_vcpus.min(4);
        if use_parallel {
            vec_opts.sibling_threads = 1;
        }

        let mut vec_ms = 0.0_f64;
        let mut bm25_ms = 0.0_f64;
        let (vec_res_opt, bm_res_opt) = if use_parallel {
            let qv = req.vector.as_ref().unwrap();
            let qt = req.text.as_deref().unwrap();
            let allowed_ref = allowed_opt.as_ref();
            let snap_ref = &snap;
            let ((vr, vms), (lr, lms)) = std::thread::scope(|sc| {
                let vh = sc.spawn(|| {
                    let tv = Instant::now();
                    let r = self.vector.search(qv, allowed_ref, snap_ref, &vec_opts);
                    (r, tv.elapsed().as_secs_f64() * 1000.0)
                });
                let tb = Instant::now();
                let lr = self.bm25.search(qt, allowed_ref, snap_ref, &bm_opts);
                let lms = tb.elapsed().as_secs_f64() * 1000.0;
                (vh.join().unwrap(), (lr, lms))
            });
            vec_ms = vms;
            bm25_ms = lms;
            (Some(vr), Some(lr))
        } else {
            let vr = if want_vec {
                let tv = Instant::now();
                let r = self.vector.search(
                    req.vector.as_ref().unwrap(),
                    allowed_opt.as_ref(),
                    &snap,
                    &vec_opts,
                );
                vec_ms = tv.elapsed().as_secs_f64() * 1000.0;
                Some(r)
            } else {
                None
            };
            let lr = if want_lex {
                let tb = Instant::now();
                let r = self.bm25.search(
                    req.text.as_deref().unwrap(),
                    allowed_opt.as_ref(),
                    &snap,
                    &bm_opts,
                );
                bm25_ms = tb.elapsed().as_secs_f64() * 1000.0;
                Some(r)
            } else {
                None
            };
            (vr, lr)
        };

        let vec_res = match vec_res_opt {
            Some(r) => Some(r?),
            None => None,
        };
        let bm_res = match bm_res_opt {
            Some(r) => Some(r?),
            None => None,
        };

        let used_exact = vec_res.as_ref().is_some_and(|v| v.used_exact_fallback);
        let clusters_probed = vec_res.as_ref().map(|v| v.clusters_probed).unwrap_or(0);
        let ivfpq_ms = vec_res.as_ref().map(|v| v.ivfpq_ms).unwrap_or(0.0);
        let fp16_rerank_ms = vec_res.as_ref().map(|v| v.fp16_rerank_ms).unwrap_or(0.0);
        let bm25_stats = bm_res
            .as_ref()
            .map(|b| b.stats.clone())
            .unwrap_or_default();

        // Pure vector mode: preserve exact chunk/slot order
        if req.mode == QueryMode::Vector {
            let mut hits = Vec::new();
            if let Some(vr) = vec_res {
                for (i, h) in vr.hits.into_iter().take(req.top_k).enumerate() {
                    hits.push(FusedHit {
                        dense_slot: h.dense_slot,
                        chunk_id: h.chunk_id,
                        score: h.cosine,
                        vec_rank: Some(i + 1),
                        lex_rank: None,
                        vec_cosine: Some(h.cosine),
                        bm25_score: None,
                        from_null_vector_rescue: false,
                    });
                }
            }
            return Ok(QueryResponse {
                hits,
                snapshot_lsn: snap.durable_lsn,
                used_exact_vector_fallback: used_exact,
                clusters_probed,
                bm25_stats,
                fp16_preads_delta: self.vector.fp16.pread_count() - preads_before,
                timing: QueryTimingBreakdown {
                    roaring_prefilter_ms,
                    bm25_ms,
                    ivfpq_ms,
                    fp16_rerank_ms,
                    vector_total_ms: vec_ms,
                    csr_1hop_ms: 0.0,
                    rrf_merge_ms: 0.0,
                    total_ms: t_total.elapsed().as_secs_f64() * 1000.0,
                },
            });
        }

        // Pure lexical mode: preserve exact BM25 chunk/slot order
        if req.mode == QueryMode::Lexical {
            let mut hits = Vec::new();
            if let Some(br) = bm_res {
                for (i, h) in br.hits.into_iter().take(req.top_k).enumerate() {
                    hits.push(FusedHit {
                        dense_slot: h.dense_slot,
                        chunk_id: h.chunk_id,
                        score: h.score,
                        vec_rank: None,
                        lex_rank: Some(i + 1),
                        vec_cosine: None,
                        bm25_score: Some(h.score),
                        from_null_vector_rescue: matches!(
                            h.emb_state,
                            EMB_EMPTY | EMB_NULL | EMB_PENDING
                        ),
                    });
                }
            }
            return Ok(QueryResponse {
                hits,
                snapshot_lsn: snap.durable_lsn,
                used_exact_vector_fallback: false,
                clusters_probed: 0,
                bm25_stats,
                fp16_preads_delta: self.vector.fp16.pread_count() - preads_before,
                timing: QueryTimingBreakdown {
                    roaring_prefilter_ms,
                    bm25_ms,
                    ivfpq_ms: 0.0,
                    fp16_rerank_ms: 0.0,
                    vector_total_ms: 0.0,
                    csr_1hop_ms: 0.0,
                    rrf_merge_ms: 0.0,
                    total_ms: t_total.elapsed().as_secs_f64() * 1000.0,
                },
            });
        }

        // Hybrid Mode: Calibrated Vector-Weighted RRF + 1-Hop CSR Graph Boost + Score-Gated NULL-Vector Union!
        let rrf = req.rrf;
        let t_rrf_prep = Instant::now();
        let mut vec_by_page: Vec<(u32, u64, f64)> = Vec::new();
        let mut seen_vp: HashSet<u32> = HashSet::new();
        if let Some(ref vr) = vec_res {
            for h in &vr.hits {
                if seen_vp.insert(h.dense_slot) {
                    vec_by_page.push((h.dense_slot, h.chunk_id, h.cosine));
                }
            }
        }

        let mut lex_by_page: Vec<(u32, u64, f64, u8)> = Vec::new();
        let mut seen_lp: HashSet<u32> = HashSet::new();
        let mut max_bm25 = 0.0_f64;
        let mut max_embedded_bm25 = 0.0_f64;
        if let Some(ref br) = bm_res {
            for h in &br.hits {
                if h.score > max_bm25 {
                    max_bm25 = h.score;
                }
                if h.emb_state == EMB_READY && h.score > max_embedded_bm25 {
                    max_embedded_bm25 = h.score;
                }
                if seen_lp.insert(h.dense_slot) {
                    lex_by_page.push((h.dense_slot, h.chunk_id, h.score, h.emb_state));
                }
            }
        }
        let prep_ms = t_rrf_prep.elapsed().as_secs_f64() * 1000.0;

        // 1-hop CSR graph neighbors of top-3 vector/lexical seed pages
        let t_csr = Instant::now();
        let mut graph_boost_slots: HashMap<u32, u32> = HashMap::new();
        if req.use_graph_boost {
            let mut seeds: Vec<u32> = vec_by_page.iter().take(3).map(|x| x.0).collect();
            if seeds.is_empty() {
                seeds.extend(lex_by_page.iter().take(3).map(|x| x.0));
            }
            for seed in seeds {
                if let Ok(outs) = self.csr.outlinks(seed, None, &snap) {
                    for e in outs.into_iter().take(32) {
                        *graph_boost_slots.entry(e.neighbor).or_insert(0) += 1;
                    }
                }
                if let Ok(ins) = self.csr.backlinks(seed, None, &snap) {
                    for e in ins.into_iter().take(32) {
                        *graph_boost_slots.entry(e.neighbor).or_insert(0) += 1;
                    }
                }
            }
        }
        let csr_1hop_ms = t_csr.elapsed().as_secs_f64() * 1000.0;

        let t_merge = Instant::now();
        let mut fused_map: HashMap<u32, FusedHit> = HashMap::new();
        for (rank0, &(slot, cid, cos)) in vec_by_page.iter().enumerate() {
            let r = rank0 + 1;
            let sc = rrf.w_vec / (rrf.k_vec + r as f64);
            fused_map.insert(
                slot,
                FusedHit {
                    dense_slot: slot,
                    chunk_id: cid,
                    score: sc,
                    vec_rank: Some(r),
                    lex_rank: None,
                    vec_cosine: Some(cos),
                    bm25_score: None,
                    from_null_vector_rescue: false,
                },
            );
        }

        for (rank0, &(slot, cid, bm, _est)) in lex_by_page.iter().enumerate() {
            let r = rank0 + 1;
            let l_sc = rrf.w_lex / (rrf.k_lex + r as f64);
            fused_map
                .entry(slot)
                .and_modify(|h| {
                    h.score += l_sc;
                    h.lex_rank = Some(r);
                    h.bm25_score = Some(bm);
                })
                .or_insert(FusedHit {
                    dense_slot: slot,
                    chunk_id: cid,
                    score: l_sc,
                    vec_rank: None,
                    lex_rank: Some(r),
                    vec_cosine: None,
                    bm25_score: Some(bm),
                    from_null_vector_rescue: false,
                });
        }

        // Apply subtle 1-hop graph boost (capped so it refines ranking without overriding precision)
        for (slot, deg) in &graph_boost_slots {
            if let Some(h) = fused_map.get_mut(slot) {
                h.score += rrf.w_graph * ((*deg).min(3) as f64 / 3.0);
            }
        }

        let mut ranked: Vec<FusedHit> = fused_map.into_values().collect();
        ranked.sort_by(|a, b| {
            b.score
                .total_cmp(&a.score)
                .then_with(|| a.dense_slot.cmp(&b.dense_slot))
        });
        ranked.truncate(req.top_k);

        // Score-gated NULL-vector lexical union rescue lane:
        // Admits unembedded (`emb_state in {1, 2, 4}`) BM25 matches ONLY when they match or beat
        // the best embedded lexical hit (`max_embedded_bm25 * null_rescue_ratio`), preventing
        // mediocre unembedded hits from evicting rank-10 vector results on ordinary queries.
        if rrf.null_rescue_max_slots > 0
            && let Some(ref br) = bm_res
        {
            let mut rescue_cands: Vec<&Bm25Hit> = Vec::new();
            let mut seen_r: HashSet<u32> = ranked.iter().map(|h| h.dense_slot).collect();
            for h in &br.null_vector_hits {
                if rescue_cands.len() >= rrf.null_rescue_max_slots {
                    break;
                }
                if seen_r.contains(&h.dense_slot) {
                    continue;
                }
                let passes_gate = h.score >= rrf.null_rescue_min_bm25
                    && (max_embedded_bm25 <= 0.0
                        || h.score >= max_embedded_bm25 * rrf.null_rescue_ratio);
                if passes_gate {
                    seen_r.insert(h.dense_slot);
                    rescue_cands.push(h);
                }
            }
            if !rescue_cands.is_empty() && req.top_k > 0 {
                // Admit 1 slot for strong NULL-vector lexical hits (>= null_rescue_ratio * max_bm25),
                // and allow a 2nd slot only when a second NULL-vector hit is near-top (>= 0.85 * max_bm25).
                // Never evict an embedded hit whose own BM25 score already beats the rescue candidate.
                let mut admitted: Vec<&Bm25Hit> = Vec::with_capacity(2);
                admitted.push(rescue_cands[0]);
                if rescue_cands.len() >= 2
                    && (max_bm25 <= 0.0 || rescue_cands[1].score >= max_bm25 * 0.85)
                {
                    admitted.push(rescue_cands[1]);
                }
                let n_res = admitted.len().min(req.top_k);
                let tail_start = req.top_k.saturating_sub(n_res);
                for (r_idx, rc) in admitted.into_iter().take(n_res).enumerate() {
                    let hit = FusedHit {
                        dense_slot: rc.dense_slot,
                        chunk_id: rc.chunk_id,
                        score: rrf.w_lex / (rrf.k_lex + (r_idx as f64) + 1.0),
                        vec_rank: None,
                        lex_rank: Some(r_idx + 1),
                        vec_cosine: None,
                        bm25_score: Some(rc.score),
                        from_null_vector_rescue: true,
                    };
                    if ranked.len() < req.top_k {
                        ranked.push(hit);
                    } else {
                        let dst = tail_start + r_idx;
                        let dominated_by_embedded = ranked[dst]
                            .bm25_score
                            .is_some_and(|b| b > rc.score);
                        if !dominated_by_embedded {
                            ranked[dst] = hit;
                        }
                    }
                }
            }
        }

        let rrf_merge_ms = prep_ms + t_merge.elapsed().as_secs_f64() * 1000.0;

        Ok(QueryResponse {
            hits: ranked,
            snapshot_lsn: snap.durable_lsn,
            used_exact_vector_fallback: used_exact,
            clusters_probed,
            bm25_stats,
            fp16_preads_delta: self.vector.fp16.pread_count() - preads_before,
            timing: QueryTimingBreakdown {
                roaring_prefilter_ms,
                bm25_ms,
                ivfpq_ms,
                fp16_rerank_ms,
                vector_total_ms: vec_ms,
                csr_1hop_ms,
                rrf_merge_ms,
                total_ms: t_total.elapsed().as_secs_f64() * 1000.0,
            },
        })
    }

    /// Runs streaming bounded-RAM Tier-2 BM25 compaction (collapsing multiple immutable
    /// segments + L0 into one single compact length-ordered Block-Max WAND base segment
    /// with cooperative cancellation, I/O rate-limiting, atomic manifest swap + fsync,
    /// and zero reader stalls!).
    pub fn compact_tier2(
        &self,
        io_rate_limit_bps: u64,
    ) -> Result<serde_json::Value, WalError> {
        if self.cfg.wal.read_only {
            return Err(WalError::InvalidOp(
                "read_only engine refuses compact_tier2".into(),
            ));
        }
        let t0 = Instant::now();
        let segs_before = self.bm25.segment_count();
        let purged = self.purged_slots.read().unwrap().clone();
        let (mgen, lsn) = self.bm25.compact_tier2(io_rate_limit_bps, &purged)?;
        let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
        Ok(serde_json::json!({
            "manifest_gen": mgen,
            "checkpoint_lsn": lsn.get(),
            "segments_before": segs_before,
            "segments_after": self.bm25.segment_count(),
            "elapsed_ms": elapsed_ms,
            "io_rate_limit_bps": io_rate_limit_bps,
            "tier2_compaction_count": self.bm25.tier2_compactions_completed(),
        }))
    }

    pub fn compact_and_checkpoint(&self, merge_all_bm25: bool) -> Result<(u64, Lsn), WalError> {
        if self.cfg.wal.read_only {
            return Err(WalError::InvalidOp(
                "read_only engine refuses compact_and_checkpoint".into(),
            ));
        }
        let _cp_guard = self.checkpoint_lock.lock().unwrap();
        let _purge_guard = self.purge_lock.read().unwrap();
        // Sample the highest LSN guaranteed applied across ALL in-memory derived views BEFORE flushing,
        // so concurrent writers committing mid-checkpoint remain safely in wal_tail_ops!
        let safe_lsn = self.safe_applied_lsn();
        let (pe, ge) = self.wal.epochs();
        let purged = self.purged_slots.read().unwrap().clone();
        let (mgen, bm_lsn) = self.bm25.flush_and_compact(merge_all_bm25, &purged)?;
        let _ = self.meta.checkpoint_flush(self.wal.fs().as_ref())?;
        self.roaring.persist_acl_and_live_updates()?;
        self.acl.persist(pe, ge)?;
        self.csr.persist_deltas()?;
        self.vector.persist_l0()?;
        self.facts.persist()?;
        self.v355.persist(safe_lsn.get())?;
        self.wal.fs().sync_dir(Path::new(""))?;
        let cp_lsn = if self.bm25.l0_chunk_count() > 0 && bm_lsn < safe_lsn {
            bm_lsn
        } else {
            safe_lsn
        };
        let _reclaimed = self.wal.mark_checkpointed(cp_lsn, mgen)?;
        self.acl.invalidate_cache();
        Ok((mgen, cp_lsn))
    }

    /// Commits a v355 authoritative domain mutation atomically through the single-LSN WAL
    /// with fail-closed CAS (`expected_revision`), exactly-once `request_id` deduplication
    /// across crashes/restarts/WAL-scrubs, and zero-canary purge handling.
    pub fn apply_v355_op(
        &self,
        op: V355MutationOp,
        request_id: Option<String>,
    ) -> Result<(serde_json::Value, u64, bool), WalError> {
        self.apply_v355_op_for_caller(None, op, request_id)
    }

    pub fn apply_v355_op_for_caller(
        &self,
        caller_id: Option<&str>,
        op: V355MutationOp,
        request_id: Option<String>,
    ) -> Result<(serde_json::Value, u64, bool), WalError> {
        let _v355_guard = self.v355_write_lock.lock().unwrap();
        if let Some(caller) = caller_id
            && !Self::is_privileged_admin_caller(Some(caller))
        {
            let snap = self.snapshot();
            if self.acl.is_principal_revoked(caller, &snap) {
                return Err(WalError::InvalidOp(format!(
                    "forbidden: caller {caller:?} has been revoked"
                )));
            }
            if let Err(msg) = self.v355.check_non_admin_caller_mutation(caller, &op) {
                return Err(WalError::InvalidOp(format!("forbidden: {msg}")));
            }
        }
        if let Some(ref rid) = request_id
            && let Some(existing) = self.v355.lookup_committed_request(rid)
        {
            let incoming_sha = crate::v355_state::canonical_op_sha256(&op);
            if existing.payload_sha256.as_deref() != Some(incoming_sha.as_str()) {
                return Err(WalError::IdempotencyConflict(format!(
                    "v355 request_id {rid} already committed with a different payload"
                )));
            }
            return Ok((existing.result_json, existing.lsn, true));
        }
        if let Err(msg) = self.v355.check_preconditions(&op) {
            return Err(WalError::InvalidOp(msg));
        }
        let is_v355_purge = matches!(
            op,
            V355MutationOp::PurgePage { .. } | V355MutationOp::PurgeFact { .. }
        );
        let payload_json =
            serde_json::to_string(&op).map_err(|e| WalError::InvalidOp(e.to_string()))?;
        let wal_op = WalOp::V355Mutation {
            request_id: request_id.clone(),
            payload_json,
        };
        if is_v355_purge {
            let _purge_guard = self.purge_lock.write().unwrap();
            let receipt = self.wal.commit_op(wal_op)?;
            if receipt.idempotent_replay {
                let res = request_id
                    .as_deref()
                    .and_then(|rid| self.v355.lookup_committed_request(rid))
                    .map(|c| c.result_json)
                    .unwrap_or_else(|| serde_json::json!({ "idempotent_replay": true, "lsn": receipt.lsn.get() }));
                return Ok((res, receipt.lsn.get(), true));
            }
            let mut pp = load_pending_purges(&self.root)?;
            pp.scrub_up_to_lsn = pp.scrub_up_to_lsn.max(receipt.lsn.get());
            save_pending_purges(self.wal.fs().as_ref(), &pp)?;

            let res = self
                .v355
                .apply_committed(op, receipt.lsn.get(), request_id.as_deref());

            // Durably flush ALL surviving state + scrubbed v355 state BEFORE scrubbing WAL segments
            // so ZERO purged v355 canary bytes remain in WAL frames!
            let purged = self.purged_slots.read().unwrap().clone();
            let _ = self.bm25.flush_and_compact_uncancellable(false, &purged)?;
            let _ = self.meta.checkpoint_flush(self.wal.fs().as_ref())?;
            self.roaring.persist_acl_and_live_updates()?;
            let (pe, ge) = self.wal.epochs();
            self.acl.persist(pe, ge)?;
            self.csr.persist_deltas()?;
            self.vector.persist_l0()?;
            self.facts.persist()?;
            self.v355.persist(receipt.lsn.get())?;
            self.v355.mark_wal_scrubbed(receipt.lsn.get())?;
            self.wal.fs().sync_dir(Path::new(""))?;

            self.wal.physical_scrub_wal(receipt.lsn)?;
            clear_pending_purges(&self.root, self.wal.fs().as_ref())?;
            self.acl.invalidate_cache();
            Ok((res, receipt.lsn.get(), false))
        } else {
            let _purge_guard = self.purge_lock.read().unwrap();
            let _flight = self.begin_write_flight();
            let receipt = self.wal.commit_op(wal_op)?;
            if receipt.idempotent_replay {
                let res = request_id
                    .as_deref()
                    .and_then(|rid| self.v355.lookup_committed_request(rid))
                    .map(|c| c.result_json)
                    .unwrap_or_else(|| serde_json::json!({ "idempotent_replay": true, "lsn": receipt.lsn.get() }));
                return Ok((res, receipt.lsn.get(), true));
            }
            let res = self
                .v355
                .apply_committed(op, receipt.lsn.get(), request_id.as_deref());
            Ok((res, receipt.lsn.get(), false))
        }
    }

    pub fn get_write_request(&self, request_id: &str) -> WriteRequestReceiptV2 {
        self.wal.get_write_request(request_id)
    }

    pub fn downgrade_to_v1(&self) -> Result<DowngradeToV1Receipt, WalError> {
        self.compact_and_checkpoint(true)?;
        let live = self.meta.slot_count() as u64;
        self.wal.downgrade_to_v1(live)
    }

    pub fn verify_integrity(&self) -> io::Result<serde_json::Value> {
        if self.torn_tail_fenced {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "integrity check failed: WAL torn tail was fenced on open",
            ));
        }
        if self.pending_purges_unscrubbed {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "integrity check failed: pending physical purges remain unscrubbed on disk",
            ));
        }
        let snap = self.snapshot();
        let (batches, ops, wal_bytes, segs) = self.wal.stats();
        let meta_fmt = self.wal.format_meta();
        let live_pages = self.roaring.live_pages(&snap)?.len();
        Ok(serde_json::json!({
            "ok": true,
            "torn_tail_fenced": self.torn_tail_fenced,
            "pending_purges_unscrubbed": self.pending_purges_unscrubbed,
            "format_version": meta_fmt.format_version,
            "segment_manifest_version": meta_fmt.segment_manifest_version,
            "durable_lsn": snap.durable_lsn.get(),
            "checkpoint_lsn": snap.checkpoint_lsn.get(),
            "policy_epoch": snap.policy_epoch,
            "caller_grant_epoch": snap.caller_grant_epoch,
            "live_pages": live_pages,
            "slot_count": self.meta.slot_count(),
            "bm25_segments": self.bm25.segment_count(),
            "bm25_l0_chunks": self.bm25.l0_chunk_count(),
            "csr_edges_approx": self.csr.live_edge_count_approx(),
            "fp16_vectors": self.vector.fp16.num_vectors(),
            "l0_vectors": self.vector.l0_vector_count(),
            "wal_batches": batches,
            "wal_ops": ops,
            "wal_bytes_written": wal_bytes,
            "wal_segments": segs,
            "fp16_pread_count": self.vector.fp16.pread_count(),
        }))
    }
}

fn update_len_prefixed(h: &mut Sha256, bytes: &[u8]) {
    h.update((bytes.len() as u64).to_le_bytes());
    h.update(bytes);
}

fn compute_put_page_payload_sha256(input: &PutPageInput) -> String {
    let mut h = Sha256::new();
    h.update(b"put_page_v2");
    update_len_prefixed(&mut h, input.source_id.as_bytes());
    update_len_prefixed(&mut h, input.slug.as_bytes());
    update_len_prefixed(&mut h, input.title.as_bytes());
    update_len_prefixed(&mut h, input.page_type.as_bytes());
    update_len_prefixed(&mut h, input.body.as_bytes());
    h.update(input.acl_ref.to_le_bytes());
    h.update([u8::from(input.is_public_world)]);
    match &input.member_owner_id {
        Some(m) => {
            h.update([1_u8]);
            update_len_prefixed(&mut h, m.as_bytes());
        }
        None => h.update([0_u8]),
    }
    match input.dense_slot {
        Some(slot) => {
            h.update([1_u8]);
            h.update(slot.to_le_bytes());
        }
        None => h.update([0_u8]),
    }
    h.update((input.chunks.len() as u64).to_le_bytes());
    for (_, sec, emb_state, text, vec_opt) in &input.chunks {
        h.update(sec.to_le_bytes());
        h.update([*emb_state]);
        update_len_prefixed(&mut h, text.as_bytes());
        match vec_opt {
            Some(vb) => {
                h.update([1_u8]);
                update_len_prefixed(&mut h, vb);
            }
            None => h.update([0_u8]),
        }
    }
    h.update((input.edge_deltas.len() as u64).to_le_bytes());
    for ed in &input.edge_deltas {
        h.update(ed.src_slot.to_le_bytes());
        h.update(ed.dst_slot.to_le_bytes());
        h.update([ed.kind as u8, ed.op as u8]);
    }
    let dig: [u8; 32] = h.finalize().into();
    dig.iter().map(|b| format!("{b:02x}")).collect()
}

fn derive_uuid(root: &Path) -> [u8; 16] {
    let mut h = Sha256::new();
    h.update(root.to_string_lossy().as_bytes());
    let d: [u8; 32] = h.finalize().into();
    d[0..16].try_into().unwrap()
}

pub fn make_unit_fp16_vector(seed: u64) -> ([f32; DIM], Vec<u8>) {
    let mut v = [0.0_f32; DIM];
    let mut x = seed ^ 0x9E37_79B9_7F4A_7C15;
    let mut norm2 = 0.0_f64;
    for slot in v.iter_mut() {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        let f = ((x & 0xFFFF) as f32 / 32768.0) - 1.0;
        *slot = f;
        norm2 += f64::from(f) * f64::from(f);
    }
    let inv = (1.0 / norm2.sqrt().max(1e-12)) as f32;
    for slot in v.iter_mut() {
        *slot *= inv;
    }
    let bytes = encode_f32_slice_to_fp16(&v);
    (v, bytes)
}

#[cfg(test)]
mod gate2a_tests {
    use super::*;
    use gbrain_meta_graph::{EMB_NULL, EMB_READY};

    #[test]
    fn null_vector_rescue_gate_prevents_weak_eviction_and_rescues_bm25_winner() {
        let tmp = std::env::temp_dir().join(format!("gbrain_null_rescue_gate_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let eng = IntegratedEngine::open_or_create(&tmp, EngineOpenConfig::default()).unwrap();

        let (qv, qbytes) = make_unit_fp16_vector(42);
        // 12 embedded pages matching "quantum lattice photon" strongly + strong cosine
        for i in 0..12_u64 {
            let pid = i + 1;
            let cid = 100 + i;
            eng.put_page(PutPageInput {
                dense_slot: None,
                page_id: Some(pid),
                source_id: "test".into(),
                slug: format!("emb-{pid}"),
                title: format!("emb-{pid}"),
                page_type: "paper".into(),
                body: "quantum lattice photon".into(),
                acl_ref: 0,
                is_public_world: true,
                member_owner_id: None,
                chunks: vec![(
                    cid,
                    0,
                    EMB_READY,
                    "quantum lattice photon quantum lattice".into(),
                    Some(qbytes.clone()),
                )],
                edge_deltas: Vec::new(),
                request_id: None,
            })
            .unwrap();
        }
        // Weak NULL-vector chunk matching only 1/3 terms (BM25 < max_embedded_bm25)
        eng.put_page(PutPageInput {
            dense_slot: None,
            page_id: Some(100),
            source_id: "test".into(),
            slug: "weak-null".into(),
            title: "weak-null".into(),
            page_type: "paper".into(),
            body: "quantum noise filler words extra padding".into(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![(
                9001,
                0,
                EMB_NULL,
                "quantum noise filler words extra padding".into(),
                None,
            )],
            edge_deltas: Vec::new(),
            request_id: None,
        })
        .unwrap();
        // Strong NULL-vector chunk matching unique lexical query terms (BM25 >= max_embedded_bm25)
        eng.put_page(PutPageInput {
            dense_slot: None,
            page_id: Some(101),
            source_id: "test".into(),
            slug: "strong-null".into(),
            title: "strong-null".into(),
            page_type: "paper".into(),
            body: "hyperbolic quasicrystal monopole resonance".into(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![(
                9002,
                0,
                EMB_NULL,
                "hyperbolic quasicrystal monopole resonance quantum".into(),
                None,
            )],
            edge_deltas: Vec::new(),
            request_id: None,
        })
        .unwrap();

        // 1) Normal query: weak NULL chunk (9001) MUST NOT displace embedded top-10!
        let r_norm = eng.query(&QueryRequest {
            text: Some("quantum lattice photon".into()),
            vector: Some(qv),
            mode: QueryMode::Hybrid,
            top_k: 10,
            ..Default::default()
        }).unwrap();
        assert_eq!(r_norm.hits.len(), 10);
        assert!(r_norm.hits.iter().all(|h| h.chunk_id != 9001), "weak NULL chunk evicted embedded hit!");

        // 2) Unembedded lexical-winner query: strong NULL chunk (9002) MUST be rescued into top-10!
        let r_resc = eng.query(&QueryRequest {
            text: Some("hyperbolic quasicrystal monopole resonance".into()),
            vector: Some(qv),
            mode: QueryMode::Hybrid,
            top_k: 10,
            ..Default::default()
        }).unwrap();
        assert!(r_resc.hits.iter().any(|h| h.chunk_id == 9002), "strong NULL chunk was not rescued!");

        // 3) null_rescue_max_slots == 0 MUST inject zero NULL chunks (off-by-one guard)!
        let r_zero = eng.query(&QueryRequest {
            text: Some("hyperbolic quasicrystal monopole resonance".into()),
            vector: Some(qv),
            mode: QueryMode::Hybrid,
            top_k: 10,
            rrf: RrfCalibration {
                null_rescue_max_slots: 0,
                ..Default::default()
            },
            ..Default::default()
        }).unwrap();
        assert!(r_zero.hits.iter().all(|h| h.chunk_id != 9002), "null_rescue_max_slots=0 still injected NULL chunk!");

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn public_world_idf_authorized_member_retrieves_private_only_tokens_without_leakage() {
        let tmp = std::env::temp_dir().join(format!("gbrain_pub_idf_priv_tok_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let eng = IntegratedEngine::open_or_create(&tmp, EngineOpenConfig::default()).unwrap();

        // Register ACL policies: acl_ref=0 public world; acl_ref=7 private to member:alice only
        let alice_set: std::collections::BTreeSet<String> =
            ["member:alice".to_string()].into_iter().collect();
        eng.update_policy(
            0,
            AclPolicyRule {
                acl_ref: 0,
                is_public_world: true,
                allowed_principals: std::collections::BTreeSet::new(),
            },
            Vec::new(),
        )
        .unwrap();
        eng.update_policy(
            7,
            AclPolicyRule {
                acl_ref: 7,
                is_public_world: false,
                allowed_principals: alice_set.clone(),
            },
            Vec::new(),
        )
        .unwrap();

        let (qv_pub, qb_pub) = make_unit_fp16_vector(101);
        let (qv_priv, qb_priv) = make_unit_fp16_vector(202);

        // Public pages (contain sharedpublicterm, NEVER contain aliceonlysecret)
        for i in 0..10_u64 {
            eng.put_page(PutPageInput {
                dense_slot: None,
                page_id: Some(i + 1),
                source_id: "public".into(),
                slug: format!("pub-{i}"),
                title: format!("pub-{i}"),
                page_type: "note".into(),
                body: "sharedpublicterm baseline world corpus".into(),
                acl_ref: 0,
                is_public_world: true,
                member_owner_id: None,
                chunks: vec![(
                    100 + i,
                    0,
                    EMB_READY,
                    "sharedpublicterm baseline world corpus".into(),
                    Some(qb_pub.clone()),
                )],
                edge_deltas: Vec::new(),
                request_id: None,
            })
            .unwrap();
        }

        // Measure public score for sharedpublicterm BEFORE adding any private pages
        let pub_score_before = eng
            .query(&QueryRequest {
                text: Some("sharedpublicterm".into()),
                mode: QueryMode::Lexical,
                top_k: 5,
                caller_id: Some("member:bob".into()),
                public_world_idf: true,
                use_graph_boost: false,
                parallel_hybrid: false,
                ..Default::default()
            })
            .unwrap()
            .hits[0]
            .score;

        // Private page owned by member:alice containing a private-only token (df_public == 0!)
        let (alice_slot, _) = eng
            .put_page(PutPageInput {
                dense_slot: None,
                page_id: Some(500),
                source_id: "private".into(),
                slug: "alice-secret-note".into(),
                title: "Alice Secret".into(),
                page_type: "note".into(),
                body: "aliceonlysecret sharedpublicterm confidential roadmap".into(),
                acl_ref: 7,
                is_public_world: false,
                member_owner_id: Some("member:alice".into()),
                chunks: vec![(
                    5001,
                    0,
                    EMB_READY,
                    "aliceonlysecret sharedpublicterm confidential roadmap".into(),
                    Some(qb_priv.clone()),
                )],
                edge_deltas: Vec::new(),
                request_id: None,
            })
            .unwrap();
        eng.update_policy(
            7,
            AclPolicyRule {
                acl_ref: 7,
                is_public_world: false,
                allowed_principals: alice_set.clone(),
            },
            vec![alice_slot],
        )
        .unwrap();

        // Check BOTH in-L0 AND post-compaction on-disk segment!
        for stage in ["l0", "compacted"] {
            if stage == "compacted" {
                eng.compact_and_checkpoint(false).unwrap();
            }

            // (a) Authorized member:alice MUST retrieve her private doc on private-only token (Lexical AND Hybrid)!
            let alice_lex = eng
                .query(&QueryRequest {
                    text: Some("aliceonlysecret".into()),
                    mode: QueryMode::Lexical,
                    top_k: 5,
                    caller_id: Some("member:alice".into()),
                    public_world_idf: true,
                    use_graph_boost: false,
                    parallel_hybrid: false,
                    ..Default::default()
                })
                .unwrap();
            assert!(
                alice_lex.hits.iter().any(|h| h.chunk_id == 5001),
                "[{stage}] authorized member:alice MUST find her own private-only token via BM25, got {:?}",
                alice_lex.hits
            );

            let alice_hyb = eng
                .query(&QueryRequest {
                    text: Some("aliceonlysecret".into()),
                    vector: Some(qv_priv),
                    mode: QueryMode::Hybrid,
                    top_k: 5,
                    caller_id: Some("member:alice".into()),
                    public_world_idf: true,
                    use_graph_boost: true,
                    parallel_hybrid: true,
                    ..Default::default()
                })
                .unwrap();
            assert!(
                alice_hyb.hits.iter().any(|h| h.chunk_id == 5001),
                "[{stage}] authorized member:alice MUST find her private-only token via Hybrid"
            );

            // (b) Unauthorized member:bob and anonymous world caller MUST get [] on private-only token!
            for unauth in ["member:bob", "world"] {
                let unauth_lex = eng
                    .query(&QueryRequest {
                        text: Some("aliceonlysecret".into()),
                        mode: QueryMode::Lexical,
                        top_k: 5,
                        caller_id: Some(unauth.into()),
                        public_world_idf: true,
                        use_graph_boost: false,
                        parallel_hybrid: false,
                        ..Default::default()
                    })
                    .unwrap();
                assert!(
                    unauth_lex.hits.is_empty(),
                    "[{stage}] unauthorized {unauth} leaked private-only token hits: {:?}",
                    unauth_lex.hits
                );

                // (c) Public scores MUST be 0.0 ULP unchanged despite private docs containing sharedpublicterm!
                let pub_after = eng
                    .query(&QueryRequest {
                        text: Some("sharedpublicterm".into()),
                        mode: QueryMode::Lexical,
                        top_k: 5,
                        caller_id: Some(unauth.into()),
                        public_world_idf: true,
                        use_graph_boost: false,
                        parallel_hybrid: false,
                        ..Default::default()
                    })
                    .unwrap();
                assert!(pub_after.hits.iter().all(|h| h.chunk_id != 5001));
                assert!(
                    (pub_after.hits[0].score - pub_score_before).abs() < 1e-12,
                    "[{stage}] {unauth} public IDF drifted: before={pub_score_before} after={}",
                    pub_after.hits[0].score
                );
            }
        }

        // (d) Private-only brain (0 public docs): member:alice still finds her private doc, bob gets []!
        let tmp_priv = std::env::temp_dir().join(format!("gbrain_all_priv_idf_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp_priv);
        let priv_only = IntegratedEngine::open_or_create(&tmp_priv, EngineOpenConfig::default()).unwrap();
        let (s0, _) = priv_only
            .put_page(PutPageInput {
                dense_slot: None,
                page_id: Some(1),
                source_id: "private".into(),
                slug: "only-priv".into(),
                title: "Only Priv".into(),
                page_type: "note".into(),
                body: "soleprivatetoken isolated brain".into(),
                acl_ref: 7,
                is_public_world: false,
                member_owner_id: Some("member:alice".into()),
                chunks: vec![(777, 0, EMB_READY, "soleprivatetoken isolated brain".into(), Some(qb_priv))],
                edge_deltas: Vec::new(),
                request_id: None,
            })
            .unwrap();
        priv_only
            .update_policy(
                7,
                AclPolicyRule {
                    acl_ref: 7,
                    is_public_world: false,
                    allowed_principals: alice_set,
                },
                vec![s0],
            )
            .unwrap();
        let a_res = priv_only
            .query(&QueryRequest {
                text: Some("soleprivatetoken".into()),
                mode: QueryMode::Lexical,
                top_k: 5,
                caller_id: Some("member:alice".into()),
                public_world_idf: true,
                use_graph_boost: false,
                parallel_hybrid: false,
                ..Default::default()
            })
            .unwrap();
        assert!(a_res.hits.iter().any(|h| h.chunk_id == 777), "private-only brain must still match authorized member");
        let b_res = priv_only
            .query(&QueryRequest {
                text: Some("soleprivatetoken".into()),
                mode: QueryMode::Lexical,
                top_k: 5,
                caller_id: Some("member:bob".into()),
                public_world_idf: true,
                use_graph_boost: false,
                parallel_hybrid: false,
                ..Default::default()
            })
            .unwrap();
        assert!(b_res.hits.is_empty(), "private-only brain leaked to unauthorized member:bob");
        let _ = qv_pub;
        let _ = std::fs::remove_dir_all(&tmp);
        let _ = std::fs::remove_dir_all(&tmp_priv);
    }

    #[test]
    fn acl_cache_freshness_across_put_page_public_and_private_isolation() {
        let tmp = std::env::temp_dir().join(format!("gbrain_acl_cache_fresh_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let eng = IntegratedEngine::open_or_create(&tmp, EngineOpenConfig::default()).unwrap();

        let mut alice_set = std::collections::BTreeSet::new();
        alice_set.insert("member:alice".to_string());
        eng.update_policy(
            7,
            AclPolicyRule {
                acl_ref: 7,
                is_public_world: false,
                allowed_principals: alice_set,
            },
            Vec::new(),
        )
        .unwrap();

        let (r0, _) = eng
            .put_page(PutPageInput {
                dense_slot: Some(0),
                page_id: Some(10),
                source_id: "public".into(),
                slug: "turn-0".into(),
                title: "Turn 0".into(),
                page_type: "note".into(),
                body: "turnzero public alpha".into(),
                acl_ref: 0,
                is_public_world: true,
                member_owner_id: None,
                chunks: vec![(100, 0, EMB_NULL, "turnzero public alpha".into(), None)],
                edge_deltas: Vec::new(),
                request_id: None,
            })
            .unwrap();

        // Populate Policy5AclCache for __world__, member:alice, and member:bob
        assert!(eng.get_page("turn-0", Some("__world__")).unwrap().is_some());
        assert!(eng.get_page("turn-0", Some("member:alice")).unwrap().is_some());
        assert!(eng.get_page("turn-0", Some("member:bob")).unwrap().is_some());

        // Turn 1: put_page(r1, public) WITHOUT any policy/grant epoch change
        let (r1, _) = eng
            .put_page(PutPageInput {
                dense_slot: Some(1),
                page_id: Some(11),
                source_id: "public".into(),
                slug: "turn-1".into(),
                title: "Turn 1".into(),
                page_type: "note".into(),
                body: "turnone public beta".into(),
                acl_ref: 0,
                is_public_world: true,
                member_owner_id: None,
                chunks: vec![(101, 0, EMB_NULL, "turnone public beta".into(), None)],
                edge_deltas: Vec::new(),
                request_id: None,
            })
            .unwrap();

        assert!(
            eng.get_page("turn-1", Some("__world__")).unwrap().is_some(),
            "stale Policy5AclCache hid newly written public page r1 (slot {r1}) from __world__"
        );
        let q_r1 = eng
            .query(&QueryRequest {
                text: Some("turnone".into()),
                mode: QueryMode::Lexical,
                top_k: 5,
                caller_id: Some("__world__".into()),
                use_graph_boost: false,
                parallel_hybrid: false,
                ..Default::default()
            })
            .unwrap();
        assert!(
            q_r1.hits.iter().any(|h| h.dense_slot == r1),
            "stale Policy5AclCache hid newly written public page r1 from __world__ lexical query"
        );
        assert!(eng.get_page("turn-1", Some("member:alice")).unwrap().is_some());

        // Turn 2: put_page(r2, private to member:alice) — MUST stay invisible to __world__ & member:bob, visible to member:alice!
        let (r2, _) = eng
            .put_page(PutPageInput {
                dense_slot: Some(2),
                page_id: Some(12),
                source_id: "private".into(),
                slug: "turn-2-priv".into(),
                title: "Turn 2 Private".into(),
                page_type: "note".into(),
                body: "turntwo secretgamma private".into(),
                acl_ref: 7,
                is_public_world: false,
                member_owner_id: Some("member:alice".into()),
                chunks: vec![(102, 0, EMB_NULL, "turntwo secretgamma private".into(), None)],
                edge_deltas: Vec::new(),
                request_id: None,
            })
            .unwrap();

        assert!(
            eng.get_page("turn-2-priv", Some("__world__")).unwrap().is_none(),
            "private page r2 leaked to __world__ via get_page"
        );
        assert!(
            eng.get_page("turn-2-priv", Some("member:bob")).unwrap().is_none(),
            "private page r2 leaked to member:bob via get_page"
        );
        assert!(
            eng.get_page("turn-2-priv", Some("member:alice")).unwrap().is_some(),
            "private page r2 was hidden from authorized member:alice"
        );
        for unauthorized in ["__world__", "member:bob"] {
            let q_unauth = eng
                .query(&QueryRequest {
                    text: Some("secretgamma".into()),
                    mode: QueryMode::Lexical,
                    top_k: 5,
                    caller_id: Some(unauthorized.into()),
                    use_graph_boost: false,
                    parallel_hybrid: false,
                    ..Default::default()
                })
                .unwrap();
            assert!(
                q_unauth.hits.is_empty(),
                "private page r2 leaked to {unauthorized} via query: {:?}",
                q_unauth.hits
            );
        }
        let q_alice = eng
            .query(&QueryRequest {
                text: Some("secretgamma".into()),
                mode: QueryMode::Lexical,
                top_k: 5,
                caller_id: Some("member:alice".into()),
                use_graph_boost: false,
                parallel_hybrid: false,
                ..Default::default()
            })
            .unwrap();
        assert!(
            q_alice.hits.iter().any(|h| h.dense_slot == r2),
            "authorized member:alice failed to retrieve private page r2 via query"
        );

        // Turn 3: downgrade r0 from public -> private via put_page WITHOUT policy epoch bump
        eng.put_page(PutPageInput {
            dense_slot: Some(r0),
            page_id: Some(10),
            source_id: "private".into(),
            slug: "turn-0".into(),
            title: "Turn 0 Now Private".into(),
            page_type: "note".into(),
            body: "turnzero now private".into(),
            acl_ref: 7,
            is_public_world: false,
            member_owner_id: Some("member:alice".into()),
            chunks: vec![(103, 0, EMB_NULL, "turnzero now private".into(), None)],
            edge_deltas: Vec::new(),
            request_id: None,
        })
        .unwrap();
        assert!(
            eng.get_page("turn-0", Some("__world__")).unwrap().is_none(),
            "downgraded page r0 leaked to __world__ from stale ACL cache"
        );
        assert!(
            eng.get_page("turn-0", Some("member:bob")).unwrap().is_none(),
            "downgraded page r0 leaked to member:bob from stale ACL cache"
        );
        assert!(
            eng.get_page("turn-0", Some("member:alice")).unwrap().is_some(),
            "downgraded page r0 hidden from authorized member:alice"
        );

        // Turn 4: delete r1 -> immediately invisible to __world__
        eng.delete_page(r1, None).unwrap();
        assert!(eng.get_page("turn-1", Some("__world__")).unwrap().is_none());

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn cond01_update_policy_empty_and_partial_affected_slots_demotes_across_all_three_states() {
        let tmp = std::env::temp_dir().join(format!("gbrain_cond01_acl_demote_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let eng = IntegratedEngine::open_or_create(&tmp, EngineOpenConfig::default()).unwrap();

        let (qv, qb) = make_unit_fp16_vector(901);
        // Seed a public anchor page on acl_ref=0 for public_world_idf stability check
        eng.put_page(PutPageInput {
            dense_slot: Some(0),
            page_id: Some(1),
            source_id: "public".into(),
            slug: "anchor-public".into(),
            title: "Anchor Public".into(),
            page_type: "note".into(),
            body: "cond01anchor sharedword baseline public".into(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![(10, 0, EMB_READY, "cond01anchor sharedword baseline public".into(), Some(qb.clone()))],
            edge_deltas: Vec::new(),
            request_id: None,
        })
        .unwrap();

        // Register acl_ref=7 initially public_world=true, then put TWO uncheckpointed WAL-tail pages on acl_ref=7
        eng.update_policy(
            7,
            AclPolicyRule {
                acl_ref: 7,
                is_public_world: true,
                allowed_principals: std::collections::BTreeSet::new(),
            },
            Vec::new(),
        )
        .unwrap();

        let (s1, _) = eng
            .put_page(PutPageInput {
                dense_slot: Some(1),
                page_id: Some(2),
                source_id: "ops".into(),
                slug: "demote-target-1".into(),
                title: "Demote Target 1".into(),
                page_type: "note".into(),
                body: "cond01secretalpha sharedword restricted target one".into(),
                acl_ref: 7,
                is_public_world: true,
                member_owner_id: Some("member:alice".into()),
                chunks: vec![(11, 0, EMB_READY, "cond01secretalpha sharedword restricted target one".into(), Some(qb.clone()))],
                edge_deltas: Vec::new(),
                request_id: None,
            })
            .unwrap();
        let (s2, _) = eng
            .put_page(PutPageInput {
                dense_slot: Some(2),
                page_id: Some(3),
                source_id: "ops".into(),
                slug: "demote-target-2".into(),
                title: "Demote Target 2".into(),
                page_type: "note".into(),
                body: "cond01secretbeta sharedword restricted target two".into(),
                acl_ref: 7,
                is_public_world: true,
                member_owner_id: Some("member:alice".into()),
                chunks: vec![(12, 0, EMB_READY, "cond01secretbeta sharedword restricted target two".into(), Some(qb.clone()))],
                edge_deltas: Vec::new(),
                request_id: None,
            })
            .unwrap();

        // Warm Policy5AclCache while acl_ref=7 is public
        assert!(eng.get_page("demote-target-1", Some("__world__")).unwrap().is_some());
        assert!(eng.get_page("demote-target-1", Some("member:bob")).unwrap().is_some());
        assert!(eng.get_page("demote-target-2", Some("__world__")).unwrap().is_some());

        // Demote acl_ref=7 from is_public_world=true -> false with EMPTY affected_slots=[]!
        let mut alice_only = std::collections::BTreeSet::new();
        alice_only.insert("member:alice".to_string());
        eng.update_policy(
            7,
            AclPolicyRule {
                acl_ref: 7,
                is_public_world: false,
                allowed_principals: alice_only.clone(),
            },
            Vec::new(),
        )
        .unwrap();

        let assert_state = |e: &IntegratedEngine, stage: &str| {
            for unauth in ["__world__", "member:bob"] {
                assert!(
                    e.get_page("demote-target-1", Some(unauth)).unwrap().is_none(),
                    "[{stage}] COND-01 leak: {unauth} got demote-target-1 via get_page"
                );
                assert!(
                    e.get_page("demote-target-2", Some(unauth)).unwrap().is_none(),
                    "[{stage}] COND-01 leak: {unauth} got demote-target-2 via get_page"
                );
                for (tok, mode, vec_opt) in [
                    ("cond01secretalpha", QueryMode::Lexical, None),
                    ("cond01secretalpha", QueryMode::Hybrid, Some(qv)),
                    ("cond01secretbeta", QueryMode::Lexical, None),
                    ("cond01secretbeta", QueryMode::Hybrid, Some(qv)),
                ] {
                    let r = e
                        .query(&QueryRequest {
                            text: Some(tok.into()),
                            vector: vec_opt,
                            mode,
                            top_k: 5,
                            caller_id: Some(unauth.into()),
                            public_world_idf: true,
                            use_graph_boost: false,
                            parallel_hybrid: false,
                            ..Default::default()
                        })
                        .unwrap();
                    assert!(
                        r.hits.iter().all(|h| h.dense_slot != s1 && h.dense_slot != s2),
                        "[{stage}] COND-01 leak: {unauth} saw demoted slot via {mode:?} ({tok}): {:?}",
                        r.hits
                    );
                }
            }
            // Authorized member:alice MUST retain access via get_page, lexical, AND hybrid!
            let p1 = e.get_page("demote-target-1", Some("member:alice")).unwrap();
            assert!(p1.is_some(), "[{stage}] authorized member:alice lost get_page for demote-target-1");
            assert!(!p1.unwrap().is_public_world, "[{stage}] PageView.is_public_world must be false after demotion");
            let p2 = e.get_page("demote-target-2", Some("member:alice")).unwrap();
            assert!(p2.is_some(), "[{stage}] authorized member:alice lost get_page for demote-target-2");
            assert!(!p2.unwrap().is_public_world, "[{stage}] PageView.is_public_world must be false after demotion");
            for (tok, target_slot) in [("cond01secretalpha", s1), ("cond01secretbeta", s2)] {
                let lr = e
                    .query(&QueryRequest {
                        text: Some(tok.into()),
                        mode: QueryMode::Lexical,
                        top_k: 5,
                        caller_id: Some("member:alice".into()),
                        public_world_idf: true,
                        use_graph_boost: false,
                        parallel_hybrid: false,
                        ..Default::default()
                    })
                    .unwrap();
                assert!(
                    lr.hits.iter().any(|h| h.dense_slot == target_slot),
                    "[{stage}] authorized member:alice lost lexical search for {tok}"
                );
                let hr = e
                    .query(&QueryRequest {
                        text: Some(tok.into()),
                        vector: Some(qv),
                        mode: QueryMode::Hybrid,
                        top_k: 5,
                        caller_id: Some("member:alice".into()),
                        public_world_idf: true,
                        use_graph_boost: false,
                        parallel_hybrid: false,
                        ..Default::default()
                    })
                    .unwrap();
                assert!(
                    hr.hits.iter().any(|h| h.dense_slot == target_slot),
                    "[{stage}] authorized member:alice lost hybrid search for {tok}"
                );
            }
        };

        // State (a): BEFORE checkpoint (uncheckpointed WAL-tail pages)
        assert_state(&eng, "pre_checkpoint");

        // State (b): AFTER checkpoint (in-process before reopen)
        eng.compact_and_checkpoint(false).unwrap();
        assert_state(&eng, "post_checkpoint_pre_reopen");

        // State (c): AFTER clean reopen from disk
        drop(eng);
        let reopened = IntegratedEngine::open_or_create(&tmp, EngineOpenConfig::default()).unwrap();
        assert_state(&reopened, "post_reopen");

        // Bonus: partial affected_slots on reopened post-checkpoint pages (promote -> demote with only [s1], omitting s2!)
        reopened
            .update_policy(
                7,
                AclPolicyRule {
                    acl_ref: 7,
                    is_public_world: true,
                    allowed_principals: std::collections::BTreeSet::new(),
                },
                Vec::new(),
            )
            .unwrap();
        assert!(reopened.get_page("demote-target-1", Some("__world__")).unwrap().is_some());
        assert!(reopened.get_page("demote-target-2", Some("__world__")).unwrap().is_some());
        reopened
            .update_policy(
                7,
                AclPolicyRule {
                    acl_ref: 7,
                    is_public_world: false,
                    allowed_principals: alice_only,
                },
                vec![s1], // intentionally omits s2!
            )
            .unwrap();
        assert_state(&reopened, "partial_slots_pre_checkpoint");
        reopened.compact_and_checkpoint(false).unwrap();
        assert_state(&reopened, "partial_slots_post_checkpoint");
        drop(reopened);
        let reopened2 = IntegratedEngine::open_or_create(&tmp, EngineOpenConfig::default()).unwrap();
        assert_state(&reopened2, "partial_slots_post_reopen");

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
