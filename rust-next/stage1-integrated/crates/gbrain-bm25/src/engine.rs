#![forbid(unsafe_code)]

use crate::segment::{
    BM25_B, BM25_K1, BM25_PLUS_DELTA, Bm25ChunkInput, Bm25Segment, ParsedPostingBlob,
    WandBlockMeta, decode_varint,
};
use crate::tokenizer::{tokenize_query, tokenize_tf};
use gbrain_contract::{ConsistentSnapshot, CrashFailpoint, Lsn};
use gbrain_meta_graph::{EMB_EMPTY, EMB_NULL, EMB_PENDING, EMB_QUARANTINED};
use gbrain_wal::trigger_failpoint;
use roaring::RoaringBitmap;
use serde::{Deserialize, Serialize};
use std::cmp::Ordering as CmpOrd;
use std::collections::{BinaryHeap, HashMap, HashSet};
use std::fs::File;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};

const K1: f64 = BM25_K1;
const B: f64 = BM25_B;
pub const RARE_PUSHDOWN_THRESHOLD: u64 = 512;
const TIER2_BASE_MIN_DOCS: u32 = 25_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompactionMode {
    Background,
    Inline,
    Manual,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CurrentManifest {
    version: u32,
    manifest_gen: u64,
    checkpoint_lsn: u64,
    segments: Vec<String>,
    deleted_slots: Vec<u32>,
}

#[derive(Debug, Clone)]
pub struct Bm25Hit {
    pub chunk_id: u64,
    pub dense_slot: u32,
    pub section_id: u16,
    pub emb_state: u8,
    pub score: f64,
}

#[derive(Debug, Clone, Default)]
pub struct Bm25SearchStats {
    pub blocks_evaluated: u64,
    pub blocks_skipped: u64,
    pub used_rare_pushdown: bool,
    pub enoent_retries: u32,
    pub dead_df_cache_hits: u64,
    pub dead_df_cache_misses: u64,
}

#[derive(Debug, Clone)]
pub struct Bm25SearchResult {
    pub hits: Vec<Bm25Hit>,
    /// Separate score-gated hits for non-ready/NULL-vector chunks (`emb_state in {1, 2, 4}`).
    pub null_vector_hits: Vec<Bm25Hit>,
    pub stats: Bm25SearchStats,
}

#[derive(Debug, Clone)]
pub struct Bm25SearchOptions {
    pub top_k: usize,
    pub public_world_idf: bool,
    pub include_null_vector_lane: bool,
    /// Optional post-build public policy overlay (slots flipped private -> public).
    pub public_added_override: Option<RoaringBitmap>,
    /// Optional post-build private policy overlay (slots flipped public -> private).
    pub public_removed_override: Option<RoaringBitmap>,
    /// Optional authoritative current public-pages bitmap (used with GBBM2504 `public_slots`
    /// to compute exact flips in O(1) Roaring bitwise ops without scanning no-op deltas).
    pub current_public_pages: Option<Arc<RoaringBitmap>>,
}

impl Default for Bm25SearchOptions {
    fn default() -> Self {
        Self {
            top_k: 10,
            public_world_idf: false,
            include_null_vector_lane: true,
            public_added_override: None,
            public_removed_override: None,
            current_public_pages: None,
        }
    }
}

#[inline]
fn effective_is_public(
    slot: u32,
    default_pub: bool,
    snap: &ConsistentSnapshot,
    opts: &Bm25SearchOptions,
) -> bool {
    if let Some(ov) = snap.wal_tail_mask.policy_overrides.get(&slot) {
        return ov.is_public_world;
    }
    if let Some(ref cur_pub) = opts.current_public_pages {
        return cur_pub.contains(slot);
    }
    if opts
        .public_removed_override
        .as_ref()
        .is_some_and(|bm| bm.contains(slot))
    {
        return false;
    }
    if opts
        .public_added_override
        .as_ref()
        .is_some_and(|bm| bm.contains(slot))
    {
        return true;
    }
    default_pub
}

#[derive(Debug, Clone)]
struct L0Chunk {
    chunk_id: u64,
    dense_slot: u32,
    section_id: u16,
    emb_state: u8,
    is_public: bool,
    doc_len: u32,
    terms: Vec<(u64, u16)>,
}

/// Bounded L0 overlay with **overwrite token eviction** so sustained unique-tag churn holds PSS flat.
#[derive(Debug, Default)]
struct L0Overlay {
    slots: HashMap<u32, (Lsn, Vec<L0Chunk>)>,
    inverted: HashMap<u64, HashSet<u32>>,
    deleted_slots: HashMap<u32, Lsn>,
    total_chunks: usize,
    max_lsn: Lsn,
    dead_epoch: u64,
}

impl L0Overlay {
    fn evict_slot_tokens(&mut self, slot: u32) {
        if let Some((_, old_chunks)) = self.slots.remove(&slot) {
            self.total_chunks = self.total_chunks.saturating_sub(old_chunks.len());
            for c in old_chunks {
                for (th, _) in c.terms {
                    if let Some(set) = self.inverted.get_mut(&th) {
                        set.remove(&slot);
                        if set.is_empty() {
                            self.inverted.remove(&th);
                        }
                    }
                }
            }
        }
    }

    fn put_slot(&mut self, slot: u32, lsn: Lsn, chunks: Vec<L0Chunk>) {
        if self.slots.get(&slot).is_some_and(|(cur, _)| *cur >= lsn)
            || self.deleted_slots.get(&slot).is_some_and(|&cur| cur >= lsn)
        {
            return;
        }
        self.evict_slot_tokens(slot);
        self.deleted_slots.remove(&slot);
        for c in &chunks {
            for &(th, _) in &c.terms {
                self.inverted.entry(th).or_default().insert(slot);
            }
        }
        self.total_chunks += chunks.len();
        self.slots.insert(slot, (lsn, chunks));
        if lsn > self.max_lsn {
            self.max_lsn = lsn;
        }
        self.dead_epoch += 1;
    }

    fn delete_slot(&mut self, slot: u32, lsn: Lsn) {
        if self.slots.get(&slot).is_some_and(|(cur, _)| *cur >= lsn)
            || self.deleted_slots.get(&slot).is_some_and(|&cur| cur >= lsn)
        {
            return;
        }
        self.evict_slot_tokens(slot);
        self.deleted_slots.insert(slot, lsn);
        if lsn > self.max_lsn {
            self.max_lsn = lsn;
        }
        self.dead_epoch += 1;
    }
}

#[derive(Clone)]
struct SegmentSet {
    manifest_gen: u64,
    checkpoint_lsn: Lsn,
    /// Ordered oldest -> newest by `header.seg_gen`.
    segments: Vec<Arc<Bm25Segment>>,
    /// Persisted deleted/purged slots bitmap for older segments.
    persisted_deleted: RoaringBitmap,
    /// Precomputed per-segment slots shadowed by newer segments or `persisted_deleted`
    /// (eliminates O(S^2) Roaring allocations/intersections on every query!).
    precomputed_dead: Vec<RoaringBitmap>,
}

impl SegmentSet {
    fn new(
        manifest_gen: u64,
        checkpoint_lsn: Lsn,
        segments: Vec<Arc<Bm25Segment>>,
        persisted_deleted: RoaringBitmap,
    ) -> Self {
        let mut precomputed_dead = vec![RoaringBitmap::new(); segments.len()];
        let mut union_newer = persisted_deleted.clone();
        for i in (0..segments.len()).rev() {
            if !union_newer.is_empty() {
                precomputed_dead[i] = &segments[i].present_slots & &union_newer;
            }
            union_newer |= &segments[i].present_slots;
        }
        Self {
            manifest_gen,
            checkpoint_lsn,
            segments,
            persisted_deleted,
            precomputed_dead,
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct HeapItem {
    score: f64,
    chunk_id: u64,
    dense_slot: u32,
    section_id: u16,
    emb_state: u8,
}

impl PartialEq for HeapItem {
    fn eq(&self, other: &Self) -> bool {
        self.score.to_bits() == other.score.to_bits() && self.chunk_id == other.chunk_id
    }
}
impl Eq for HeapItem {}
impl PartialOrd for HeapItem {
    fn partial_cmp(&self, other: &Self) -> Option<CmpOrd> {
        Some(self.cmp(other))
    }
}
impl Ord for HeapItem {
    fn cmp(&self, other: &Self) -> CmpOrd {
        other
            .score
            .total_cmp(&self.score)
            .then_with(|| self.chunk_id.cmp(&other.chunk_id))
    }
}

#[inline]
fn bm25_idf(df: u64, n: u64) -> f64 {
    if df == 0 || n == 0 {
        return 0.0;
    }
    let nf = n as f64;
    let dff = (df.min(n)) as f64;
    (((nf - dff + 0.5) / (dff + 0.5)) + 1.0).ln()
}

#[inline]
fn bm25_tf_component(tf: u32, dl: u32, avgdl: f64) -> f64 {
    let tff = f64::from(tf);
    let dlf = f64::from(dl.max(1));
    let norm = 1.0 - B + B * (dlf / avgdl.max(1e-9));
    (tff * (K1 + 1.0)) / (tff + K1 * norm) + BM25_PLUS_DELTA
}

#[derive(Default, Clone)]
struct DeadTermAcc {
    tracked: HashSet<u32>,
    counts: HashMap<u64, u64>,
}

#[derive(Default, Clone)]
struct PublicDfAcc {
    minus_pub: HashSet<u32>,
    plus_priv: HashSet<u32>,
    delta: HashMap<u64, i64>,
}

fn compute_dead_sig(
    dead: &HashSet<u32>,
    flips: &HashMap<u32, bool>,
    public_world_idf: bool,
) -> u64 {
    let mut dead_sig: u64 = (dead.len() as u64)
        .wrapping_mul(0x517C_C1B7_2722_0A95)
        ^ u64::from(public_world_idf);
    if !dead.is_empty() {
        let mut xor_mix = 0_u64;
        let mut add_mix = 0_u64;
        for &ds in dead {
            let h = u64::from(ds).wrapping_mul(0x9E37_79B9_7F4A_7C15);
            xor_mix ^= h.rotate_left(17);
            add_mix = add_mix.wrapping_add(h);
        }
        dead_sig ^= xor_mix ^ add_mix.rotate_right(11);
    }
    if public_world_idf && !flips.is_empty() {
        let mut fxor = (flips.len() as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15);
        let mut fadd = 0_u64;
        for (&fs, &ep) in flips {
            let h = ((u64::from(fs) << 1) | u64::from(ep))
                .wrapping_mul(0x517C_C1B7_2722_0A95);
            fxor ^= h.rotate_left(23);
            fadd = fadd.wrapping_add(h);
        }
        dead_sig ^= fxor ^ fadd.rotate_right(7);
    }
    dead_sig
}

const MAX_ACC_SNAPSHOTS: usize = 256;

pub struct TieredBm25Engine {
    _root: PathBuf,
    bm25_dir: PathBuf,
    seg_set: RwLock<Arc<SegmentSet>>,
    l0: RwLock<L0Overlay>,
    #[allow(clippy::type_complexity)]
    dead_df_cache: RwLock<HashMap<(u64, u64, u64), (u64, u64)>>,
    /// Per-segment cached adjusted `(seg_n, seg_dl)` keyed by `(seg_gen, dead_sig)`.
    #[allow(clippy::type_complexity)]
    seg_stats_cache: RwLock<HashMap<(u64, u64), (u64, u64)>>,
    /// Snapshot-scoped per-segment dead-slot term-DF accumulator keyed by `(seg_gen, dead_sig)`.
    dead_term_acc: RwLock<HashMap<(u64, u64), Arc<DeadTermAcc>>>,
    /// Snapshot-scoped per-segment `public_df` signed delta accumulator keyed by `(seg_gen, dead_sig)`.
    public_df_acc: RwLock<HashMap<(u64, u64), Arc<PublicDfAcc>>>,
    compact_lock: Mutex<()>,
    next_seg_gen: AtomicU64,
    cancel_flag: AtomicBool,
    compactions_completed: AtomicU64,
    tier2_compactions_completed: AtomicU64,
    /// Optional I/O rate limit (bytes/sec, 0 = unlimited) applied during background Tier-2 compaction.
    tier2_io_rate_limit_bps: AtomicU64,
    /// Test-only switch: if true, compaction holds an exclusive lock over queries to verify non-blocking reads.
    inline_compaction_bug: AtomicBool,
    inline_stall_rwlock: RwLock<()>,
}

fn validate_bm25_segment_path(bm25_dir: &Path, fname: &str) -> io::Result<PathBuf> {
    if fname.is_empty()
        || fname.contains('\0')
        || fname.contains('/')
        || fname.contains('\\')
        || fname.contains("..")
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("invalid bm25 segment filename in CURRENT: {fname:?}"),
        ));
    }
    let mut comps = Path::new(fname).components();
    match (comps.next(), comps.next()) {
        (Some(std::path::Component::Normal(_)), None) => {}
        _ => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("non-normal bm25 segment filename in CURRENT: {fname:?}"),
            ));
        }
    }
    let full = bm25_dir.join(fname);
    if full.parent() != Some(bm25_dir) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("bm25 segment path escapes bm25_dir: {fname:?}"),
        ));
    }
    let sym = std::fs::symlink_metadata(&full)?;
    if sym.file_type().is_symlink() || !sym.file_type().is_file() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("refusing symlink or non-regular bm25 segment: {fname:?}"),
        ));
    }
    Ok(full)
}

impl TieredBm25Engine {
    pub fn open_or_empty(root: impl AsRef<Path>) -> io::Result<Arc<Self>> {
        let root = root.as_ref().to_path_buf();
        let bm25_dir = root.join("bm25");
        std::fs::create_dir_all(&bm25_dir)?;

        let current_path = bm25_dir.join("CURRENT");
        let mut segments = Vec::new();
        let mut manifest_gen = 0_u64;
        let mut checkpoint_lsn = Lsn::ZERO;
        let mut max_gen = 0_u64;
        let mut persisted_deleted = RoaringBitmap::new();

        if current_path.try_exists()? {
            let cur_sym = std::fs::symlink_metadata(&current_path)?;
            if cur_sym.file_type().is_symlink() || !cur_sym.file_type().is_file() {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "refusing symlink or non-regular bm25/CURRENT",
                ));
            }
            let raw = std::fs::read(&current_path)?;
            let m: CurrentManifest = serde_json::from_slice(&raw)
                .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
            manifest_gen = m.manifest_gen;
            checkpoint_lsn = Lsn(m.checkpoint_lsn);
            for s in m.deleted_slots {
                persisted_deleted.insert(s);
            }
            for fname in &m.segments {
                let seg_path = validate_bm25_segment_path(&bm25_dir, fname)?;
                let seg = Bm25Segment::open(seg_path)?;
                max_gen = max_gen.max(seg.header.seg_gen);
                segments.push(seg);
            }
            segments.sort_by_key(|s| s.header.seg_gen);
        }

        Ok(Arc::new(Self {
            _root: root,
            bm25_dir,
            seg_set: RwLock::new(Arc::new(SegmentSet::new(
                manifest_gen,
                checkpoint_lsn,
                segments,
                persisted_deleted,
            ))),
            l0: RwLock::new(L0Overlay::default()),
            dead_df_cache: RwLock::new(HashMap::new()),
            seg_stats_cache: RwLock::new(HashMap::new()),
            dead_term_acc: RwLock::new(HashMap::new()),
            public_df_acc: RwLock::new(HashMap::new()),
            compact_lock: Mutex::new(()),
            next_seg_gen: AtomicU64::new(max_gen + 1),
            cancel_flag: AtomicBool::new(false),
            compactions_completed: AtomicU64::new(0),
            tier2_compactions_completed: AtomicU64::new(0),
            tier2_io_rate_limit_bps: AtomicU64::new(0),
            inline_compaction_bug: AtomicBool::new(false),
            inline_stall_rwlock: RwLock::new(()),
        }))
    }

    #[cfg(test)]
    pub fn set_inline_compaction_bug(&self, v: bool) {
        self.inline_compaction_bug.store(v, Ordering::SeqCst);
    }

    pub fn set_tier2_io_rate_limit_bps(&self, bps: u64) {
        self.tier2_io_rate_limit_bps.store(bps, Ordering::SeqCst);
    }

    pub fn tier2_io_rate_limit_bps(&self) -> u64 {
        self.tier2_io_rate_limit_bps.load(Ordering::Relaxed)
    }

    pub fn request_cancel_compaction(&self) {
        self.cancel_flag.store(true, Ordering::SeqCst);
    }

    pub fn compactions_completed(&self) -> u64 {
        self.compactions_completed.load(Ordering::Relaxed)
    }

    pub fn tier2_compactions_completed(&self) -> u64 {
        self.tier2_compactions_completed.load(Ordering::Relaxed)
    }

    pub fn l0_chunk_count(&self) -> usize {
        self.l0.read().unwrap().total_chunks
    }

    pub fn segment_count(&self) -> usize {
        self.seg_set.read().unwrap().segments.len()
    }

    pub fn checkpoint_lsn(&self) -> Lsn {
        self.seg_set.read().unwrap().checkpoint_lsn
    }

    pub fn disk_bytes(&self) -> u64 {
        let mut total = 0_u64;
        if let Ok(rd) = std::fs::read_dir(&self.bm25_dir) {
            for e in rd.flatten() {
                if let Ok(m) = e.metadata() {
                    total += m.len();
                }
            }
        }
        total
    }

    /// Bulk-builds an initial Tier-2 segment cleanly (used by `gbrain-stage1 build`).
    pub fn build_initial_segment(
        root: impl AsRef<Path>,
        lsn: Lsn,
        inputs: &[Bm25ChunkInput],
    ) -> io::Result<Arc<Self>> {
        let root = root.as_ref();
        let bm25_dir = root.join("bm25");
        std::fs::create_dir_all(&bm25_dir)?;
        let seg_name = format!("bm25_seg_{:010}.bin", 1_u64);
        let tmp_path = bm25_dir.join(format!("{seg_name}.tmp"));
        let final_path = bm25_dir.join(&seg_name);
        Bm25Segment::build_to_path(&tmp_path, 1, Lsn(1), lsn, inputs)?;
        gbrain_wal::fs::sync_file_strict(&File::open(&tmp_path)?)?;
        std::fs::rename(&tmp_path, &final_path)?;
        gbrain_wal::fs::sync_dir_strict(&bm25_dir)?;

        let manifest = CurrentManifest {
            version: gbrain_contract::SEGMENT_MANIFEST_VERSION,
            manifest_gen: 1,
            checkpoint_lsn: lsn.get(),
            segments: vec![seg_name],
            deleted_slots: Vec::new(),
        };
        Self::publish_current_atomic(&bm25_dir, &manifest)?;
        Self::open_or_empty(root)
    }

    /// Publishes an initial multi-segment CURRENT manifest after streaming segment builds
    /// (used for 782k/1M streaming scale builds under strict memory caps).
    pub fn publish_streaming_segments(
        root: impl AsRef<Path>,
        lsn: Lsn,
        segment_names: Vec<String>,
    ) -> io::Result<Arc<Self>> {
        let root = root.as_ref();
        let bm25_dir = root.join("bm25");
        let manifest = CurrentManifest {
            version: gbrain_contract::SEGMENT_MANIFEST_VERSION,
            manifest_gen: 1,
            checkpoint_lsn: lsn.get(),
            segments: segment_names,
            deleted_slots: Vec::new(),
        };
        Self::publish_current_atomic(&bm25_dir, &manifest)?;
        Self::open_or_empty(root)
    }

    fn publish_current_atomic(bm25_dir: &Path, manifest: &CurrentManifest) -> io::Result<()> {
        let raw = serde_json::to_vec(manifest).map_err(|e| io::Error::other(e.to_string()))?;
        let tmp = bm25_dir.join("CURRENT.tmp");
        let dst = bm25_dir.join("CURRENT");
        {
            let mut f = File::create(&tmp)?;
            f.write_all(&raw)?;
            gbrain_wal::fs::sync_file_strict(&f)?;
        }
        trigger_failpoint(CrashFailpoint::PreCurrentRename);
        std::fs::rename(&tmp, &dst)?;
        gbrain_wal::fs::sync_dir_strict(bm25_dir)?;
        Ok(())
    }

    /// Reloads `CURRENT` from disk with bounded `ENOENT` retry (for `--readonly` concurrent readers).
    pub fn reload_readonly(&self) -> io::Result<u32> {
        let current_path = self.bm25_dir.join("CURRENT");
        let mut retries = 0_u32;
        loop {
            match std::fs::symlink_metadata(&current_path) {
                Ok(sym) => {
                    if sym.file_type().is_symlink() || !sym.file_type().is_file() {
                        return Err(io::Error::new(
                            io::ErrorKind::PermissionDenied,
                            "refusing symlink or non-regular bm25 CURRENT manifest",
                        ));
                    }
                }
                Err(e) if e.kind() == io::ErrorKind::NotFound => {
                    return Ok(retries);
                }
                Err(e) => return Err(e),
            }
            let raw = match std::fs::read(&current_path) {
                Ok(b) => b,
                Err(e) if e.kind() == io::ErrorKind::NotFound && retries < 16 => {
                    retries += 1;
                    std::thread::yield_now();
                    continue;
                }
                Err(e) => return Err(e),
            };
            let m: CurrentManifest = match serde_json::from_slice(&raw) {
                Ok(v) => v,
                Err(_) if retries < 16 => {
                    retries += 1;
                    std::thread::yield_now();
                    continue;
                }
                Err(e) => return Err(io::Error::new(io::ErrorKind::InvalidData, e.to_string())),
            };
            let mut segs = Vec::with_capacity(m.segments.len());
            let mut hit_enoent = false;
            for fname in &m.segments {
                let seg_path = match validate_bm25_segment_path(&self.bm25_dir, fname) {
                    Ok(p) => p,
                    Err(e) if e.kind() == io::ErrorKind::NotFound && retries < 16 => {
                        retries += 1;
                        hit_enoent = true;
                        break;
                    }
                    Err(e) => return Err(e),
                };
                match Bm25Segment::open(seg_path) {
                    Ok(s) => segs.push(s),
                    Err(e) if e.kind() == io::ErrorKind::NotFound && retries < 16 => {
                        retries += 1;
                        hit_enoent = true;
                        break;
                    }
                    Err(e) => return Err(e),
                }
            }
            if hit_enoent {
                std::thread::yield_now();
                continue;
            }
            segs.sort_by_key(|s| s.header.seg_gen);
            let mut del = RoaringBitmap::new();
            for s in m.deleted_slots {
                del.insert(s);
            }
            let new_cp = Lsn(m.checkpoint_lsn);
            {
                let mut seg_w = self.seg_set.write().unwrap();
                let mut l0_w = self.l0.write().unwrap();
                *seg_w = Arc::new(SegmentSet::new(m.manifest_gen, new_cp, segs, del));
                l0_w.slots.retain(|_, (op_lsn, _)| *op_lsn > new_cp);
                l0_w.deleted_slots.retain(|_, del_lsn| *del_lsn > new_cp);
            }
            self.dead_df_cache.write().unwrap().clear();
            self.seg_stats_cache.write().unwrap().clear();
            self.dead_term_acc.write().unwrap().clear();
            self.public_df_acc.write().unwrap().clear();
            return Ok(retries);
        }
    }

    pub fn apply_put_page(
        &self,
        dense_slot: u32,
        lsn: Lsn,
        is_public: bool,
        chunks: Vec<(u64, u16, u8, String)>,
    ) {
        if lsn <= self.checkpoint_lsn() {
            return;
        }
        let mut l0_chunks = Vec::with_capacity(chunks.len());
        for (cid, sec, emb_state, text) in chunks {
            if emb_state == EMB_QUARANTINED {
                continue;
            }
            let (dl, terms) = tokenize_tf(&text);
            l0_chunks.push(L0Chunk {
                chunk_id: cid,
                dense_slot,
                section_id: sec,
                emb_state,
                is_public,
                doc_len: dl.max(1),
                terms,
            });
        }
        let seg_r = self.seg_set.read().unwrap();
        if lsn <= seg_r.checkpoint_lsn {
            return;
        }
        let mut l0 = self.l0.write().unwrap();
        if l0_chunks.is_empty() {
            l0.delete_slot(dense_slot, lsn);
        } else {
            l0.put_slot(dense_slot, lsn, l0_chunks);
        }
    }

    pub fn apply_delete_or_purge_page(&self, dense_slot: u32, lsn: Lsn) {
        let seg_r = self.seg_set.read().unwrap();
        if lsn <= seg_r.checkpoint_lsn {
            return;
        }
        self.l0.write().unwrap().delete_slot(dense_slot, lsn);
    }

    /// Runs streaming bounded-RAM Tier-2 base-segment compaction explicitly with the given
    /// I/O rate limit (bytes/sec; 0 = unlimited), merging all segments + L0 into ONE compact
    /// length-ordered Block-Max WAND base segment with cooperative cancellation and atomic swap.
    pub fn compact_tier2(
        &self,
        io_rate_limit_bps: u64,
        purged_slots: &HashSet<u32>,
    ) -> io::Result<(u64, Lsn)> {
        self.flush_and_compact_with_rate(true, purged_slots, io_rate_limit_bps, true, None)
    }

    pub fn compact_tier2_with_public(
        &self,
        io_rate_limit_bps: u64,
        purged_slots: &HashSet<u32>,
        current_public_pages: Option<&RoaringBitmap>,
    ) -> io::Result<(u64, Lsn)> {
        self.flush_and_compact_with_rate(
            true,
            purged_slots,
            io_rate_limit_bps,
            true,
            current_public_pages,
        )
    }

    /// Uncancellable full Tier-2 compaction used by physical purges so an external
    /// `request_cancel()` cannot abort irreversible purge rewrites.
    pub fn flush_and_compact_uncancellable(
        &self,
        merge_all_tiers: bool,
        purged_slots: &HashSet<u32>,
    ) -> io::Result<(u64, Lsn)> {
        let rate = self.tier2_io_rate_limit_bps.load(Ordering::Relaxed);
        self.flush_and_compact_with_rate(merge_all_tiers, purged_slots, rate, false, None)
    }

    pub fn flush_and_compact_uncancellable_with_public(
        &self,
        merge_all_tiers: bool,
        purged_slots: &HashSet<u32>,
        current_public_pages: Option<&RoaringBitmap>,
    ) -> io::Result<(u64, Lsn)> {
        let rate = self.tier2_io_rate_limit_bps.load(Ordering::Relaxed);
        self.flush_and_compact_with_rate(
            merge_all_tiers,
            purged_slots,
            rate,
            false,
            current_public_pages,
        )
    }

    /// Flushes L0 into a new immutable `GBBM2504` segment and optionally merges tiers out-of-lock,
    /// honoring all 4 compaction `CrashFailpoint`s, streaming bounded-RAM Tier-2 merge,
    /// I/O rate limiting, and cooperative cancellation!
    pub fn flush_and_compact(
        &self,
        merge_all_tiers: bool,
        purged_slots: &HashSet<u32>,
    ) -> io::Result<(u64, Lsn)> {
        let rate = self.tier2_io_rate_limit_bps.load(Ordering::Relaxed);
        self.flush_and_compact_with_rate(merge_all_tiers, purged_slots, rate, true, None)
    }

    pub fn flush_and_compact_with_public(
        &self,
        merge_all_tiers: bool,
        purged_slots: &HashSet<u32>,
        current_public_pages: Option<&RoaringBitmap>,
    ) -> io::Result<(u64, Lsn)> {
        let rate = self.tier2_io_rate_limit_bps.load(Ordering::Relaxed);
        self.flush_and_compact_with_rate(
            merge_all_tiers,
            purged_slots,
            rate,
            true,
            current_public_pages,
        )
    }

    fn flush_and_compact_with_rate(
        &self,
        merge_all_tiers: bool,
        purged_slots: &HashSet<u32>,
        io_rate_limit_bps: u64,
        allow_cancel: bool,
        current_public_pages: Option<&RoaringBitmap>,
    ) -> io::Result<(u64, Lsn)> {
        let _cg = self.compact_lock.lock().unwrap();
        let _inline_guard = if self.inline_compaction_bug.load(Ordering::SeqCst) {
            Some(self.inline_stall_rwlock.write().unwrap())
        } else {
            None
        };
        let never_cancel = AtomicBool::new(false);
        let cancel_ref: &AtomicBool = if allow_cancel {
            self.cancel_flag.store(false, Ordering::SeqCst);
            &self.cancel_flag
        } else {
            &never_cancel
        };

        // Snapshot L0 + current SegmentSet without blocking readers!
        let (l0_inputs, l0_max_lsn, l0_deleted, l0_flushed_slots, l0_purged_slots) = {
            let l0 = self.l0.read().unwrap();
            let mut inputs = Vec::with_capacity(l0.total_chunks);
            let mut flushed_slots = HashMap::new();
            let mut purged_l0 = HashMap::new();
            for (&slot, (lsn, chunks)) in &l0.slots {
                if purged_slots.contains(&slot) {
                    purged_l0.insert(slot, *lsn);
                    continue;
                }
                flushed_slots.insert(slot, *lsn);
                for c in chunks {
                    inputs.push(Bm25ChunkInput {
                        chunk_id: c.chunk_id,
                        dense_slot: c.dense_slot,
                        section_id: c.section_id,
                        emb_state: c.emb_state,
                        is_public_at_build: c.is_public,
                        text: String::new(),
                        pre_tokens: Some((c.doc_len, c.terms.clone())),
                    });
                }
            }
            (
                inputs,
                l0.max_lsn,
                l0.deleted_slots.clone(),
                flushed_slots,
                purged_l0,
            )
        };

        let cur_set = Arc::clone(&self.seg_set.read().unwrap());
        let mut base_count = 0_usize;
        let mut max_base_gen = 0_u64;
        for s in &cur_set.segments {
            if s.header.doc_count >= TIER2_BASE_MIN_DOCS {
                base_count += 1;
                max_base_gen = max_base_gen.max(s.header.seg_gen);
            }
        }
        let small_count = cur_set.segments.len().saturating_sub(base_count);
        // Prevent Tier-1 compaction generation inversion: if any small segment has seg_gen < max_base_gen,
        // merging it into new_gen > max_base_gen would make older stale slots shadow the newer preserved
        // Tier-2 base segment! Promote to Tier-2 full merge whenever a pre-base small segment exists.
        let has_pre_base_small = max_base_gen > 0
            && cur_set
                .segments
                .iter()
                .any(|s| s.header.doc_count < TIER2_BASE_MIN_DOCS && s.header.seg_gen < max_base_gen);
        // Trigger streaming Tier-2 base compaction when explicitly requested (compact_tier2 / merge_all_tiers),
        // on physical purge, or to prevent Tier-1 generation inversion.
        let full_merge =
            merge_all_tiers || !purged_slots.is_empty() || (small_count >= 3 && has_pre_base_small);
        let tier1_merge = !full_merge && small_count >= 3;

        if l0_inputs.is_empty() && l0_deleted.is_empty() && !full_merge && !tier1_merge {
            return Ok((cur_set.manifest_gen, cur_set.checkpoint_lsn));
        }
        if cancel_ref.load(Ordering::SeqCst) {
            return Err(io::Error::new(
                io::ErrorKind::Interrupted,
                "bm25 compaction cancelled",
            ));
        }

        let mut new_segs_list: Vec<Arc<Bm25Segment>> = Vec::new();
        let mut old_files_to_unlink: Vec<PathBuf> = Vec::new();
        let mut merged_deleted = cur_set.persisted_deleted.clone();
        for &ds in l0_deleted.keys() {
            merged_deleted.insert(ds);
        }
        for &ps in purged_slots {
            merged_deleted.insert(ps);
        }
        for &s in l0_flushed_slots.keys() {
            merged_deleted.remove(s);
        }

        let new_checkpoint_lsn = cur_set.checkpoint_lsn.max(l0_max_lsn);
        let new_gen = self.next_seg_gen.fetch_add(1, Ordering::SeqCst);
        let mut did_tier2 = false;

        if full_merge {
            // Streaming bounded-RAM Tier-2 merge across ALL existing segments + L0 into ONE compact
            // length-ordered Block-Max WAND base segment with cooperative cancellation & I/O rate limit!
            let seg_name = format!("bm25_seg_{new_gen:010}.bin");
            let tmp_path = self.bm25_dir.join(format!("{seg_name}.tmp"));
            let final_path = self.bm25_dir.join(&seg_name);

            let merged_hdr = Bm25Segment::merge_streaming_to_path_with_visibility(
                &tmp_path,
                new_gen,
                Lsn(1),
                new_checkpoint_lsn,
                &cur_set.segments,
                &l0_inputs,
                &merged_deleted,
                current_public_pages,
                cancel_ref,
                io_rate_limit_bps,
            )?;

            if cancel_ref.load(Ordering::SeqCst) {
                let _ = std::fs::remove_file(&tmp_path);
                return Err(io::Error::new(
                    io::ErrorKind::Interrupted,
                    "bm25 compaction cancelled",
                ));
            }

            for seg in &cur_set.segments {
                old_files_to_unlink.push(seg.path.clone());
            }

            if merged_hdr.is_some() {
                trigger_failpoint(CrashFailpoint::PreSegmentFsync);
                gbrain_wal::fs::sync_file_strict(&File::open(&tmp_path)?)?;
                trigger_failpoint(CrashFailpoint::PreSegmentRename);
                std::fs::rename(&tmp_path, &final_path)?;
                gbrain_wal::fs::sync_dir_strict(&self.bm25_dir)?;
                let opened = Bm25Segment::open(&final_path)?;
                new_segs_list.push(opened);
            }
            merged_deleted.clear();
            did_tier2 = true;
        } else if tier1_merge {
            // Size-tiered Tier-1 delta compaction: preserve the Tier-2 base segment untouched
            // and merge ONLY small Tier-1 delta segments + L0 using streaming merge!
            let mut preserved_bases: Vec<Arc<Bm25Segment>> = Vec::new();
            let mut delta_segs: Vec<Arc<Bm25Segment>> = Vec::new();
            let mut min_delta_lsn = new_checkpoint_lsn;
            for seg in &cur_set.segments {
                if seg.header.doc_count >= TIER2_BASE_MIN_DOCS {
                    preserved_bases.push(Arc::clone(seg));
                } else {
                    if seg.header.min_lsn < min_delta_lsn {
                        min_delta_lsn = seg.header.min_lsn;
                    }
                    delta_segs.push(Arc::clone(seg));
                    old_files_to_unlink.push(seg.path.clone());
                }
            }
            new_segs_list = preserved_bases;

            let seg_name = format!("bm25_seg_{new_gen:010}.bin");
            let tmp_path = self.bm25_dir.join(format!("{seg_name}.tmp"));
            let final_path = self.bm25_dir.join(&seg_name);
            let merged_hdr = Bm25Segment::merge_streaming_to_path_with_visibility(
                &tmp_path,
                new_gen,
                min_delta_lsn.max(Lsn(1)),
                new_checkpoint_lsn,
                &delta_segs,
                &l0_inputs,
                &merged_deleted,
                current_public_pages,
                cancel_ref,
                0,
            )?;
            if cancel_ref.load(Ordering::SeqCst) {
                let _ = std::fs::remove_file(&tmp_path);
                return Err(io::Error::new(
                    io::ErrorKind::Interrupted,
                    "bm25 compaction cancelled",
                ));
            }
            if merged_hdr.is_some() {
                trigger_failpoint(CrashFailpoint::PreSegmentFsync);
                gbrain_wal::fs::sync_file_strict(&File::open(&tmp_path)?)?;
                trigger_failpoint(CrashFailpoint::PreSegmentRename);
                std::fs::rename(&tmp_path, &final_path)?;
                gbrain_wal::fs::sync_dir_strict(&self.bm25_dir)?;
                let opened = Bm25Segment::open(&final_path)?;
                new_segs_list.push(opened);
            }
        } else {
            // Fast L0 -> Tier-0 immutable flush (zero rewrite of existing Tier-2 base segment!)
            new_segs_list = cur_set.segments.clone();
            if !l0_inputs.is_empty() {
                let seg_name = format!("bm25_seg_{new_gen:010}.bin");
                let tmp_path = self.bm25_dir.join(format!("{seg_name}.tmp"));
                let final_path = self.bm25_dir.join(&seg_name);
                let min_lsn = cur_set.checkpoint_lsn.checked_add(1).unwrap_or(Lsn(1));
                Bm25Segment::build_to_path(
                    &tmp_path,
                    new_gen,
                    min_lsn,
                    new_checkpoint_lsn,
                    &l0_inputs,
                )?;
                trigger_failpoint(CrashFailpoint::PreSegmentFsync);
                gbrain_wal::fs::sync_file_strict(&File::open(&tmp_path)?)?;
                trigger_failpoint(CrashFailpoint::PreSegmentRename);
                std::fs::rename(&tmp_path, &final_path)?;
                gbrain_wal::fs::sync_dir_strict(&self.bm25_dir)?;
                let opened = Bm25Segment::open(&final_path)?;
                new_segs_list.push(opened);
            }
        }

        // Zero-stampede pre-warm BEFORE atomic manifest swap: warm the new merged segment's
        // dict_cache, posting_cache, slot_stats, and dead_term_acc with hot terms & in-flight L0
        // shadowed slots so 100 concurrent readers NEVER trigger a simultaneous cache-miss stampede!
        let mut prewarmed_dead_acc: Option<(u64, HashSet<u32>, HashMap<u64, u64>)> = None;
        if did_tier2 && let Some(merged_seg) = new_segs_list.first() {
            let mut hot_terms: HashSet<u64> = HashSet::new();
            for old_seg in &cur_set.segments {
                for th in old_seg.cached_hot_terms(512) {
                    hot_terms.insert(th);
                    if hot_terms.len() >= 512 {
                        break;
                    }
                }
                if hot_terms.len() >= 512 {
                    break;
                }
            }
            for (wi, th) in hot_terms.into_iter().enumerate() {
                if self.cancel_flag.load(Ordering::Relaxed) {
                    break;
                }
                if let Ok(Some(entry)) = merged_seg.lookup_term(th) {
                    let _ = merged_seg.read_postings_parsed(entry);
                }
                if (wi & 7) == 7 {
                    std::thread::yield_now();
                }
            }
            let l0_shadowed: Vec<u32> = {
                let l0 = self.l0.read().unwrap();
                let mut v = Vec::new();
                for (&s, &(op_lsn, _)) in &l0.slots {
                    if op_lsn > merged_seg.header.max_lsn && merged_seg.present_slots.contains(s) {
                        v.push(s);
                    }
                }
                for (&s, &del_lsn) in &l0.deleted_slots {
                    if del_lsn > merged_seg.header.max_lsn && merged_seg.present_slots.contains(s) {
                        v.push(s);
                    }
                }
                v
            };
            if !l0_shadowed.is_empty() && l0_shadowed.len() <= 4096 {
                let mut tracked = HashSet::with_capacity(l0_shadowed.len());
                let mut counts: HashMap<u64, u64> = HashMap::new();
                for (si, ds) in l0_shadowed.into_iter().enumerate() {
                    if self.cancel_flag.load(Ordering::Relaxed) {
                        break;
                    }
                    let _ = merged_seg.slot_doc_stats(ds);
                    if let Ok(recs) = merged_seg.read_forward_slot(ds)
                        && tracked.insert(ds)
                    {
                        for fc in recs {
                            for &(t, _) in &fc.terms {
                                *counts.entry(t).or_insert(0) += 1;
                            }
                        }
                    }
                    if (si & 15) == 15 {
                        std::thread::yield_now();
                    }
                }
                prewarmed_dead_acc = Some((merged_seg.header.seg_gen, tracked, counts));
            }
        }

        let new_manifest_gen = cur_set.manifest_gen + 1;
        let seg_names: Vec<String> = new_segs_list
            .iter()
            .filter_map(|s| s.path.file_name().and_then(|n| n.to_str()).map(|s| s.to_string()))
            .collect();
        let manifest = CurrentManifest {
            version: gbrain_contract::SEGMENT_MANIFEST_VERSION,
            manifest_gen: new_manifest_gen,
            checkpoint_lsn: new_checkpoint_lsn.get(),
            segments: seg_names,
            deleted_slots: merged_deleted.iter().collect(),
        };
        Self::publish_current_atomic(&self.bm25_dir, &manifest)?;

        // Atomically publish the new SegmentSet and evict flushed L0 entries under
        // both write locks (lock order: seg_set -> l0) so concurrent readers never observe
        // an incompatible (old_segs, pruned_l0) or (new_segs, unpruned_l0) pair.
        {
            let mut seg_w = self.seg_set.write().unwrap();
            let mut l0 = self.l0.write().unwrap();
            *seg_w = Arc::new(SegmentSet::new(
                new_manifest_gen,
                new_checkpoint_lsn,
                new_segs_list,
                merged_deleted,
            ));
            for (slot, flsn) in &l0_flushed_slots {
                if let Some((cur_lsn, _)) = l0.slots.get(slot)
                    && *cur_lsn <= *flsn
                {
                    l0.evict_slot_tokens(*slot);
                }
            }
            for (slot, plsn) in &l0_purged_slots {
                if let Some((cur_lsn, _)) = l0.slots.get(slot)
                    && *cur_lsn <= *plsn
                {
                    l0.evict_slot_tokens(*slot);
                }
            }
            for (slot, dlsn) in &l0_deleted {
                if let Some(&cur_dlsn) = l0.deleted_slots.get(slot)
                    && cur_dlsn <= *dlsn
                {
                    l0.deleted_slots.remove(slot);
                }
            }
            l0.dead_epoch += 1;
        }
        self.dead_df_cache.write().unwrap().clear();
        self.seg_stats_cache.write().unwrap().clear();
        self.public_df_acc.write().unwrap().clear();
        {
            let mut w = self.dead_term_acc.write().unwrap();
            w.clear();
            if let Some((sg, tracked, counts)) = prewarmed_dead_acc {
                let empty_flips = HashMap::new();
                let sig = compute_dead_sig(&tracked, &empty_flips, false);
                w.insert((sg, sig), Arc::new(DeadTermAcc { tracked, counts }));
            }
        }

        trigger_failpoint(CrashFailpoint::PreOldSegmentUnlink);
        let pace_unlink = did_tier2 && old_files_to_unlink.len() > 1;
        for (ui, old_p) in old_files_to_unlink.into_iter().enumerate() {
            if old_p.parent() == Some(self.bm25_dir.as_path())
                && std::fs::symlink_metadata(&old_p)
                    .map(|m| m.file_type().is_file() && !m.file_type().is_symlink())
                    .unwrap_or(false)
            {
                let _ = std::fs::remove_file(&old_p);
            }
            if pace_unlink && ui > 0 {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
        }
        gbrain_wal::fs::sync_dir_strict(&self.bm25_dir)?;
        self.compactions_completed.fetch_add(1, Ordering::Relaxed);
        if did_tier2 {
            self.tier2_compactions_completed.fetch_add(1, Ordering::Relaxed);
        }
        Ok((new_manifest_gen, new_checkpoint_lsn))
    }

    fn is_slot_dead_in_segment(
        slot: u32,
        seg_idx: usize,
        seg: &Bm25Segment,
        seg_set: &SegmentSet,
        l0: &L0Overlay,
        snap: &ConsistentSnapshot,
    ) -> bool {
        if seg_set.precomputed_dead[seg_idx].contains(slot) {
            return true;
        }
        if let Some(&(op_lsn, _)) = l0.slots.get(&slot)
            && op_lsn > seg_set.checkpoint_lsn
            && op_lsn <= snap.durable_lsn
            && op_lsn > seg.header.max_lsn
        {
            return true;
        }
        if let Some(&del_lsn) = l0.deleted_slots.get(&slot)
            && del_lsn > seg_set.checkpoint_lsn
            && del_lsn <= snap.durable_lsn
            && del_lsn > seg.header.max_lsn
        {
            return true;
        }
        if snap.wal_tail_mask.is_deleted_or_purged(slot) {
            if let Some(&sh_lsn) = snap.wal_tail_mask.shadowed_slots.get(&slot) {
                if sh_lsn > seg.header.max_lsn {
                    return true;
                }
            } else {
                return true;
            }
        } else if let Some(&sh_lsn) = snap.wal_tail_mask.shadowed_slots.get(&slot)
            && sh_lsn > seg.header.max_lsn
        {
            return true;
        }
        false
    }

    /// Executes exact BM25 search over all immutable segments + L0 overlay, obeying
    /// `ConsistentSnapshot`, `a11 F1` per-segment `is_public_at_build` IDF, lazy-decode
    /// length-ordered Block-Max WAND pruning, Forward-Page Rare Pushdown (`<= 512` pages),
    /// fail-closed `Quarantined` suppression, and score-gated `NULL`-vector union lane!
    pub fn search(
        &self,
        query: &str,
        allowed_pages: Option<&RoaringBitmap>,
        snap: &ConsistentSnapshot,
        opts: &Bm25SearchOptions,
    ) -> io::Result<Bm25SearchResult> {
        let _inline_read_guard = if self.inline_compaction_bug.load(Ordering::SeqCst) {
            Some(self.inline_stall_rwlock.read().unwrap())
        } else {
            None
        };

        let q_terms = tokenize_query(query);
        if q_terms.is_empty() || opts.top_k == 0 {
            return Ok(Bm25SearchResult {
                hits: Vec::new(),
                null_vector_hits: Vec::new(),
                stats: Bm25SearchStats::default(),
            });
        }

        let (seg_set, l0) = {
            let seg_r = self.seg_set.read().unwrap();
            let l0_r = self.l0.read().unwrap();
            (Arc::clone(&seg_r), l0_r)
        };
        let mut stats = Bm25SearchStats::default();

        // 1. Compute exact global corpus stats (N, avgdl) using precomputed_dead (zero O(S^2) Roaring ops!)
        let mut live_n: u64 = 0;
        let mut live_total_dl: u64 = 0;

        let mut seg_dead_slots: Vec<HashSet<u32>> = Vec::with_capacity(seg_set.segments.len());
        let mut seg_public_flips: Vec<HashMap<u32, bool>> =
            Vec::with_capacity(seg_set.segments.len());
        let mut seg_dead_sigs: Vec<u64> = Vec::with_capacity(seg_set.segments.len());
        for (i, seg) in seg_set.segments.iter().enumerate() {
            let mut dead = HashSet::new();
            for s in seg_set.precomputed_dead[i].iter() {
                dead.insert(s);
            }
            for (&s, &(op_lsn, _)) in &l0.slots {
                if op_lsn > seg_set.checkpoint_lsn
                    && op_lsn <= snap.durable_lsn
                    && op_lsn > seg.header.max_lsn
                    && seg.present_slots.contains(s)
                {
                    dead.insert(s);
                }
            }
            for (&s, &del_lsn) in &l0.deleted_slots {
                if del_lsn > seg_set.checkpoint_lsn
                    && del_lsn <= snap.durable_lsn
                    && del_lsn > seg.header.max_lsn
                    && seg.present_slots.contains(s)
                {
                    dead.insert(s);
                }
            }
            for &s in &snap.wal_tail_mask.deleted_or_purged_slots {
                let sh_lsn = snap
                    .wal_tail_mask
                    .shadowed_slots
                    .get(&s)
                    .copied()
                    .unwrap_or(snap.durable_lsn);
                if sh_lsn > seg.header.max_lsn && seg.present_slots.contains(s) {
                    dead.insert(s);
                }
            }
            for (&s, &sh_lsn) in &snap.wal_tail_mask.shadowed_slots {
                if sh_lsn > seg.header.max_lsn && seg.present_slots.contains(s) {
                    dead.insert(s);
                }
            }

            let mut flips: HashMap<u32, bool> = HashMap::new();
            if opts.public_world_idf {
                if let (Some(seg_pub), Some(cur_pub)) =
                    (&seg.public_slots, &opts.current_public_pages)
                {
                    let demoted = seg_pub - cur_pub.as_ref();
                    for s in demoted.iter() {
                        if !dead.contains(&s) {
                            flips.insert(s, false);
                        }
                    }
                    let seg_priv = &seg.present_slots - seg_pub;
                    let promoted = &seg_priv & cur_pub.as_ref();
                    for s in promoted.iter() {
                        if !dead.contains(&s) {
                            flips.insert(s, true);
                        }
                    }
                    for (&s, ov) in &snap.wal_tail_mask.policy_overrides {
                        if seg.present_slots.contains(s) && !dead.contains(&s) {
                            if ov.is_public_world == seg_pub.contains(s) {
                                flips.remove(&s);
                            } else {
                                flips.insert(s, ov.is_public_world);
                            }
                        }
                    }
                } else if let Some(seg_pub) = &seg.public_slots {
                    if let Some(ref rem_pub) = opts.public_removed_override {
                        for s in (seg_pub & rem_pub).iter() {
                            if !dead.contains(&s) {
                                flips.insert(s, false);
                            }
                        }
                    }
                    if let Some(ref add_pub) = opts.public_added_override {
                        let seg_priv = &seg.present_slots - seg_pub;
                        for s in (&seg_priv & add_pub).iter() {
                            if !dead.contains(&s) {
                                flips.insert(s, true);
                            }
                        }
                    }
                    for (&s, ov) in &snap.wal_tail_mask.policy_overrides {
                        if seg.present_slots.contains(s) && !dead.contains(&s) {
                            if ov.is_public_world == seg_pub.contains(s) {
                                flips.remove(&s);
                            } else {
                                flips.insert(s, ov.is_public_world);
                            }
                        }
                    }
                } else {
                    if let Some(ref cur_pub) = opts.current_public_pages {
                        for s in seg.present_slots.iter() {
                            if !dead.contains(&s) {
                                flips.insert(s, cur_pub.contains(s));
                            }
                        }
                    } else {
                        if let Some(ref rem_pub) = opts.public_removed_override {
                            for s in (&seg.present_slots & rem_pub).iter() {
                                if !dead.contains(&s) {
                                    flips.insert(s, false);
                                }
                            }
                        }
                        if let Some(ref add_pub) = opts.public_added_override {
                            for s in (&seg.present_slots & add_pub).iter() {
                                if !dead.contains(&s) {
                                    flips.insert(s, true);
                                }
                            }
                        }
                    }
                    for (&s, ov) in &snap.wal_tail_mask.policy_overrides {
                        if seg.present_slots.contains(s) && !dead.contains(&s) {
                            flips.insert(s, ov.is_public_world);
                        }
                    }
                }
            }

            let dead_sig = compute_dead_sig(&dead, &flips, opts.public_world_idf);

            let (seg_n, seg_dl) = if dead.is_empty() && flips.is_empty() {
                if opts.public_world_idf {
                    (
                        u64::from(seg.header.public_doc_count),
                        seg.header.public_total_doc_len,
                    )
                } else {
                    (u64::from(seg.header.doc_count), seg.header.total_doc_len)
                }
            } else if let Some(&cached) = self
                .seg_stats_cache
                .read()
                .unwrap()
                .get(&(seg.header.seg_gen, dead_sig))
            {
                cached
            } else {
                let mut seg_n = if opts.public_world_idf {
                    u64::from(seg.header.public_doc_count)
                } else {
                    u64::from(seg.header.doc_count)
                };
                let mut seg_dl = if opts.public_world_idf {
                    seg.header.public_total_doc_len
                } else {
                    seg.header.total_doc_len
                };
                let mut need_stats = RoaringBitmap::new();
                for &ds in &dead {
                    if !opts.public_world_idf
                        || seg.public_slots.as_ref().is_none_or(|sp| sp.contains(ds))
                    {
                        need_stats.insert(ds);
                    }
                }
                for &fs in flips.keys() {
                    need_stats.insert(fs);
                }
                if !need_stats.is_empty() {
                    let stats_map = seg.compute_slot_stats_batch(&need_stats)?;
                    for &ds in &dead {
                        if let Some(&(cnt, pcnt, dl, pdl)) = stats_map.get(&ds) {
                            if opts.public_world_idf {
                                seg_n = seg_n.saturating_sub(u64::from(pcnt));
                                seg_dl = seg_dl.saturating_sub(pdl);
                            } else {
                                seg_n = seg_n.saturating_sub(u64::from(cnt));
                                seg_dl = seg_dl.saturating_sub(dl);
                            }
                        }
                    }
                    for (&fs, &eff_pub) in &flips {
                        if let Some(&(cnt, pcnt, dl, pdl)) = stats_map.get(&fs) {
                            if eff_pub {
                                seg_n += u64::from(cnt.saturating_sub(pcnt));
                                seg_dl += dl.saturating_sub(pdl);
                            } else {
                                seg_n = seg_n.saturating_sub(u64::from(pcnt));
                                seg_dl = seg_dl.saturating_sub(pdl);
                            }
                        }
                    }
                }
                let mut w = self.seg_stats_cache.write().unwrap();
                if w.len() > 4096 {
                    w.clear();
                }
                w.insert((seg.header.seg_gen, dead_sig), (seg_n, seg_dl));
                (seg_n, seg_dl)
            };

            live_n += seg_n;
            live_total_dl += seg_dl;
            seg_dead_slots.push(dead);
            seg_public_flips.push(flips);
            seg_dead_sigs.push(dead_sig);
        }

        let l0_slot_visible = |slot: u32, op_lsn: Lsn| -> bool {
            op_lsn > seg_set.checkpoint_lsn
                && op_lsn <= snap.durable_lsn
                && !snap.wal_tail_mask.is_deleted_or_purged(slot)
                && !snap
                    .wal_tail_mask
                    .shadowed_slots
                    .get(&slot)
                    .is_some_and(|&sh_lsn| sh_lsn > op_lsn)
        };

        for (&slot, &(op_lsn, ref chunks)) in &l0.slots {
            if !l0_slot_visible(slot, op_lsn) {
                continue;
            }
            for c in chunks {
                if c.emb_state == EMB_QUARANTINED {
                    continue;
                }
                let is_pub = effective_is_public(slot, c.is_public, snap, opts);
                if !opts.public_world_idf || is_pub {
                    live_n += 1;
                    live_total_dl += u64::from(c.doc_len);
                }
            }
        }

        if live_n == 0 && !opts.public_world_idf {
            return Ok(Bm25SearchResult {
                hits: Vec::new(),
                null_vector_hits: Vec::new(),
                stats,
            });
        }
        // When public_world_idf=true in an all-private brain (live_n_public == 0), use constant
        // public fallback statistics (eff_n = 1, avgdl = 32.0) independent of any private counts
        // or private doc lengths so authorized members can still match their own private pages
        // without leaking private corpus metadata to unauthorized callers.
        let eff_n = live_n.max(1);
        let avgdl = if live_n > 0 {
            (live_total_dl as f64) / (live_n as f64)
        } else {
            32.0
        };

        // 2. Compute exact global DF per query term across all segments + L0
        let mut term_df: Vec<u64> = vec![0; q_terms.len()];
        let mut seg_term_entries: Vec<Vec<Option<crate::segment::DictEntry>>> =
            Vec::with_capacity(seg_set.segments.len());

        for (i, seg) in seg_set.segments.iter().enumerate() {
            let mut entries = Vec::with_capacity(q_terms.len());
            let has_dead = !seg_dead_slots[i].is_empty();
            let has_v4_pub_df = seg.header.format_v4 && seg.public_slots.is_some();
            let dead_sig = seg_dead_sigs[i];

            let mut minus_pub_target: HashSet<u32> = HashSet::new();
            let mut plus_priv_target: HashSet<u32> = HashSet::new();
            let needs_df_adjust = if opts.public_world_idf {
                if let Some(ref seg_pub) = seg.public_slots
                    && has_v4_pub_df
                {
                    for &ds in &seg_dead_slots[i] {
                        if seg_pub.contains(ds) {
                            minus_pub_target.insert(ds);
                        }
                    }
                    for (&fs, &eff_pub) in &seg_public_flips[i] {
                        if eff_pub {
                            if !seg_pub.contains(fs) {
                                plus_priv_target.insert(fs);
                            }
                        } else if seg_pub.contains(fs) {
                            minus_pub_target.insert(fs);
                        }
                    }
                    !minus_pub_target.is_empty() || !plus_priv_target.is_empty()
                } else {
                    let all_public_no_flips = seg.header.public_doc_count == seg.header.doc_count
                        && seg_public_flips[i].is_empty();
                    has_dead || !all_public_no_flips
                }
            } else {
                has_dead
            };

            // Snapshot-scoped O(1) amortized incremental public_df adjustment for GBBM2504 segments:
            // keyed by (seg_gen, dead_sig) with exact-set verification so concurrent snapshots never
            // overwrite each other's accumulator state.
            let mut local_pub_acc: Option<Arc<PublicDfAcc>> = None;
            if needs_df_adjust
                && opts.public_world_idf
                && has_v4_pub_df
                && (minus_pub_target.len() + plus_priv_target.len()) <= 4096
            {
                let seg_gen = seg.header.seg_gen;
                let exact_hit = {
                    let r = self.public_df_acc.read().unwrap();
                    r.get(&(seg_gen, dead_sig)).and_then(|acc| {
                        (acc.minus_pub.len() == minus_pub_target.len()
                            && acc.plus_priv.len() == plus_priv_target.len()
                            && minus_pub_target.iter().all(|s| acc.minus_pub.contains(s))
                            && plus_priv_target.iter().all(|s| acc.plus_priv.contains(s)))
                        .then(|| Arc::clone(acc))
                    })
                };
                if let Some(hit) = exact_hit {
                    local_pub_acc = Some(hit);
                } else {
                    let base_opt: Option<Arc<PublicDfAcc>> = {
                        let r = self.public_df_acc.read().unwrap();
                        r.iter()
                            .find(|&(&(sg, _), _)| sg == seg_gen)
                            .map(|(_, acc)| Arc::clone(acc))
                    };
                    let (add_mp, rem_mp, add_pp, rem_pp): (Vec<u32>, Vec<u32>, Vec<u32>, Vec<u32>) =
                        if let Some(ref base) = base_opt {
                            (
                                minus_pub_target
                                    .iter()
                                    .copied()
                                    .filter(|s| !base.minus_pub.contains(s))
                                    .collect(),
                                base.minus_pub
                                    .iter()
                                    .copied()
                                    .filter(|s| !minus_pub_target.contains(s))
                                    .collect(),
                                plus_priv_target
                                    .iter()
                                    .copied()
                                    .filter(|s| !base.plus_priv.contains(s))
                                    .collect(),
                                base.plus_priv
                                    .iter()
                                    .copied()
                                    .filter(|s| !plus_priv_target.contains(s))
                                    .collect(),
                            )
                        } else {
                            (
                                minus_pub_target.iter().copied().collect(),
                                Vec::new(),
                                plus_priv_target.iter().copied().collect(),
                                Vec::new(),
                            )
                        };
                    let load_slot_terms =
                        |slots: Vec<u32>, want_pub: bool| -> io::Result<Vec<(u32, Vec<u64>)>> {
                            let mut res = Vec::with_capacity(slots.len());
                            for s in slots {
                                let mut ts = Vec::new();
                                for fc in seg.read_forward_slot(s)? {
                                    if fc.is_public_at_build == want_pub {
                                        for &(t, _) in &fc.terms {
                                            ts.push(t);
                                        }
                                    }
                                }
                                res.push((s, ts));
                            }
                            Ok(res)
                        };
                    let add_mp_t = load_slot_terms(add_mp, true)?;
                    let rem_mp_t = load_slot_terms(rem_mp, true)?;
                    let add_pp_t = load_slot_terms(add_pp, false)?;
                    let rem_pp_t = load_slot_terms(rem_pp, false)?;

                    let mut next = base_opt.map(|b| (*b).clone()).unwrap_or_default();
                    for (s, ts) in add_mp_t {
                        if next.minus_pub.insert(s) {
                            for t in ts {
                                *next.delta.entry(t).or_insert(0) -= 1;
                            }
                        }
                    }
                    for (s, ts) in rem_mp_t {
                        if next.minus_pub.remove(&s) {
                            for t in ts {
                                *next.delta.entry(t).or_insert(0) += 1;
                            }
                        }
                    }
                    for (s, ts) in add_pp_t {
                        if next.plus_priv.insert(s) {
                            for t in ts {
                                *next.delta.entry(t).or_insert(0) += 1;
                            }
                        }
                    }
                    for (s, ts) in rem_pp_t {
                        if next.plus_priv.remove(&s) {
                            for t in ts {
                                *next.delta.entry(t).or_insert(0) -= 1;
                            }
                        }
                    }
                    let next_arc = Arc::new(next);
                    {
                        let mut w = self.public_df_acc.write().unwrap();
                        if w.len() >= MAX_ACC_SNAPSHOTS {
                            w.clear();
                        }
                        w.insert((seg_gen, dead_sig), Arc::clone(&next_arc));
                    }
                    local_pub_acc = Some(next_arc);
                }
            }

            // Snapshot-scoped O(1) amortized incremental dead-slot term-DF sync for !public_world_idf:
            // keyed by (seg_gen, dead_sig) with exact-set verification so concurrent snapshots never
            // race on a single mutable per-segment accumulator.
            let mut local_dead_acc: Option<Arc<DeadTermAcc>> = None;
            if needs_df_adjust && !opts.public_world_idf && seg_dead_slots[i].len() <= 4096 {
                let seg_gen = seg.header.seg_gen;
                let exact_hit = {
                    let r = self.dead_term_acc.read().unwrap();
                    r.get(&(seg_gen, dead_sig)).and_then(|acc| {
                        (acc.tracked.len() == seg_dead_slots[i].len()
                            && seg_dead_slots[i].iter().all(|s| acc.tracked.contains(s)))
                        .then(|| Arc::clone(acc))
                    })
                };
                if let Some(hit) = exact_hit {
                    local_dead_acc = Some(hit);
                } else {
                    let base_opt: Option<Arc<DeadTermAcc>> = {
                        let r = self.dead_term_acc.read().unwrap();
                        r.iter()
                            .find(|&(&(sg, _), _)| sg == seg_gen)
                            .map(|(_, acc)| Arc::clone(acc))
                    };
                    let (to_add, to_remove): (Vec<u32>, Vec<u32>) = if let Some(ref base) = base_opt
                    {
                        let add = seg_dead_slots[i]
                            .iter()
                            .copied()
                            .filter(|s| !base.tracked.contains(s))
                            .collect();
                        let rem = base
                            .tracked
                            .iter()
                            .copied()
                            .filter(|s| !seg_dead_slots[i].contains(s))
                            .collect();
                        (add, rem)
                    } else {
                        (seg_dead_slots[i].iter().copied().collect(), Vec::new())
                    };
                    let mut add_terms: Vec<(u32, Vec<u64>)> = Vec::with_capacity(to_add.len());
                    for ds in to_add {
                        let mut ts = Vec::new();
                        for fc in seg.read_forward_slot(ds)? {
                            for &(t, _) in &fc.terms {
                                ts.push(t);
                            }
                        }
                        add_terms.push((ds, ts));
                    }
                    let mut rem_terms: Vec<(u32, Vec<u64>)> = Vec::with_capacity(to_remove.len());
                    for ds in to_remove {
                        let mut ts = Vec::new();
                        for fc in seg.read_forward_slot(ds)? {
                            for &(t, _) in &fc.terms {
                                ts.push(t);
                            }
                        }
                        rem_terms.push((ds, ts));
                    }
                    let mut next = base_opt.map(|b| (*b).clone()).unwrap_or_default();
                    for (ds, ts) in add_terms {
                        if next.tracked.insert(ds) {
                            for t in ts {
                                *next.counts.entry(t).or_insert(0) += 1;
                            }
                        }
                    }
                    for (ds, ts) in rem_terms {
                        if next.tracked.remove(&ds) {
                            for t in ts {
                                if let Some(c) = next.counts.get_mut(&t) {
                                    *c = c.saturating_sub(1);
                                }
                            }
                        }
                    }
                    let next_arc = Arc::new(next);
                    {
                        let mut w = self.dead_term_acc.write().unwrap();
                        if w.len() >= MAX_ACC_SNAPSHOTS {
                            w.clear();
                        }
                        w.insert((seg_gen, dead_sig), Arc::clone(&next_arc));
                    }
                    local_dead_acc = Some(next_arc);
                }
            }

            for (ti, &(th, _)) in q_terms.iter().enumerate() {
                let entry = seg.lookup_term(th)?;
                if let Some(e) = entry {
                    let mut seg_df = if opts.public_world_idf {
                        u64::from(e.public_df.unwrap_or(e.df))
                    } else {
                        u64::from(e.df)
                    };
                    if needs_df_adjust {
                        if let Some(ref pub_acc) = local_pub_acc {
                            stats.dead_df_cache_hits += 1;
                            let delta = pub_acc.delta.get(&th).copied().unwrap_or(0);
                            seg_df = (i64::from(e.public_df.unwrap_or(0)) + delta).max(0) as u64;
                        } else {
                        let (dead_all, live_pub) = if let Some(ref dead_acc) = local_dead_acc {
                            stats.dead_df_cache_hits += 1;
                            let d = dead_acc.counts.get(&th).copied().unwrap_or(0);
                            (d, 0)
                        } else {
                            let cache_key = (seg.header.seg_gen, th, dead_sig);
                            if let Some(&cached) =
                                self.dead_df_cache.read().unwrap().get(&cache_key)
                            {
                                stats.dead_df_cache_hits += 1;
                                cached
                            } else {
                                stats.dead_df_cache_misses += 1;
                                let pair = {
                                    let parsed = seg.read_postings_parsed(e)?;
                                    let mut d_all = 0_u64;
                                    let mut l_pub = 0_u64;
                                    for blk in &parsed.blocks {
                                        let bslice = &parsed.blob
                                            [parsed.data_start + blk.data_off as usize
                                                ..parsed.data_start
                                                    + blk.data_off as usize
                                                    + blk.data_len as usize];
                                        let mut pos = 0;
                                        let mut doc_id = 0_u32;
                                        for _ in 0..blk.count {
                                            doc_id += decode_varint(bslice, &mut pos);
                                            let _tf = decode_varint(bslice, &mut pos);
                                            let cm = seg.read_chunk_meta(doc_id)?;
                                            if seg_dead_slots[i].contains(&cm.dense_slot) {
                                                d_all += 1;
                                            } else if effective_is_public(
                                                cm.dense_slot,
                                                cm.is_public_at_build != 0,
                                                snap,
                                                opts,
                                            ) {
                                                l_pub += 1;
                                            }
                                        }
                                    }
                                    (d_all, l_pub)
                                };
                                let mut w = self.dead_df_cache.write().unwrap();
                                if w.len() > 16_384 {
                                    w.clear();
                                }
                                w.insert(cache_key, pair);
                                pair
                            }
                        };
                        seg_df = if opts.public_world_idf {
                            live_pub
                        } else {
                            seg_df.saturating_sub(dead_all)
                        };
                        }
                    }
                    term_df[ti] += seg_df;
                }
                entries.push(entry);
            }
            seg_term_entries.push(entries);
        }

        for (ti, &(th, _)) in q_terms.iter().enumerate() {
            if let Some(slots) = l0.inverted.get(&th) {
                for &slot in slots {
                    if let Some(&(op_lsn, ref chunks)) = l0.slots.get(&slot)
                        && l0_slot_visible(slot, op_lsn)
                    {
                        for c in chunks {
                            if c.emb_state == EMB_QUARANTINED {
                                continue;
                            }
                            let is_pub = effective_is_public(slot, c.is_public, snap, opts);
                            if (!opts.public_world_idf || is_pub)
                                && c.terms.binary_search_by_key(&th, |&(t, _)| t).is_ok()
                            {
                                term_df[ti] += 1;
                            }
                        }
                    }
                }
            }
        }

        // Under public_world_idf=true, a token appearing only in private pages has df_public == 0.
        // Floor df_public at the constant public floor 1 (independent of private doc count!) so
        // authorized restricted members retrieve their own private-only tokens while keeping
        // public scores and unauthorized callers 100% invariant to private documents.
        let term_idfs: Vec<f64> = term_df
            .iter()
            .map(|&df| {
                let eff_df = if opts.public_world_idf { df.max(1) } else { df };
                bm25_idf(eff_df, eff_n)
            })
            .collect();

        let mut top_heap: BinaryHeap<HeapItem> = BinaryHeap::with_capacity(opts.top_k + 1);
        let mut null_heap: BinaryHeap<HeapItem> = BinaryHeap::with_capacity(opts.top_k + 1);
        let push_hit = |heap: &mut BinaryHeap<HeapItem>, item: HeapItem, k: usize| {
            if heap.len() < k {
                heap.push(item);
            } else if let Some(&min_top) = heap.peek()
                && (item.score > min_top.score
                    || (item.score == min_top.score && item.chunk_id < min_top.chunk_id))
            {
                heap.pop();
                heap.push(item);
            }
        };

        // 3. FAST PATH: Forward-Page Rare Pushdown when `allowed_pages.len() <= 512`!
        if let Some(allow) = allowed_pages
            && allow.len() <= RARE_PUSHDOWN_THRESHOLD
        {
            stats.used_rare_pushdown = true;
            for slot in allow.iter() {
                if snap.wal_tail_mask.is_deleted_or_purged(slot) {
                    continue;
                }
                if let Some(&(op_lsn, ref chunks)) = l0.slots.get(&slot)
                    && op_lsn <= snap.durable_lsn
                {
                    if l0_slot_visible(slot, op_lsn) {
                        for c in chunks {
                            if c.emb_state == EMB_QUARANTINED {
                                continue;
                            }
                            let mut sc = 0.0_f64;
                            for (ti, &(th, qtf)) in q_terms.iter().enumerate() {
                                if let Ok(pos) = c.terms.binary_search_by_key(&th, |&(t, _)| t) {
                                    let tf = u32::from(c.terms[pos].1);
                                    sc += f64::from(qtf)
                                        * term_idfs[ti]
                                        * bm25_tf_component(tf, c.doc_len, avgdl);
                                }
                            }
                            if sc > 0.0 {
                                let item = HeapItem {
                                    score: sc,
                                    chunk_id: c.chunk_id,
                                    dense_slot: c.dense_slot,
                                    section_id: c.section_id,
                                    emb_state: c.emb_state,
                                };
                                push_hit(&mut top_heap, item, opts.top_k);
                                if opts.include_null_vector_lane
                                    && matches!(c.emb_state, EMB_EMPTY | EMB_NULL | EMB_PENDING)
                                {
                                    push_hit(&mut null_heap, item, opts.top_k);
                                }
                            }
                        }
                    }
                    continue;
                }
                for (i, seg) in seg_set.segments.iter().enumerate().rev() {
                    if !seg.present_slots.contains(slot) {
                        continue;
                    }
                    if Self::is_slot_dead_in_segment(slot, i, seg, &seg_set, &l0, snap) {
                        break;
                    }
                    for rec in seg.read_forward_slot(slot)? {
                        if rec.emb_state == EMB_QUARANTINED {
                            continue;
                        }
                        let mut sc = 0.0_f64;
                        for (ti, &(th, qtf)) in q_terms.iter().enumerate() {
                            if let Ok(pos) = rec.terms.binary_search_by_key(&th, |&(t, _)| t) {
                                let tf = u32::from(rec.terms[pos].1);
                                sc += f64::from(qtf)
                                    * term_idfs[ti]
                                    * bm25_tf_component(tf, rec.doc_len, avgdl);
                            }
                        }
                        if sc > 0.0 {
                            let item = HeapItem {
                                score: sc,
                                chunk_id: rec.chunk_id,
                                dense_slot: rec.dense_slot,
                                section_id: rec.section_id,
                                emb_state: rec.emb_state,
                            };
                            push_hit(&mut top_heap, item, opts.top_k);
                            if opts.include_null_vector_lane
                                && matches!(rec.emb_state, EMB_EMPTY | EMB_NULL | EMB_PENDING)
                            {
                                push_hit(&mut null_heap, item, opts.top_k);
                            }
                        }
                    }
                    break;
                }
            }
            return Ok(Self::finalize_results(top_heap, null_heap, stats));
        }

        // 4. GENERAL PATH: Lazy-Decode Length-Ordered Block-Max WAND across segments + L0!
        let mut l0_candidate_slots: HashSet<u32> = HashSet::new();
        for &(th, _) in &q_terms {
            if let Some(slots) = l0.inverted.get(&th) {
                for &s in slots {
                    l0_candidate_slots.insert(s);
                }
            }
        }
        for slot in l0_candidate_slots {
            if snap.wal_tail_mask.is_deleted_or_purged(slot) {
                continue;
            }
            if let Some(allow) = allowed_pages
                && !allow.contains(slot)
            {
                continue;
            }
            if let Some(&(op_lsn, ref chunks)) = l0.slots.get(&slot)
                && l0_slot_visible(slot, op_lsn)
            {
                for c in chunks {
                    if c.emb_state == EMB_QUARANTINED {
                        continue;
                    }
                    let mut sc = 0.0_f64;
                    for (ti, &(th, qtf)) in q_terms.iter().enumerate() {
                        if let Ok(pos) = c.terms.binary_search_by_key(&th, |&(t, _)| t) {
                            let tf = u32::from(c.terms[pos].1);
                            sc += f64::from(qtf)
                                * term_idfs[ti]
                                * bm25_tf_component(tf, c.doc_len, avgdl);
                        }
                    }
                    if sc > 0.0 {
                        let item = HeapItem {
                            score: sc,
                            chunk_id: c.chunk_id,
                            dense_slot: c.dense_slot,
                            section_id: c.section_id,
                            emb_state: c.emb_state,
                        };
                        push_hit(&mut top_heap, item, opts.top_k);
                        if opts.include_null_vector_lane
                            && matches!(c.emb_state, EMB_EMPTY | EMB_NULL | EMB_PENDING)
                        {
                            push_hit(&mut null_heap, item, opts.top_k);
                        }
                    }
                }
            }
        }

        for (i, seg) in seg_set.segments.iter().enumerate().rev() {
            Self::search_segment_wand(
                seg,
                &seg_term_entries[i],
                &q_terms,
                &term_idfs,
                avgdl,
                &seg_dead_slots[i],
                allowed_pages,
                opts,
                &mut top_heap,
                &mut null_heap,
                &mut stats,
            )?;
        }

        Ok(Self::finalize_results(top_heap, null_heap, stats))
    }

    #[allow(clippy::too_many_arguments)]
    fn search_segment_wand(
        seg: &Bm25Segment,
        entries: &[Option<crate::segment::DictEntry>],
        q_terms: &[(u64, u16)],
        term_idfs: &[f64],
        avgdl: f64,
        dead_slots: &HashSet<u32>,
        allowed_pages: Option<&RoaringBitmap>,
        opts: &Bm25SearchOptions,
        top_heap: &mut BinaryHeap<HeapItem>,
        null_heap: &mut BinaryHeap<HeapItem>,
        stats: &mut Bm25SearchStats,
    ) -> io::Result<()> {
        struct PostingCursor {
            term_idx: usize,
            weight: f64,
            ub_scale: f64,
            parsed: Arc<ParsedPostingBlob>,
            blk_idx: usize,
            decoded: bool,
            decoded_docs: Vec<(u32, u32)>,
            doc_pos: usize,
            cur_doc: u32,
            cur_tf: u32,
            cur_rem_ub: f64,
        }

        impl PostingCursor {
            #[inline]
            fn num_blocks(&self) -> usize {
                self.parsed.blocks.len()
            }

            #[inline]
            fn current_block_meta(&self) -> WandBlockMeta {
                self.parsed.blocks[self.blk_idx]
            }

            fn set_exhausted(&mut self) {
                self.blk_idx = self.parsed.blocks.len();
                self.decoded = true;
                self.decoded_docs.clear();
                self.doc_pos = 0;
                self.cur_doc = u32::MAX;
                self.cur_tf = 0;
                self.cur_rem_ub = 0.0;
            }

            fn enter_block_shallow(&mut self, bidx: usize, min_target: u32) {
                if bidx >= self.parsed.blocks.len() {
                    self.set_exhausted();
                    return;
                }
                self.blk_idx = bidx;
                self.decoded = false;
                self.decoded_docs.clear();
                self.doc_pos = 0;
                let lb = if bidx == 0 {
                    0
                } else {
                    self.parsed.blocks[bidx - 1].max_doc_id.saturating_add(1)
                };
                self.cur_doc = min_target.max(lb);
                self.cur_tf = 0;
                self.cur_rem_ub = self.ub_scale * self.parsed.norm_suffix_ubs[bidx];
            }

            fn ensure_decoded(&mut self, stats: &mut Bm25SearchStats) {
                while !self.decoded && self.cur_doc != u32::MAX {
                    if self.blk_idx >= self.parsed.blocks.len() {
                        self.set_exhausted();
                        return;
                    }
                    let target = self.cur_doc;
                    let blk = self.parsed.blocks[self.blk_idx];
                    self.decoded_docs.clear();
                    self.doc_pos = 0;
                    stats.blocks_evaluated += 1;
                    let slice = &self.parsed.blob[self.parsed.data_start + blk.data_off as usize
                        ..self.parsed.data_start + blk.data_off as usize + blk.data_len as usize];
                    let mut pos = 0;
                    let mut doc = 0_u32;
                    self.decoded_docs.reserve(blk.count as usize);
                    for _ in 0..blk.count {
                        doc += decode_varint(slice, &mut pos);
                        let tf = decode_varint(slice, &mut pos);
                        self.decoded_docs.push((doc, tf));
                    }
                    self.decoded = true;
                    let p = self.decoded_docs.partition_point(|&(d, _)| d < target);
                    if p < self.decoded_docs.len() {
                        self.doc_pos = p;
                        let (d, t) = self.decoded_docs[p];
                        self.cur_doc = d;
                        self.cur_tf = t;
                        return;
                    }
                    // Target fell beyond last doc of this block; step shallow to next block
                    self.enter_block_shallow(self.blk_idx + 1, target);
                }
            }

            /// Advances cursor lazily to first doc `>= target` WITHOUT decoding skipped blocks!
            fn advance_shallow(&mut self, target: u32, stats: &mut Bm25SearchStats) {
                if self.cur_doc >= target || self.cur_doc == u32::MAX {
                    return;
                }
                let blocks = &self.parsed.blocks;
                if self.blk_idx < blocks.len() && blocks[self.blk_idx].max_doc_id >= target {
                    if self.decoded {
                        while self.doc_pos < self.decoded_docs.len()
                            && self.decoded_docs[self.doc_pos].0 < target
                        {
                            self.doc_pos += 1;
                        }
                        if self.doc_pos < self.decoded_docs.len() {
                            let (d, t) = self.decoded_docs[self.doc_pos];
                            self.cur_doc = d;
                            self.cur_tf = t;
                        } else {
                            self.enter_block_shallow(self.blk_idx + 1, target);
                        }
                    } else {
                        // Still undecoded inside current block: tighten lower bound without decoding!
                        self.cur_doc = target;
                    }
                    return;
                }
                let start_blk = self.blk_idx + 1;
                if start_blk >= blocks.len() {
                    self.set_exhausted();
                    return;
                }
                let skipped = blocks[start_blk..].partition_point(|b| b.max_doc_id < target);
                stats.blocks_skipped += skipped as u64;
                if !self.decoded {
                    // Current block was never decoded before being skipped!
                    stats.blocks_skipped += 1;
                }
                let next_blk = start_blk + skipped;
                self.enter_block_shallow(next_blk, target);
            }

            #[inline]
            fn block_ub_covering(&self, doc: u32) -> (f64, u32) {
                let blocks = &self.parsed.blocks;
                if self.blk_idx >= blocks.len() {
                    return (0.0, u32::MAX);
                }
                if blocks[self.blk_idx].max_doc_id >= doc {
                    return (
                        self.ub_scale * self.parsed.norm_block_ubs[self.blk_idx],
                        blocks[self.blk_idx].max_doc_id,
                    );
                }
                let bi = self.blk_idx
                    + 1
                    + blocks[self.blk_idx + 1..].partition_point(|b| b.max_doc_id < doc);
                if bi >= blocks.len() {
                    return (0.0, u32::MAX);
                }
                (
                    self.ub_scale * self.parsed.norm_block_ubs[bi],
                    blocks[bi].max_doc_id,
                )
            }
        }

        let mut cursors: Vec<PostingCursor> = Vec::with_capacity(q_terms.len());
        for (ti, &(_, qtf)) in q_terms.iter().enumerate() {
            let Some(e) = entries[ti] else { continue };
            let weight = f64::from(qtf) * term_idfs[ti];
            if weight <= 0.0 {
                continue;
            }
            let parsed = seg.read_postings_parsed(e)?;
            if parsed.blocks.is_empty() {
                continue;
            }
            let ratio = if avgdl > parsed.seg_avgdl {
                avgdl / parsed.seg_avgdl.max(1e-9)
            } else {
                1.0
            };
            let ub_scale = weight * ratio * (1.0 + 1e-12);
            let init_rem = ub_scale * parsed.norm_suffix_ubs[0];
            let mut pc = PostingCursor {
                term_idx: ti,
                weight,
                ub_scale,
                parsed,
                blk_idx: 0,
                decoded: false,
                decoded_docs: Vec::new(),
                doc_pos: 0,
                cur_doc: 0,
                cur_tf: 0,
                cur_rem_ub: init_rem,
            };
            pc.ensure_decoded(stats);
            if pc.cur_doc != u32::MAX {
                cursors.push(pc);
            }
        }

        if cursors.is_empty() {
            return Ok(());
        }

        let push_hit = |heap: &mut BinaryHeap<HeapItem>, item: HeapItem, k: usize| {
            if heap.len() < k {
                heap.push(item);
            } else if let Some(&min_top) = heap.peek()
                && (item.score > min_top.score
                    || (item.score == min_top.score && item.chunk_id < min_top.chunk_id))
            {
                heap.pop();
                heap.push(item);
            }
        };

        let eff_k = if opts.include_null_vector_lane {
            opts.top_k.max(20)
        } else {
            opts.top_k
        };

        let mut cached_page_idx: u64 = u64::MAX;
        let mut cached_page: Option<Arc<Vec<u8>>> = None;
        let cm_base_off = seg.header.chunk_meta_off;
        let mut read_cm_fast = |doc_id: u32| -> io::Result<crate::segment::ChunkMetaDisk> {
            let abs_off = cm_base_off + u64::from(doc_id) * crate::segment::CHUNK_META_BYTES as u64;
            let page_idx = abs_off >> 12;
            let in_page = (abs_off & 4095) as usize;
            if in_page + crate::segment::CHUNK_META_BYTES <= 4096 {
                if page_idx != cached_page_idx {
                    cached_page = Some(seg.read_page_raw(page_idx)?);
                    cached_page_idx = page_idx;
                }
                let p = cached_page.as_ref().unwrap();
                if in_page + crate::segment::CHUNK_META_BYTES <= p.len() {
                    let arr: [u8; crate::segment::CHUNK_META_BYTES] = p
                        [in_page..in_page + crate::segment::CHUNK_META_BYTES]
                        .try_into()
                        .unwrap();
                    return Ok(crate::segment::ChunkMetaDisk::decode(&arr));
                }
            }
            seg.read_chunk_meta(doc_id)
        };

        // Exact Block-Max MaxScore: partition terms by suffix upper bound ascending so high-DF
        // low-IDF terms become non-essential once top_heap reaches eff_k and are probed lazily only
        // on candidate docs produced by rare essential terms (preserves bit-exact scores & ties).
        cursors.sort_unstable_by(|a, b| {
            a.cur_rem_ub
                .total_cmp(&b.cur_rem_ub)
                .then_with(|| b.num_blocks().cmp(&a.num_blocks()))
                .then_with(|| a.term_idx.cmp(&b.term_idx))
        });

        let m = cursors.len();
        let eps = 1e-12_f64;
        let mut prefix_ub = vec![0.0_f64; m];
        let mut non_ess_bm_ub = vec![0.0_f64; m];
        let mut matched: Vec<usize> = Vec::with_capacity(m);

        loop {
            let top_full = top_heap.len() >= eff_k;
            let null_full = !opts.include_null_vector_lane || null_heap.len() >= opts.top_k;
            let heap_full = top_full && null_full;
            let threshold = if heap_full {
                let top_min = top_heap.peek().map(|h| h.score).unwrap_or(0.0);
                if opts.include_null_vector_lane {
                    let null_min = null_heap.peek().map(|h| h.score).unwrap_or(0.0);
                    top_min.min(null_min)
                } else {
                    top_min
                }
            } else {
                0.0
            };

            // 1. Recompute prefix suffix-UBs and essential boundary first_ess
            let mut acc = 0.0_f64;
            for i in 0..m {
                acc += cursors[i].cur_rem_ub;
                prefix_ub[i] = acc;
            }
            if heap_full && prefix_ub[m - 1] + eps < threshold {
                for c in &cursors {
                    if c.blk_idx < c.num_blocks() {
                        stats.blocks_skipped +=
                            c.num_blocks().saturating_sub(c.blk_idx + usize::from(c.decoded))
                                as u64;
                    }
                }
                break;
            }

            let mut first_ess = 0_usize;
            if heap_full {
                while first_ess < m && prefix_ub[first_ess] + eps < threshold {
                    first_ess += 1;
                }
                if first_ess >= m {
                    for c in &cursors {
                        if c.blk_idx < c.num_blocks() {
                            stats.blocks_skipped += c
                                .num_blocks()
                                .saturating_sub(c.blk_idx + usize::from(c.decoded))
                                as u64;
                        }
                    }
                    break;
                }
            }

            // 2. Pick smallest candidate doc_id among essential cursors first_ess..m
            let mut cand_doc = u32::MAX;
            for c in &cursors[first_ess..m] {
                if c.cur_doc < cand_doc {
                    cand_doc = c.cur_doc;
                }
            }
            if cand_doc == u32::MAX {
                for c in &cursors[..first_ess] {
                    if c.blk_idx < c.num_blocks() {
                        stats.blocks_skipped +=
                            c.num_blocks().saturating_sub(c.blk_idx + usize::from(c.decoded))
                                as u64;
                    }
                }
                break;
            }

            // Ensure essential cursors currently at cand_doc are decoded before scoring
            let mut any_ess_moved = false;
            for c in &mut cursors[first_ess..m] {
                if c.cur_doc == cand_doc && !c.decoded {
                    c.ensure_decoded(stats);
                    if c.cur_doc != cand_doc {
                        any_ess_moved = true;
                    }
                }
            }
            if any_ess_moved {
                continue;
            }

            // 3. Gather matching essential cursors and tighten doc_len lower bound
            matched.clear();
            let mut min_dl_tight: u16 = 0;
            for (i, c) in cursors.iter().enumerate().skip(first_ess) {
                if c.cur_doc == cand_doc {
                    matched.push(i);
                    let b = c.current_block_meta();
                    if b.min_dl > min_dl_tight {
                        min_dl_tight = b.min_dl;
                    }
                    if b.max_dl > 0 && b.min_dl == b.max_dl {
                        min_dl_tight = b.min_dl;
                    }
                }
            }
            if matched.is_empty() {
                continue;
            }

            let mut sc_ub = 0.0_f64;
            for &i in &matched {
                sc_ub += cursors[i].weight
                    * bm25_tf_component(cursors[i].cur_tf, u32::from(min_dl_tight), avgdl);
            }

            // 4. Fast suffix-UB prune before touching any non-essential list
            let rem_non_ess_suffix = if first_ess > 0 {
                prefix_ub[first_ess - 1]
            } else {
                0.0
            };
            let mut survived = !heap_full || (sc_ub + rem_non_ess_suffix + eps >= threshold);

            // 5. Block-Max non-essential check (zero block decodes) followed by rare-first lazy probe
            if survived && first_ess > 0 {
                let mut bm_rem_total = 0.0_f64;
                for j in 0..first_ess {
                    let ub = if cursors[j].cur_doc <= cand_doc {
                        cursors[j].block_ub_covering(cand_doc).0
                    } else {
                        0.0
                    };
                    non_ess_bm_ub[j] = ub;
                    bm_rem_total += ub;
                }
                if heap_full && sc_ub + bm_rem_total + eps < threshold {
                    survived = false;
                } else {
                    let mut rem_bm = bm_rem_total;
                    for j in (0..first_ess).rev() {
                        rem_bm -= non_ess_bm_ub[j];
                        if non_ess_bm_ub[j] > 0.0 {
                            cursors[j].advance_shallow(cand_doc, stats);
                            if cursors[j].cur_doc <= cand_doc {
                                cursors[j].ensure_decoded(stats);
                                if cursors[j].cur_doc == cand_doc {
                                    matched.push(j);
                                    let b = cursors[j].current_block_meta();
                                    let mut dl_tightened = false;
                                    if b.min_dl > min_dl_tight {
                                        min_dl_tight = b.min_dl;
                                        dl_tightened = true;
                                    }
                                    if b.max_dl > 0 && b.min_dl == b.max_dl && min_dl_tight != b.min_dl {
                                        min_dl_tight = b.min_dl;
                                        dl_tightened = true;
                                    }
                                    if dl_tightened {
                                        sc_ub = 0.0;
                                        for &k in &matched {
                                            sc_ub += cursors[k].weight
                                                * bm25_tf_component(
                                                    cursors[k].cur_tf,
                                                    u32::from(min_dl_tight),
                                                    avgdl,
                                                );
                                        }
                                    } else {
                                        sc_ub += cursors[j].weight
                                            * bm25_tf_component(
                                                cursors[j].cur_tf,
                                                u32::from(min_dl_tight),
                                                avgdl,
                                            );
                                    }
                                }
                            }
                        }
                        if heap_full && sc_ub + rem_bm + eps < threshold {
                            survived = false;
                            break;
                        }
                    }
                }
            }

            // 6. Score surviving candidate using ChunkMetaDisk
            if survived && (!heap_full || sc_ub + eps >= threshold) {
                let cm = read_cm_fast(cand_doc)?;
                let skip = cm.emb_state == EMB_QUARANTINED
                    || (!dead_slots.is_empty() && dead_slots.contains(&cm.dense_slot))
                    || allowed_pages.is_some_and(|a| !a.contains(cm.dense_slot));

                if !skip {
                    // Canonicalize term summation order by term_idx so IEEE-754 rounding is
                    // bit-identical across essential/non-essential transitions and segment merges.
                    if matched.len() > 1 {
                        matched.sort_unstable_by_key(|&k| cursors[k].term_idx);
                    }
                    let mut sc = 0.0_f64;
                    for &k in &matched {
                        sc += cursors[k].weight
                            * bm25_tf_component(cursors[k].cur_tf, cm.doc_len, avgdl);
                    }
                    if !heap_full || sc + eps >= threshold {
                        let item = HeapItem {
                            score: sc,
                            chunk_id: cm.chunk_id,
                            dense_slot: cm.dense_slot,
                            section_id: cm.section_id,
                            emb_state: cm.emb_state,
                        };
                        push_hit(top_heap, item, eff_k);
                        if opts.include_null_vector_lane
                            && matches!(cm.emb_state, EMB_EMPTY | EMB_NULL | EMB_PENDING)
                        {
                            push_hit(null_heap, item, opts.top_k);
                        }
                    }
                }
            }

            // 7. Advance only essential cursors currently at cand_doc
            let next_doc = cand_doc.saturating_add(1);
            for c in &mut cursors[first_ess..m] {
                if c.cur_doc == cand_doc {
                    c.advance_shallow(next_doc, stats);
                }
            }
        }

        while top_heap.len() > opts.top_k {
            top_heap.pop();
        }
        Ok(())
    }

    fn finalize_results(
        top_heap: BinaryHeap<HeapItem>,
        null_heap: BinaryHeap<HeapItem>,
        stats: Bm25SearchStats,
    ) -> Bm25SearchResult {
        let mut hits: Vec<Bm25Hit> = top_heap
            .into_iter()
            .map(|h| Bm25Hit {
                chunk_id: h.chunk_id,
                dense_slot: h.dense_slot,
                section_id: h.section_id,
                emb_state: h.emb_state,
                score: h.score,
            })
            .collect();
        hits.sort_by(|a, b| {
            b.score
                .total_cmp(&a.score)
                .then_with(|| a.chunk_id.cmp(&b.chunk_id))
        });

        let mut null_vector_hits: Vec<Bm25Hit> = null_heap
            .into_iter()
            .map(|h| Bm25Hit {
                chunk_id: h.chunk_id,
                dense_slot: h.dense_slot,
                section_id: h.section_id,
                emb_state: h.emb_state,
                score: h.score,
            })
            .collect();
        null_vector_hits.sort_by(|a, b| {
            b.score
                .total_cmp(&a.score)
                .then_with(|| a.chunk_id.cmp(&b.chunk_id))
        });

        Bm25SearchResult {
            hits,
            null_vector_hits,
            stats,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gbrain_contract::WalTailMask;
    use gbrain_meta_graph::EMB_READY;

    #[test]
    fn exact_oracle_parity_and_quarantined_suppression() {
        let tmp = std::env::temp_dir().join(format!("gbrain-bm25-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let inputs = vec![
            Bm25ChunkInput {
                chunk_id: 1,
                dense_slot: 0,
                section_id: 0,
                emb_state: EMB_READY,
                is_public_at_build: true,
                text: "rust storage engine preallocated wal".into(),
                pre_tokens: None,
            },
            Bm25ChunkInput {
                chunk_id: 2,
                dense_slot: 1,
                section_id: 4,
                emb_state: EMB_QUARANTINED,
                is_public_at_build: true,
                text: "rust storage engine quarantined payload".into(),
                pre_tokens: None,
            },
            Bm25ChunkInput {
                chunk_id: 3,
                dense_slot: 2,
                section_id: 7,
                emb_state: EMB_NULL,
                is_public_at_build: false,
                text: "buried governing clause rust storage".into(),
                pre_tokens: None,
            },
        ];
        let eng = TieredBm25Engine::build_initial_segment(&tmp, Lsn(3), &inputs).unwrap();
        let snap = ConsistentSnapshot {
            checkpoint_lsn: Lsn(3),
            durable_lsn: Lsn(3),
            policy_epoch: 0,
            caller_grant_epoch: 0,
            wal_tail_mask: WalTailMask::default(),
        };
        let res = eng
            .search("rust storage", None, &snap, &Bm25SearchOptions::default())
            .unwrap();
        assert!(res.hits.iter().all(|h| h.dense_slot != 1));
        assert_eq!(res.hits.len(), 2);
        assert_eq!(res.null_vector_hits.len(), 1);
        assert_eq!(res.null_vector_hits[0].chunk_id, 3);
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn tier2_streaming_merge_10_segments_exact_score_parity_and_cancel() {
        let tmp = std::env::temp_dir().join(format!("gbrain-bm25-tier2-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let bm_dir = tmp.join("bm25");
        std::fs::create_dir_all(&bm_dir).unwrap();

        let vocab = [
            "quantum", "storage", "engine", "compaction", "vector",
            "graph", "roaring", "bitmap", "durability", "snapshot",
            "latency", "throughput", "pipeline", "wal", "kernel",
        ];
        let mut seg_names = Vec::new();
        let mut cid = 1_u64;
        for seg_idx in 0..10_u64 {
            let mut inputs = Vec::new();
            for j in 0..50_u32 {
                let slot = (seg_idx as u32) * 50 + j;
                let w1 = vocab[(slot as usize) % vocab.len()];
                let w2 = vocab[((slot as usize) * 3 + 1) % vocab.len()];
                let w3 = vocab[((slot as usize) * 7 + 2) % vocab.len()];
                let repeat = (j % 5) + 1;
                let mut txt = format!("{w1} {w2} {w3}");
                for _ in 0..repeat {
                    txt.push(' ');
                    txt.push_str(w1);
                }
                let emb = if j == 49 {
                    EMB_QUARANTINED
                } else if j == 48 {
                    EMB_NULL
                } else {
                    EMB_READY
                };
                inputs.push(Bm25ChunkInput {
                    chunk_id: cid,
                    dense_slot: slot,
                    section_id: 0,
                    emb_state: emb,
                    is_public_at_build: slot.is_multiple_of(2),
                    text: txt,
                    pre_tokens: None,
                });
                cid += 1;
            }
            let name = format!("bm25_seg_{:010}.bin", seg_idx + 1);
            Bm25Segment::build_to_path(&bm_dir.join(&name), seg_idx + 1, Lsn(1), Lsn(1), &inputs)
                .unwrap();
            seg_names.push(name);
        }

        let eng = TieredBm25Engine::publish_streaming_segments(&tmp, Lsn(1), seg_names).unwrap();
        assert_eq!(eng.segment_count(), 10);

        // Overwrite slot 5 in L0 and delete slot 10 in L0
        eng.apply_put_page(
            5,
            Lsn(2),
            true,
            vec![(99_999, 0, EMB_READY, "quantum quantum storage engine snapshot".into())],
        );
        eng.apply_delete_or_purge_page(10, Lsn(3));

        let snap_before = ConsistentSnapshot {
            checkpoint_lsn: Lsn(1),
            durable_lsn: Lsn(3),
            policy_epoch: 0,
            caller_grant_epoch: 0,
            wal_tail_mask: WalTailMask::default(),
        };
        let q = "quantum storage engine snapshot latency";
        let before = eng
            .search(q, None, &snap_before, &Bm25SearchOptions::default())
            .unwrap();
        let before_pub = eng
            .search(
                q,
                None,
                &snap_before,
                &Bm25SearchOptions {
                    public_world_idf: true,
                    ..Default::default()
                },
            )
            .unwrap();

        // Compact all 10 segments + L0 into ONE Tier-2 base segment with I/O rate limit!
        let (mgen, cp_lsn) = eng.compact_tier2(64 * 1024 * 1024, &HashSet::new()).unwrap();
        assert!(mgen >= 2);
        assert_eq!(cp_lsn, Lsn(3));
        assert_eq!(eng.segment_count(), 1);
        assert_eq!(eng.tier2_compactions_completed(), 1);

        // Reopen from disk to prove atomic CURRENT manifest durability
        let eng2 = TieredBm25Engine::open_or_empty(&tmp).unwrap();
        assert_eq!(eng2.segment_count(), 1);
        let snap_after = ConsistentSnapshot {
            checkpoint_lsn: Lsn(3),
            durable_lsn: Lsn(3),
            policy_epoch: 0,
            caller_grant_epoch: 0,
            wal_tail_mask: WalTailMask::default(),
        };
        let after = eng2
            .search(q, None, &snap_after, &Bm25SearchOptions::default())
            .unwrap();
        let after_pub = eng2
            .search(
                q,
                None,
                &snap_after,
                &Bm25SearchOptions {
                    public_world_idf: true,
                    ..Default::default()
                },
            )
            .unwrap();

        // Exact hit ID & score parity (< 1e-12 floating-point diff)!
        assert_eq!(before.hits.len(), after.hits.len());
        for (a, b) in before.hits.iter().zip(after.hits.iter()) {
            assert_eq!(a.chunk_id, b.chunk_id);
            assert_eq!(a.dense_slot, b.dense_slot);
            assert!((a.score - b.score).abs() < 1e-10, "score drift: {} vs {}", a.score, b.score);
        }
        assert_eq!(before_pub.hits.len(), after_pub.hits.len());
        for (idx, (a, b)) in before_pub.hits.iter().zip(after_pub.hits.iter()).enumerate() {
            assert_eq!(
                a.chunk_id, b.chunk_id,
                "idx={idx} before={:?} after={:?}", before_pub.hits, after_pub.hits
            );
            assert!((a.score - b.score).abs() < 1e-10);
        }
        // Quarantined slots (49, 99, ...) and deleted slot 10 MUST be completely absent!
        for h in &after.hits {
            assert_ne!(h.dense_slot, 10);
            assert_ne!(h.dense_slot % 50, 49);
        }

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn maxscore_exact_parity_against_brute_force_with_ties_and_filters() {
        let tmp = std::env::temp_dir().join(format!("gbrain-bm25-ms-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let bm_dir = tmp.join("bm25");
        std::fs::create_dir_all(&bm_dir).unwrap();

        let common = ["alpha", "beta", "gamma", "delta", "epsilon"];
        let rare = ["quasar", "neutrino", "tachyon", "muon", "fermion"];
        let mut inputs = Vec::new();
        for i in 0..800_u32 {
            let mut txt = format!("{} {}", common[(i as usize) % 5], common[((i as usize) * 2 + 1) % 5]);
            if i % 3 == 0 {
                txt.push(' ');
                txt.push_str(common[((i as usize) * 3 + 2) % 5]);
            }
            if i % 17 == 0 {
                txt.push(' ');
                txt.push_str(rare[(i as usize / 17) % 5]);
            }
            if i % 40 == 0 {
                txt.push_str(" alpha beta gamma quasar");
            }
            inputs.push(Bm25ChunkInput {
                chunk_id: u64::from(i) + 1,
                dense_slot: i,
                section_id: 0,
                emb_state: if i % 25 == 0 { EMB_NULL } else { EMB_READY },
                is_public_at_build: true,
                text: txt,
                pre_tokens: None,
            });
        }
        let seg_name = "bm25_seg_0000000001.bin".to_string();
        Bm25Segment::build_to_path(&bm_dir.join(&seg_name), 1, Lsn(1), Lsn(1), &inputs).unwrap();
        let eng = TieredBm25Engine::publish_streaming_segments(&tmp, Lsn(1), vec![seg_name]).unwrap();

        // Also build an L0-only reference engine with identical docs (L0 scores via exact brute-force!)
        let tmp_ref = std::env::temp_dir().join(format!("gbrain-bm25-ms-ref-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp_ref);
        let ref_eng = TieredBm25Engine::open_or_empty(&tmp_ref).unwrap();
        for inp in &inputs {
            ref_eng.apply_put_page(
                inp.dense_slot,
                Lsn(1),
                true,
                vec![(inp.chunk_id, inp.section_id, inp.emb_state, inp.text.clone())],
            );
        }

        let snap = ConsistentSnapshot {
            checkpoint_lsn: Lsn(1),
            durable_lsn: Lsn(1),
            policy_epoch: 0,
            caller_grant_epoch: 0,
            wal_tail_mask: gbrain_contract::WalTailMask::default(),
        };
        let mut allow = RoaringBitmap::new();
        for i in (0..800_u32).step_by(2) {
            allow.insert(i);
        }

        for q in [
            "alpha",
            "alpha beta",
            "alpha beta gamma delta quasar",
            "alpha beta gamma delta epsilon neutrino",
        ] {
            for filt in [None, Some(&allow)] {
                let got = eng.search(q, filt, &snap, &Bm25SearchOptions { top_k: 10, ..Default::default() }).unwrap();
                let exp = ref_eng.search(q, filt, &snap, &Bm25SearchOptions { top_k: 10, ..Default::default() }).unwrap();
                assert_eq!(got.hits.len(), exp.hits.len(), "q={q}");
                for (a, b) in got.hits.iter().zip(exp.hits.iter()) {
                    assert_eq!(a.chunk_id, b.chunk_id, "q={q}");
                    assert!((a.score - b.score).abs() < 1e-10, "q={q} {} vs {}", a.score, b.score);
                }
            }
        }
        let _ = std::fs::remove_dir_all(&tmp);
        let _ = std::fs::remove_dir_all(&tmp_ref);
    }

    #[test]
    fn gbbm2504_public_df_zero_scan_and_incremental_flip_exact_parity() {
        let tmp = std::env::temp_dir().join(format!("gbrain-bm25-v4-pubdf-{}", std::process::id()));
        let tmp_ref = std::env::temp_dir().join(format!("gbrain-bm25-v4-ref-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let _ = std::fs::remove_dir_all(&tmp_ref);

        let vocab = ["cobalt", "protocol", "anchor", "meridian", "quasar", "vault"];
        let mut inputs = Vec::new();
        let mut cur_pub = RoaringBitmap::new();
        for slot in 0..500_u32 {
            let is_pub = slot < 400;
            if is_pub {
                cur_pub.insert(slot);
            }
            let w0 = vocab[(slot as usize) % vocab.len()];
            let w1 = vocab[((slot as usize) * 3 + 1) % vocab.len()];
            let text = format!("doc{slot:04} {w0} {w1} sharedtoken");
            inputs.push(Bm25ChunkInput {
                chunk_id: u64::from(slot) + 1,
                dense_slot: slot,
                section_id: 0,
                emb_state: EMB_READY,
                is_public_at_build: is_pub,
                text,
                pre_tokens: None,
            });
        }

        let eng = TieredBm25Engine::build_initial_segment(&tmp, Lsn(1), &inputs).unwrap();
        let ref_eng = TieredBm25Engine::open_or_empty(&tmp_ref).unwrap();
        for inp in &inputs {
            ref_eng.apply_put_page(
                inp.dense_slot,
                Lsn(1),
                inp.is_public_at_build,
                vec![(inp.chunk_id, inp.section_id, inp.emb_state, inp.text.clone())],
            );
        }

        // Verify v4 segment metadata
        {
            let ss = eng.seg_set.read().unwrap();
            let seg = &ss.segments[0];
            assert!(seg.header.format_v4);
            assert_eq!(seg.public_slots.as_ref().unwrap().len(), 400);
            let e = seg
                .lookup_term(crate::tokenizer::term_hash("sharedtoken"))
                .unwrap()
                .unwrap();
            assert_eq!(e.df, 500);
            assert_eq!(e.public_df, Some(400));
        }

        let assert_exact_parity = |eng: &TieredBm25Engine,
                                   ref_eng: &TieredBm25Engine,
                                   pub_bm: &RoaringBitmap,
                                   snap: &ConsistentSnapshot,
                                   stage: &str| {
            let opts = Bm25SearchOptions {
                top_k: 10,
                public_world_idf: true,
                current_public_pages: Some(Arc::new(pub_bm.clone())),
                ..Default::default()
            };
            for q in ["cobalt protocol sharedtoken", "doc0005 cobalt sharedtoken", "meridian vault"] {
                let got = eng.search(q, Some(pub_bm), snap, &opts).unwrap();
                let exp = ref_eng.search(q, Some(pub_bm), snap, &opts).unwrap();
                assert_eq!(
                    got.stats.dead_df_cache_misses, 0,
                    "[{stage}] q={q}: GBBM2504 MUST NOT fall back to full posting-list dead_df_cache scan"
                );
                assert_eq!(got.hits.len(), exp.hits.len(), "[{stage}] q={q} len mismatch");
                for (a, b) in got.hits.iter().zip(exp.hits.iter()) {
                    assert_eq!(a.chunk_id, b.chunk_id, "[{stage}] q={q} chunk mismatch");
                    assert!(
                        (a.score - b.score).abs() < 1e-11,
                        "[{stage}] q={q} score drift: {} vs {}",
                        a.score,
                        b.score
                    );
                }
            }
        };

        let snap1 = ConsistentSnapshot {
            checkpoint_lsn: Lsn(1),
            durable_lsn: Lsn(1),
            policy_epoch: 0,
            caller_grant_epoch: 0,
            wal_tail_mask: WalTailMask::default(),
        };
        assert_exact_parity(&eng, &ref_eng, &cur_pub, &snap1, "initial_v4_zero_flips");

        // Transition 1: Demote 25 public slots (350..375) + Promote 25 private slots (400..425)
        for s in 350..375_u32 {
            cur_pub.remove(s);
        }
        for s in 400..425_u32 {
            cur_pub.insert(s);
        }
        assert_exact_parity(&eng, &ref_eng, &cur_pub, &snap1, "demote_25_and_promote_25");

        // Transition 2: Delete a previously demoted slot (355) & overwrite a previously promoted slot (405)
        eng.apply_delete_or_purge_page(355, Lsn(2));
        ref_eng.apply_delete_or_purge_page(355, Lsn(2));
        eng.apply_put_page(
            405,
            Lsn(3),
            true,
            vec![(99_405, 0, EMB_READY, "doc0405 cobalt protocol quasar sharedtoken".into())],
        );
        ref_eng.apply_put_page(
            405,
            Lsn(3),
            true,
            vec![(99_405, 0, EMB_READY, "doc0405 cobalt protocol quasar sharedtoken".into())],
        );
        cur_pub.insert(360);
        let snap3 = ConsistentSnapshot {
            checkpoint_lsn: Lsn(1),
            durable_lsn: Lsn(3),
            policy_epoch: 1,
            caller_grant_epoch: 0,
            wal_tail_mask: WalTailMask::default(),
        };
        assert_exact_parity(&eng, &ref_eng, &cur_pub, &snap3, "delete_demoted_overwrite_promoted_revert");

        // Transition 3: Tier-2 compaction with visibility reconciliation bakes cur_pub into segment!
        let (_mg, cp_lsn) = eng
            .compact_tier2_with_public(0, &HashSet::new(), Some(&cur_pub))
            .unwrap();
        assert_eq!(cp_lsn, Lsn(3));
        let eng2 = TieredBm25Engine::open_or_empty(&tmp).unwrap();
        {
            let ss = eng2.seg_set.read().unwrap();
            let seg = &ss.segments[0];
            assert!(seg.header.format_v4);
            let expected_pub = &seg.present_slots & &cur_pub;
            assert_eq!(seg.public_slots.as_ref().unwrap(), &expected_pub);
        }
        let snap_after = ConsistentSnapshot {
            checkpoint_lsn: Lsn(3),
            durable_lsn: Lsn(3),
            policy_epoch: 1,
            caller_grant_epoch: 0,
            wal_tail_mask: WalTailMask::default(),
        };
        assert_exact_parity(&eng2, &ref_eng, &cur_pub, &snap_after, "post_tier2_reconciled_reopen");

        let _ = std::fs::remove_dir_all(&tmp);
        let _ = std::fs::remove_dir_all(&tmp_ref);
    }

    #[test]
    fn legacy_gbbm2503_segment_backward_compat_and_batch_slot_stats() {
        use crate::segment::{BM25_SEG_MAGIC, ChunkMetaDisk, HEADER_BYTES, SegmentHeader};
        use std::os::unix::fs::FileExt;

        let tmp = std::env::temp_dir().join(format!("gbrain-bm25-v3-compat-{}", std::process::id()));
        let tmp_ref = std::env::temp_dir().join(format!("gbrain-bm25-v3-ref-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let _ = std::fs::remove_dir_all(&tmp_ref);
        let bm_dir = tmp.join("bm25");
        std::fs::create_dir_all(&bm_dir).unwrap();

        let ref_eng = TieredBm25Engine::open_or_empty(&tmp_ref).unwrap();
        let mut present_slots = RoaringBitmap::new();
        let mut chunk_meta_bytes = Vec::new();
        let mut inverted: HashMap<u64, Vec<(u32, u16, u16)>> = HashMap::new();
        let mut fwd_entries: Vec<(u32, Vec<u8>)> = Vec::new();
        let mut public_doc_count = 0_u32;
        let mut total_doc_len = 0_u64;
        let mut public_total_doc_len = 0_u64;

        for slot in 0..200_u32 {
            let is_pub = slot < 100;
            let txt = format!("legacytoken sharedword item{slot:03}");
            let (dl, terms) = tokenize_tf(&txt);
            let dl = dl.max(1);
            ref_eng.apply_put_page(slot, Lsn(1), is_pub, vec![(u64::from(slot) + 1, 0, EMB_READY, txt)]);
            present_slots.insert(slot);
            total_doc_len += u64::from(dl);
            if is_pub {
                public_doc_count += 1;
                public_total_doc_len += u64::from(dl);
            }
            chunk_meta_bytes.extend_from_slice(
                &ChunkMetaDisk {
                    chunk_id: u64::from(slot) + 1,
                    dense_slot: slot,
                    doc_len: dl,
                    section_id: 0,
                    emb_state: EMB_READY,
                    is_public_at_build: u8::from(is_pub),
                    flags: 0,
                }
                .encode(),
            );
            for &(th, tf) in &terms {
                inverted.entry(th).or_default().push((slot, tf, dl as u16));
            }
            let mut fbuf = Vec::new();
            fbuf.extend_from_slice(&1_u16.to_le_bytes());
            fbuf.extend_from_slice(&(u64::from(slot) + 1).to_le_bytes());
            fbuf.extend_from_slice(&slot.to_le_bytes());
            fbuf.extend_from_slice(&dl.to_le_bytes());
            fbuf.extend_from_slice(&0_u16.to_le_bytes());
            fbuf.push(EMB_READY);
            fbuf.push(u8::from(is_pub));
            fbuf.extend_from_slice(&(terms.len() as u16).to_le_bytes());
            for &(th, tf) in &terms {
                fbuf.extend_from_slice(&th.to_le_bytes());
                fbuf.extend_from_slice(&tf.to_le_bytes());
            }
            fwd_entries.push((slot, fbuf));
        }

        let seg_name = "bm25_seg_0000000001.bin".to_string();
        let seg_path = bm_dir.join(&seg_name);
        let mut out = File::create(&seg_path).unwrap();
        out.write_all(&[0_u8; HEADER_BYTES]).unwrap();
        let mut cur_off = HEADER_BYTES as u64;
        let chunk_meta_off = cur_off;
        out.write_all(&chunk_meta_bytes).unwrap();
        let chunk_meta_len = chunk_meta_bytes.len() as u64;
        cur_off += chunk_meta_len;

        let dict_cap = ((inverted.len() as u64).max(16) * 2).next_power_of_two();
        let mut dict_buf = vec![0_u8; (dict_cap as usize) * 24];
        let dict_mask = (dict_cap - 1) as usize;
        for (th, plist) in inverted {
            let df = plist.len() as u32;
            let mut pblob = Vec::new();
            let mut bdata = Vec::new();
            let mut prev = 0_u32;
            for &(did, tf, _) in &plist {
                let mut d = did - prev;
                while d >= 0x80 {
                    bdata.push(((d as u8) & 0x7F) | 0x80);
                    d >>= 7;
                }
                bdata.push(d as u8);
                let mut t = u32::from(tf);
                while t >= 0x80 {
                    bdata.push(((t as u8) & 0x7F) | 0x80);
                    t >>= 7;
                }
                bdata.push(t as u8);
                prev = did;
            }
            pblob.extend_from_slice(&1_u32.to_le_bytes());
            pblob.extend_from_slice(&plist.last().unwrap().0.to_le_bytes());
            pblob.extend_from_slice(&1_u16.to_le_bytes());
            pblob.extend_from_slice(&1_u16.to_le_bytes());
            pblob.extend_from_slice(&(plist.len() as u16).to_le_bytes());
            pblob.extend_from_slice(&3_u16.to_le_bytes());
            pblob.extend_from_slice(&0_u32.to_le_bytes());
            pblob.extend_from_slice(&(bdata.len() as u32).to_le_bytes());
            pblob.extend_from_slice(&bdata);
            let p_off = cur_off;
            let p_len = pblob.len() as u32;
            out.write_all(&pblob).unwrap();
            cur_off += u64::from(p_len);
            let mut di = (th as usize) & dict_mask;
            loop {
                let o = di * 24;
                if u64::from_le_bytes(dict_buf[o..o + 8].try_into().unwrap()) == 0 {
                    dict_buf[o..o + 8].copy_from_slice(&th.to_le_bytes());
                    dict_buf[o + 8..o + 16].copy_from_slice(&p_off.to_le_bytes());
                    dict_buf[o + 16..o + 20].copy_from_slice(&p_len.to_le_bytes());
                    dict_buf[o + 20..o + 24].copy_from_slice(&df.to_le_bytes());
                    break;
                }
                di = (di + 1) & dict_mask;
            }
        }
        let dict_off = cur_off;
        out.write_all(&dict_buf).unwrap();
        cur_off += dict_buf.len() as u64;

        let mut fwd_idx = Vec::new();
        let mut fwd_data = Vec::new();
        for (slot, rec) in fwd_entries {
            let roff = fwd_data.len() as u32;
            let rlen = rec.len() as u32;
            fwd_data.extend_from_slice(&rec);
            fwd_idx.extend_from_slice(&slot.to_le_bytes());
            fwd_idx.extend_from_slice(&roff.to_le_bytes());
            fwd_idx.extend_from_slice(&rlen.to_le_bytes());
        }
        let fwd_index_off = cur_off;
        out.write_all(&fwd_idx).unwrap();
        cur_off += fwd_idx.len() as u64;
        let fwd_data_off = cur_off;
        out.write_all(&fwd_data).unwrap();
        cur_off += fwd_data.len() as u64;

        let slots_bm_off = cur_off;
        let mut bm_bytes = Vec::new();
        present_slots.serialize_into(&mut bm_bytes).unwrap();
        let slots_bm_len = bm_bytes.len() as u32;
        out.write_all(&bm_bytes).unwrap();
        out.flush().unwrap();

        let hdr = SegmentHeader {
            format_v4: false,
            seg_gen: 1,
            min_lsn: Lsn(1),
            max_lsn: Lsn(1),
            doc_count: 200,
            public_doc_count,
            total_doc_len,
            public_total_doc_len,
            dict_off,
            dict_cap,
            chunk_meta_off,
            chunk_meta_len,
            fwd_index_off,
            fwd_index_count: 200,
            fwd_data_off,
            slots_bm_off,
            slots_bm_len,
            pub_slots_bm_off: slots_bm_off + u64::from(slots_bm_len),
            pub_slots_bm_len: 0,
        };
        let encoded = hdr.encode();
        assert_eq!(&encoded[0..8], BM25_SEG_MAGIC);
        out.write_all_at(&encoded, 0).unwrap();
        drop(out);

        let eng = TieredBm25Engine::publish_streaming_segments(&tmp, Lsn(1), vec![seg_name]).unwrap();
        {
            let ss = eng.seg_set.read().unwrap();
            assert!(!ss.segments[0].header.format_v4);
            assert!(ss.segments[0].public_slots.is_none());
        }

        let mut rem_pub = RoaringBitmap::new();
        for s in 80..200_u32 {
            rem_pub.insert(s);
        }
        let mut pub_allow = RoaringBitmap::new();
        for s in 0..80_u32 {
            pub_allow.insert(s);
        }
        let snap = ConsistentSnapshot {
            checkpoint_lsn: Lsn(1),
            durable_lsn: Lsn(1),
            policy_epoch: 0,
            caller_grant_epoch: 0,
            wal_tail_mask: WalTailMask::default(),
        };
        let opts = Bm25SearchOptions {
            top_k: 10,
            public_world_idf: true,
            public_removed_override: Some(rem_pub),
            ..Default::default()
        };
        let got = eng.search("legacytoken item005", Some(&pub_allow), &snap, &opts).unwrap();
        let exp = ref_eng.search("legacytoken item005", Some(&pub_allow), &snap, &opts).unwrap();
        assert_eq!(got.hits.len(), exp.hits.len());
        for (a, b) in got.hits.iter().zip(exp.hits.iter()) {
            assert_eq!(a.chunk_id, b.chunk_id);
            assert!((a.score - b.score).abs() < 1e-11);
        }

        // Legacy GBBM2503 with current_public_pages must match public_removed_override bit-for-bit
        // and update dead_df_cache cleanly when current_public_pages narrows further.
        let opts_cur = Bm25SearchOptions {
            top_k: 10,
            public_world_idf: true,
            current_public_pages: Some(Arc::new(pub_allow.clone())),
            ..Default::default()
        };
        let got_cur = eng
            .search("legacytoken item005", Some(&pub_allow), &snap, &opts_cur)
            .unwrap();
        assert_eq!(got_cur.hits.len(), exp.hits.len());
        for (a, b) in got_cur.hits.iter().zip(exp.hits.iter()) {
            assert_eq!(a.chunk_id, b.chunk_id);
            assert!((a.score - b.score).abs() < 1e-11);
        }
        let mut narrower_pub = RoaringBitmap::new();
        for s in 0..20_u32 {
            narrower_pub.insert(s);
        }
        let opts_narrow = Bm25SearchOptions {
            top_k: 10,
            public_world_idf: true,
            current_public_pages: Some(Arc::new(narrower_pub.clone())),
            ..Default::default()
        };
        let got_narrow = eng
            .search("legacytoken item005", Some(&narrower_pub), &snap, &opts_narrow)
            .unwrap();
        let exp_narrow = ref_eng
            .search("legacytoken item005", Some(&narrower_pub), &snap, &opts_narrow)
            .unwrap();
        assert_eq!(got_narrow.hits.len(), exp_narrow.hits.len());
        for (a, b) in got_narrow.hits.iter().zip(exp_narrow.hits.iter()) {
            assert_eq!(a.chunk_id, b.chunk_id);
            assert!((a.score - b.score).abs() < 1e-11);
        }

        eng.compact_tier2_with_public(0, &HashSet::new(), Some(&pub_allow)).unwrap();
        let eng2 = TieredBm25Engine::open_or_empty(&tmp).unwrap();
        assert!(eng2.seg_set.read().unwrap().segments[0].header.format_v4);
        let got2 = eng2
            .search(
                "legacytoken item005",
                Some(&pub_allow),
                &snap,
                &Bm25SearchOptions {
                    top_k: 10,
                    public_world_idf: true,
                    current_public_pages: Some(Arc::new(pub_allow.clone())),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(got2.stats.dead_df_cache_misses, 0);
        for (a, b) in got2.hits.iter().zip(exp.hits.iter()) {
            assert_eq!(a.chunk_id, b.chunk_id);
            assert!((a.score - b.score).abs() < 1e-11);
        }

        let _ = std::fs::remove_dir_all(&tmp);
        let _ = std::fs::remove_dir_all(&tmp_ref);
    }

    #[test]
    fn public_world_idf_invariant_under_private_writes_and_compaction() {
        let tmp = std::env::temp_dir().join(format!("gbrain-bm25-pub-idf-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let mut pub_inputs = Vec::new();
        let mut pub_bm = RoaringBitmap::new();
        for slot in 0..40_u32 {
            pub_bm.insert(slot);
            let txt = if slot % 4 == 0 {
                format!("publicdoc{slot} titanium alloy ledger")
            } else {
                format!("publicdoc{slot} ordinary summary text")
            };
            pub_inputs.push(Bm25ChunkInput {
                chunk_id: u64::from(slot) + 1,
                dense_slot: slot,
                section_id: 0,
                emb_state: EMB_READY,
                is_public_at_build: true,
                text: txt,
                pre_tokens: None,
            });
        }
        let eng = TieredBm25Engine::build_initial_segment(&tmp, Lsn(1), &pub_inputs).unwrap();
        let snap0 = ConsistentSnapshot {
            checkpoint_lsn: Lsn(1),
            durable_lsn: Lsn(1),
            policy_epoch: 0,
            caller_grant_epoch: 0,
            wal_tail_mask: WalTailMask::default(),
        };
        let opts = Bm25SearchOptions {
            top_k: 10,
            public_world_idf: true,
            current_public_pages: Some(Arc::new(pub_bm.clone())),
            ..Default::default()
        };
        let baseline = eng
            .search("titanium alloy ledger", Some(&pub_bm), &snap0, &opts)
            .unwrap();
        assert!(!baseline.hits.is_empty());

        // Write 50 private pages saturating the exact same query terms, both in L0 and after Tier-2 compaction!
        for i in 0..50_u32 {
            let slot = 100 + i;
            eng.apply_put_page(
                slot,
                Lsn(2 + u64::from(i)),
                false,
                vec![(
                    10_000 + u64::from(i),
                    0,
                    EMB_READY,
                    "private note titanium titanium alloy ledger".into(),
                )],
            );
        }
        let snap_l0 = ConsistentSnapshot {
            checkpoint_lsn: Lsn(1),
            durable_lsn: Lsn(52),
            policy_epoch: 0,
            caller_grant_epoch: 0,
            wal_tail_mask: WalTailMask::default(),
        };
        let after_l0 = eng
            .search("titanium alloy ledger", Some(&pub_bm), &snap_l0, &opts)
            .unwrap();
        assert_eq!(after_l0.hits.len(), baseline.hits.len());
        for (a, b) in after_l0.hits.iter().zip(baseline.hits.iter()) {
            assert_eq!(a.chunk_id, b.chunk_id);
            assert!((a.score - b.score).abs() < 1e-12);
        }

        eng.compact_tier2_with_public(0, &HashSet::new(), Some(&pub_bm))
            .unwrap();
        let snap_cp = ConsistentSnapshot {
            checkpoint_lsn: Lsn(52),
            durable_lsn: Lsn(52),
            policy_epoch: 0,
            caller_grant_epoch: 0,
            wal_tail_mask: WalTailMask::default(),
        };
        let after_cp = eng
            .search("titanium alloy ledger", Some(&pub_bm), &snap_cp, &opts)
            .unwrap();
        assert_eq!(after_cp.hits.len(), baseline.hits.len());
        for (a, b) in after_cp.hits.iter().zip(baseline.hits.iter()) {
            assert_eq!(a.chunk_id, b.chunk_id);
            assert!((a.score - b.score).abs() < 1e-12);
        }
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn tier1_compaction_prevents_pre_base_generation_inversion() {
        let tmp = std::env::temp_dir().join(format!("gbrain-bm25-tier1-inv-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let bm_dir = tmp.join("bm25");
        std::fs::create_dir_all(&bm_dir).unwrap();

        // Segment gen=1 (small, PRE-BASE): slot 7 has obsolete token.
        let s1_name = "bm25_seg_0000000001.bin".to_string();
        Bm25Segment::build_to_path(
            &bm_dir.join(&s1_name),
            1,
            Lsn(1),
            Lsn(1),
            &[Bm25ChunkInput {
                chunk_id: 1,
                dense_slot: 7,
                section_id: 0,
                emb_state: EMB_READY,
                is_public_at_build: true,
                text: "obsolete_stale_payload".into(),
                pre_tokens: None,
            }],
        )
        .unwrap();

        // Segment gen=2 (large Tier-2 base >= TIER2_BASE_MIN_DOCS): slot 7 updated to authoritative token!
        let s2_name = "bm25_seg_0000000002.bin".to_string();
        let filler_th = crate::tokenizer::term_hash("fillerword");
        let fresh_th = crate::tokenizer::term_hash("authoritative_fresh_payload");
        let mut base_inputs = Vec::with_capacity(TIER2_BASE_MIN_DOCS as usize);
        for i in 0..TIER2_BASE_MIN_DOCS {
            let toks = if i == 7 {
                vec![(fresh_th, 1_u16)]
            } else {
                vec![(filler_th, 1_u16)]
            };
            base_inputs.push(Bm25ChunkInput {
                chunk_id: 100 + u64::from(i),
                dense_slot: i,
                section_id: 0,
                emb_state: EMB_READY,
                is_public_at_build: true,
                text: String::new(),
                pre_tokens: Some((1, toks)),
            });
        }
        Bm25Segment::build_to_path(&bm_dir.join(&s2_name), 2, Lsn(2), Lsn(2), &base_inputs).unwrap();

        // Segments gen=3 and gen=4 (small post-base deltas) so small_count == 3 (>= 3 triggers Tier-1 unless guarded).
        let s3_name = "bm25_seg_0000000003.bin".to_string();
        Bm25Segment::build_to_path(
            &bm_dir.join(&s3_name),
            3,
            Lsn(3),
            Lsn(3),
            &[Bm25ChunkInput {
                chunk_id: 900_003,
                dense_slot: 30_001,
                section_id: 0,
                emb_state: EMB_READY,
                is_public_at_build: true,
                text: "delta_three".into(),
                pre_tokens: None,
            }],
        )
        .unwrap();
        let s4_name = "bm25_seg_0000000004.bin".to_string();
        Bm25Segment::build_to_path(
            &bm_dir.join(&s4_name),
            4,
            Lsn(4),
            Lsn(4),
            &[Bm25ChunkInput {
                chunk_id: 900_004,
                dense_slot: 30_002,
                section_id: 0,
                emb_state: EMB_READY,
                is_public_at_build: true,
                text: "delta_four".into(),
                pre_tokens: None,
            }],
        )
        .unwrap();

        let eng = TieredBm25Engine::publish_streaming_segments(
            &tmp,
            Lsn(4),
            vec![s1_name, s2_name, s3_name, s4_name],
        )
        .unwrap();

        // Trigger non-full flush_and_compact(false): must promote to Tier-2 full merge to prevent
        // gen=1 merging into gen=5 > gen=2 and resurrecting obsolete_stale_payload on slot 7!
        eng.flush_and_compact(false, &HashSet::new()).unwrap();

        let snap = ConsistentSnapshot {
            checkpoint_lsn: Lsn(4),
            durable_lsn: Lsn(4),
            policy_epoch: 0,
            caller_grant_epoch: 0,
            wal_tail_mask: WalTailMask::default(),
        };
        let stale = eng
            .search("obsolete_stale_payload", None, &snap, &Bm25SearchOptions::default())
            .unwrap();
        assert!(
            stale.hits.is_empty(),
            "stale pre-base slot 7 must NEVER resurrect after Tier-1 compaction"
        );
        let fresh = eng
            .search("authoritative_fresh_payload", None, &snap, &Bm25SearchOptions::default())
            .unwrap();
        assert_eq!(fresh.hits.len(), 1);
        assert_eq!(fresh.hits[0].dense_slot, 7);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn segment_rejects_u16_overflow_unique_terms() {
        let tmp = std::env::temp_dir().join(format!("gbrain-bm25-u16-cap-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();

        let overflow_terms: Vec<(u64, u16)> = (1_u64..=(u64::from(u16::MAX) + 1))
            .map(|h| (h, 1_u16))
            .collect();
        let bad_input = [Bm25ChunkInput {
            chunk_id: 1,
            dense_slot: 0,
            section_id: 0,
            emb_state: EMB_READY,
            is_public_at_build: true,
            text: String::new(),
            pre_tokens: Some((overflow_terms.len() as u32, overflow_terms)),
        }];

        // 1. Direct segment build fails with InvalidInput instead of truncating u16.
        let p1 = tmp.join("seg_build.bin");
        let err1 = Bm25Segment::build_to_path(&p1, 1, Lsn(1), Lsn(1), &bad_input)
            .expect_err("build_to_path must reject > u16::MAX unique terms");
        assert_eq!(err1.kind(), io::ErrorKind::InvalidInput);

        // 2. Streaming merge with L0 overflow fails with InvalidInput instead of truncating u16.
        let p2 = tmp.join("seg_merge.bin");
        let cancel = AtomicBool::new(false);
        let err2 = Bm25Segment::merge_streaming_to_path(
            &p2,
            2,
            Lsn(1),
            Lsn(1),
            &[],
            &bad_input,
            &RoaringBitmap::new(),
            &cancel,
            0,
        )
        .expect_err("merge_streaming_to_path must reject > u16::MAX unique terms");
        assert_eq!(err2.kind(), io::ErrorKind::InvalidInput);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn concurrent_snapshots_keep_exact_df_scores_without_cross_talk() {
        let tmp = std::env::temp_dir().join(format!("gbrain-bm25-conc-acc-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);

        let mut inputs = Vec::new();
        let mut pub_all = RoaringBitmap::new();
        for slot in 0..120_u32 {
            pub_all.insert(slot);
            let txt = if slot < 40 {
                format!("item{slot} cobalt nexus common")
            } else if slot < 80 {
                format!("item{slot} cobalt common")
            } else {
                format!("item{slot} nexus common")
            };
            inputs.push(Bm25ChunkInput {
                chunk_id: u64::from(slot) + 1,
                dense_slot: slot,
                section_id: 0,
                emb_state: EMB_READY,
                is_public_at_build: true,
                text: txt,
                pre_tokens: None,
            });
        }
        let eng = TieredBm25Engine::build_initial_segment(&tmp, Lsn(1), &inputs).unwrap();

        // Snapshot A deletes slots 0..30 (heavy drop in cobalt & nexus); Snapshot B deletes slots 90..115.
        let mut snap_a = ConsistentSnapshot {
            checkpoint_lsn: Lsn(1),
            durable_lsn: Lsn(2),
            policy_epoch: 0,
            caller_grant_epoch: 0,
            wal_tail_mask: WalTailMask::default(),
        };
        for s in 0..30_u32 {
            snap_a.wal_tail_mask.deleted_or_purged_slots.insert(s);
        }
        let mut snap_b = ConsistentSnapshot {
            checkpoint_lsn: Lsn(1),
            durable_lsn: Lsn(3),
            policy_epoch: 0,
            caller_grant_epoch: 0,
            wal_tail_mask: WalTailMask::default(),
        };
        for s in 90..115_u32 {
            snap_b.wal_tail_mask.deleted_or_purged_slots.insert(s);
        }

        // Capture sequential exact baselines for both !public_world_idf and public_world_idf.
        let opts_all = Bm25SearchOptions {
            top_k: 10,
            public_world_idf: false,
            ..Default::default()
        };
        let opts_pub = Bm25SearchOptions {
            top_k: 10,
            public_world_idf: true,
            current_public_pages: Some(Arc::new(pub_all.clone())),
            ..Default::default()
        };
        let exp_a_all = eng.search("cobalt nexus", None, &snap_a, &opts_all).unwrap().hits;
        let exp_b_all = eng.search("cobalt nexus", None, &snap_b, &opts_all).unwrap().hits;
        let exp_a_pub = eng.search("cobalt nexus", Some(&pub_all), &snap_a, &opts_pub).unwrap().hits;
        let exp_b_pub = eng.search("cobalt nexus", Some(&pub_all), &snap_b, &opts_pub).unwrap().hits;
        assert!((exp_a_all[0].score - exp_b_all[0].score).abs() > 1e-4);
        assert!((exp_a_pub[0].score - exp_b_pub[0].score).abs() > 1e-4);

        let barrier = Arc::new(std::sync::Barrier::new(4));
        let mut handles = Vec::new();
        for tid in 0..4_usize {
            let e = Arc::clone(&eng);
            let b = Arc::clone(&barrier);
            let snap = if tid % 2 == 0 { snap_a.clone() } else { snap_b.clone() };
            let use_pub = tid >= 2;
            let pub_bm = pub_all.clone();
            let expected = match (tid % 2 == 0, use_pub) {
                (true, false) => exp_a_all.clone(),
                (false, false) => exp_b_all.clone(),
                (true, true) => exp_a_pub.clone(),
                (false, true) => exp_b_pub.clone(),
            };
            handles.push(std::thread::spawn(move || {
                let opts = if use_pub {
                    Bm25SearchOptions {
                        top_k: 10,
                        public_world_idf: true,
                        current_public_pages: Some(Arc::new(pub_bm.clone())),
                        ..Default::default()
                    }
                } else {
                    Bm25SearchOptions {
                        top_k: 10,
                        public_world_idf: false,
                        ..Default::default()
                    }
                };
                let filt = use_pub.then_some(&pub_bm);
                b.wait();
                for _ in 0..100 {
                    let got = e.search("cobalt nexus", filt, &snap, &opts).unwrap().hits;
                    assert_eq!(got.len(), expected.len());
                    for (g, ex) in got.iter().zip(expected.iter()) {
                        assert_eq!(g.chunk_id, ex.chunk_id);
                        assert!(
                            (g.score - ex.score).abs() < 1e-11,
                            "concurrent snapshot score mismatch: {} vs {}",
                            g.score,
                            ex.score
                        );
                    }
                }
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn concurrent_search_during_flush_never_drops_or_doubles_l0_chunks() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let tmp = std::env::temp_dir().join(format!(
            "gbrain_bm25_atomic_swap_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();

        let eng = TieredBm25Engine::open_or_empty(&tmp).unwrap();
        let snap = ConsistentSnapshot {
            checkpoint_lsn: Lsn::ZERO,
            durable_lsn: Lsn(10_000),
            policy_epoch: 0,
            caller_grant_epoch: 0,
            wal_tail_mask: WalTailMask::default(),
        };
        let opts = Bm25SearchOptions {
            top_k: 10,
            ..Default::default()
        };

        // Seed a baseline chunk in L0 that will be flushed into segment 1 on the first flush.
        eng.apply_put_page(
            1,
            Lsn(1),
            true,
            vec![(1001, 0, EMB_READY, "anchorunique alpha".into())],
        );

        let done = Arc::new(AtomicBool::new(false));
        let mut readers = Vec::new();
        for _ in 0..4 {
            let e = Arc::clone(&eng);
            let d = Arc::clone(&done);
            let s = snap.clone();
            let o = opts.clone();
            readers.push(std::thread::spawn(move || {
                while !d.load(Ordering::Acquire) {
                    let res = e.search("anchorunique", None, &s, &o).unwrap();
                    assert_eq!(
                        res.hits.len(),
                        1,
                        "concurrent search observed dropped or duplicated chunk during flush: {:?}",
                        res.hits
                    );
                    assert_eq!(res.hits[0].chunk_id, 1001);
                }
            }));
        }

        for round in 0..12_u32 {
            let slot = 10 + round;
            let lsn = Lsn(u64::from(round) + 2);
            eng.apply_put_page(
                slot,
                lsn,
                true,
                vec![(2000 + u64::from(round), 0, EMB_READY, format!("batchtoken{round} alpha"))],
            );
            eng.flush_and_compact_uncancellable(false, &HashSet::new())
                .unwrap();
        }
        done.store(true, Ordering::Release);
        for h in readers {
            h.join().unwrap();
        }
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn l0_snapshot_isolation_purged_eviction_gbbm2503_public_idf_and_null_lane() {
        let tmp = std::env::temp_dir().join(format!(
            "gbrain_bm25_iso_purge_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();

        let eng = TieredBm25Engine::open_or_empty(&tmp).unwrap();
        // Flush slot 1 (public) at LSN 5 to disk.
        eng.apply_put_page(
            1,
            Lsn(5),
            true,
            vec![(101, 0, EMB_READY, "publicanchor sharedterm".into())],
        );
        eng.flush_and_compact_uncancellable(false, &HashSet::new())
            .unwrap();

        // Future private overwrite at LSN 6 lands in L0.
        eng.apply_put_page(
            1,
            Lsn(6),
            false,
            vec![(102, 0, EMB_READY, "secretfuture sharedterm".into())],
        );

        let snap_lsn5 = ConsistentSnapshot {
            checkpoint_lsn: Lsn(5),
            durable_lsn: Lsn(5),
            policy_epoch: 0,
            caller_grant_epoch: 0,
            wal_tail_mask: WalTailMask::default(),
        };
        let opts = Bm25SearchOptions {
            top_k: 10,
            public_world_idf: true,
            ..Default::default()
        };
        let mut allow1 = RoaringBitmap::new();
        allow1.insert(1);

        // Both rare-pushdown and general WAND at LSN 5 must NOT see LSN 6 L0 chunks and MUST still see LSN 5 disk chunk.
        let r_rare_secret = eng
            .search("secretfuture", Some(&allow1), &snap_lsn5, &opts)
            .unwrap();
        assert!(r_rare_secret.hits.is_empty());
        let r_wand_secret = eng.search("secretfuture", None, &snap_lsn5, &opts).unwrap();
        assert!(r_wand_secret.hits.is_empty());
        let r_rare_old = eng
            .search("publicanchor", Some(&allow1), &snap_lsn5, &opts)
            .unwrap();
        assert_eq!(r_rare_old.hits.len(), 1);
        assert_eq!(r_rare_old.hits[0].chunk_id, 101);
        let r_wand_old = eng.search("publicanchor", None, &snap_lsn5, &opts).unwrap();
        assert_eq!(r_wand_old.hits.len(), 1);
        assert_eq!(r_wand_old.hits[0].chunk_id, 101);

        // Shadowed L0 entry (sh_lsn > op_lsn) must be suppressed on lagging readers.
        let mut snap_shadow = ConsistentSnapshot {
            checkpoint_lsn: Lsn(5),
            durable_lsn: Lsn(7),
            policy_epoch: 0,
            caller_grant_epoch: 0,
            wal_tail_mask: WalTailMask::default(),
        };
        snap_shadow.wal_tail_mask.shadowed_slots.insert(1, Lsn(7));
        assert!(
            eng.search("secretfuture", None, &snap_shadow, &opts)
                .unwrap()
                .hits
                .is_empty()
        );
        assert!(
            eng.search("secretfuture", Some(&allow1), &snap_shadow, &opts)
                .unwrap()
                .hits
                .is_empty()
        );

        // Purging slot 1 while it sits in L0 must evict it from L0 so a later compaction never resurrects it.
        let mut purged = HashSet::new();
        purged.insert(1_u32);
        eng.flush_and_compact_uncancellable(true, &purged).unwrap();
        let snap_lsn10 = ConsistentSnapshot {
            checkpoint_lsn: Lsn(6),
            durable_lsn: Lsn(10),
            policy_epoch: 0,
            caller_grant_epoch: 0,
            wal_tail_mask: WalTailMask::default(),
        };
        assert!(
            eng.search("secretfuture", None, &snap_lsn10, &opts)
                .unwrap()
                .hits
                .is_empty()
        );
        // Second compaction with empty purged set must NOT resurrect slot 1.
        eng.apply_put_page(
            2,
            Lsn(8),
            true,
            vec![(201, 0, EMB_READY, "survivor alpha".into())],
        );
        eng.flush_and_compact_uncancellable(true, &HashSet::new())
            .unwrap();
        assert!(
            eng.search("secretfuture", None, &snap_lsn10, &opts)
                .unwrap()
                .hits
                .is_empty()
        );

        // WAND null-vector lane must not prune lower-scoring NULL-vector chunks when top_heap fills.
        for s in 10..40_u32 {
            eng.apply_put_page(
                s,
                Lsn(10 + u64::from(s)),
                true,
                vec![(
                    1000 + u64::from(s),
                    0,
                    EMB_READY,
                    "lantern lantern lantern lantern".into(),
                )],
            );
        }
        // One longer chunk with EMB_NULL (lower BM25 score than the short repeated ready chunks).
        eng.apply_put_page(
            50,
            Lsn(100),
            true,
            vec![(
                5000,
                0,
                EMB_NULL,
                "lantern filler word one two three four five six seven eight nine ten eleven twelve"
                    .into(),
            )],
        );
        eng.flush_and_compact_uncancellable(true, &HashSet::new())
            .unwrap();
        let snap_hi = ConsistentSnapshot {
            checkpoint_lsn: Lsn(100),
            durable_lsn: Lsn(200),
            policy_epoch: 0,
            caller_grant_epoch: 0,
            wal_tail_mask: WalTailMask::default(),
        };
        let null_opts = Bm25SearchOptions {
            top_k: 5,
            include_null_vector_lane: true,
            ..Default::default()
        };
        let res_null = eng.search("lantern", None, &snap_hi, &null_opts).unwrap();
        assert!(
            res_null.null_vector_hits.iter().any(|h| h.chunk_id == 5000),
            "WAND must retain lower-scoring EMB_NULL chunk in null_vector_hits"
        );
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn reload_readonly_evicts_superseded_l0_and_rejects_symlink_current() {
        let tmp = std::env::temp_dir().join(format!(
            "gbrain-bm25-reload-l0-evict-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        let writer = TieredBm25Engine::open_or_empty(&tmp).unwrap();
        writer.apply_put_page(
            1,
            Lsn(10),
            true,
            vec![(101, 0, EMB_READY, "ephemeral secretphrase alpha".into())],
        );
        writer.apply_put_page(
            2,
            Lsn(11),
            true,
            vec![(201, 0, EMB_READY, "survivor document beta".into())],
        );
        writer.flush_and_compact_uncancellable(false, &HashSet::new()).unwrap();

        let reader = TieredBm25Engine::open_or_empty(&tmp).unwrap();
        // Simulate reader holding a stale L0 entry at LSN 15 before writer purges & compacts at LSN 20.
        reader.apply_put_page(
            1,
            Lsn(15),
            true,
            vec![(102, 0, EMB_READY, "ephemeral secretphrase updated".into())],
        );

        let mut purged = HashSet::new();
        purged.insert(1);
        writer.apply_delete_or_purge_page(1, Lsn(20));
        writer.flush_and_compact_uncancellable(true, &purged).unwrap();

        reader.reload_readonly().unwrap();
        let snap = ConsistentSnapshot {
            checkpoint_lsn: Lsn(20),
            durable_lsn: Lsn(20),
            policy_epoch: 0,
            caller_grant_epoch: 0,
            wal_tail_mask: WalTailMask::default(),
        };
        let res = reader
            .search("secretphrase", None, &snap, &Bm25SearchOptions::default())
            .unwrap();
        assert!(
            res.hits.is_empty(),
            "reload_readonly must evict superseded L0 entries so purged terms cannot resurrect"
        );
        let res2 = reader
            .search("survivor", None, &snap, &Bm25SearchOptions::default())
            .unwrap();
        assert_eq!(res2.hits.len(), 1);

        // Symlinked CURRENT must fail closed with PermissionDenied.
        #[cfg(unix)]
        {
            let cur_path = tmp.join("bm25").join("CURRENT");
            let real_copy = tmp.join("bm25").join("CURRENT.real");
            std::fs::rename(&cur_path, &real_copy).unwrap();
            std::os::unix::fs::symlink(&real_copy, &cur_path).unwrap();
            let err = reader.reload_readonly().expect_err("refuse symlink CURRENT");
            assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);
        }
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
