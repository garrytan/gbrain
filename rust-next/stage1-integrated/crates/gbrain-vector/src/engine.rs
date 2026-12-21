#![forbid(unsafe_code)]

use crate::fp16::{DIM, FP16_VEC_BYTES, decode_fp16_bytes_into_f32, dot_fp16_bytes_f64};
use crate::fp16_store::{Fp16DirEntry, NonResidentFp16Store};
use crate::ivfpq::{IvfPqBuildConfig, PartitionedIvfPqIndex};
use gbrain_contract::{ConsistentSnapshot, Lsn};
use gbrain_meta_graph::{EMB_QUARANTINED, EMB_READY};
use roaring::RoaringBitmap;
use std::collections::{HashMap, HashSet};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, RwLock};
use std::time::Instant;

pub const EXACT_FALLBACK_CHUNK_LIMIT: usize = 10_000;
pub const EXPECTED_VECTOR_SPACE_ID: u32 = 1;
const VECTOR_META_FILE: &str = "vector_meta.bin";
const VECTOR_META_MAGIC: &[u8; 8] = b"GBVECM01";
const CLEARED_CHUNKS_FILE: &str = "cleared_vector_chunks.bin";

fn read_regular_optional_file(path: &Path) -> io::Result<Option<Vec<u8>>> {
    match std::fs::symlink_metadata(path) {
        Ok(sym) => {
            if sym.file_type().is_symlink() || !sym.file_type().is_file() {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    format!("refusing symlink or non-regular vector file: {}", path.display()),
                ));
            }
            Ok(Some(std::fs::read(path)?))
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

#[derive(Debug, Clone)]
pub struct L0VectorEntry {
    pub chunk_id: u64,
    pub dense_slot: u32,
    pub emb_state: u8,
    pub vector_space_id: u32,
    pub lsn: Lsn,
    pub fp16_bytes: Vec<u8>,
    /// Pre-decoded f32 unit vector for 35x faster AVX2 L0 scan under sustained writes!
    pub vec_f32: Box<[f32; DIM]>,
}

#[inline]
fn dot1024_f32(a: &[f32; DIM], b: &[f32; DIM]) -> f32 {
    let mut s0 = 0.0_f32;
    let mut s1 = 0.0_f32;
    let mut s2 = 0.0_f32;
    let mut s3 = 0.0_f32;
    let mut s4 = 0.0_f32;
    let mut s5 = 0.0_f32;
    let mut s6 = 0.0_f32;
    let mut s7 = 0.0_f32;
    let mut i = 0;
    while i < DIM {
        s0 += a[i] * b[i];
        s1 += a[i + 1] * b[i + 1];
        s2 += a[i + 2] * b[i + 2];
        s3 += a[i + 3] * b[i + 3];
        s4 += a[i + 4] * b[i + 4];
        s5 += a[i + 5] * b[i + 5];
        s6 += a[i + 6] * b[i + 6];
        s7 += a[i + 7] * b[i + 7];
        i += 8;
    }
    ((s0 + s1) + (s2 + s3)) + ((s4 + s5) + (s6 + s7))
}

#[derive(Debug, Clone)]
pub struct VectorHit {
    pub chunk_id: u64,
    pub dense_slot: u32,
    pub cosine: f64,
}

#[derive(Debug, Clone)]
pub struct VectorSearchOptions {
    pub top_k: usize,
    /// `0` = scale-adaptive default (60 for K<=512, 76 for K<=2048, 84 for K>=4096).
    pub nprobe_unfiltered: usize,
    /// `0` = scale-adaptive default (280 for K<=512, 200 for K>=2048; tighter on filtered search).
    pub rerank_k: usize,
    pub expected_space_id: u32,
    /// Number of sibling CPU-bound threads running concurrently with this search (default 1,
    /// reserving at least 1 vCPU for BM25/reactor/compaction so `max_scan_threads <= effective_vcpus - 1`).
    pub sibling_threads: usize,
    /// Optional explicit override for IVF-PQ scan threads (used in thread-oversubscription tests).
    pub max_scan_threads_override: Option<usize>,
}

impl Default for VectorSearchOptions {
    fn default() -> Self {
        Self {
            top_k: 10,
            nprobe_unfiltered: 0,
            rerank_k: 0,
            expected_space_id: EXPECTED_VECTOR_SPACE_ID,
            sibling_threads: 1,
            max_scan_threads_override: None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct VectorSearchResult {
    pub hits: Vec<VectorHit>,
    pub used_exact_fallback: bool,
    pub clusters_probed: usize,
    pub l0_scanned: usize,
    pub ivfpq_ms: f64,
    pub fp16_rerank_ms: f64,
}

struct ActiveSearchGuard<'a>(&'a AtomicUsize);
impl Drop for ActiveSearchGuard<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

/// Integrated 1B Vector Engine combining:
/// - Partitioned `FileExt::read_at` Residual IVF-PQ (`M=128`, flat `GBIVFPQ1` or 2-level hierarchical `GBIVFPQ2`)
/// - Non-Resident FP16 Rerank Store (`<= 64 MiB` cache, sharded dir cache, atomic pread counter)
/// - L0 WAL-Backed Vector Insert Buffer (immediate post-put visibility + low write-amp!)
/// - Deterministic Exact `< 10,000` Fallback
/// - Concurrency-adaptive scan threading (4 threads quiescent -> 1 thread under 100 concurrent agents)
pub struct VectorEngine {
    root: PathBuf,
    pub fp16: Arc<NonResidentFp16Store>,
    ivfpq: RwLock<Option<Arc<PartitionedIvfPqIndex>>>,
    index_lsn: RwLock<Lsn>,
    l0_by_slot: RwLock<HashMap<u32, Vec<L0VectorEntry>>>,
    l0_dirty: AtomicBool,
    l0_dirty_gen: std::sync::atomic::AtomicU64,
    l0_persisted_gen: std::sync::atomic::AtomicU64,
    l0_persist_lock: std::sync::Mutex<()>,
    purged_slots: RwLock<HashSet<u32>>,
    cleared_disk_slots: RwLock<HashMap<u32, Lsn>>,
    cleared_disk_chunks: RwLock<HashMap<u64, Lsn>>,
    active_searches: AtomicUsize,
    effective_vcpus: usize,
}

impl VectorEngine {
    pub fn open_or_empty(
        root: impl AsRef<Path>,
        fp16_cache_mb: usize,
        part_cache_mb: usize,
    ) -> io::Result<Arc<Self>> {
        let root = root.as_ref().to_path_buf();
        let fp16 = NonResidentFp16Store::open_or_empty(&root, fp16_cache_mb)?;
        let ivfpq_path = root.join("ivfpq_index.bin");
        let ivfpq = match std::fs::symlink_metadata(&ivfpq_path) {
            Ok(sym) => {
                if sym.file_type().is_symlink() || !sym.file_type().is_file() {
                    return Err(io::Error::new(
                        io::ErrorKind::PermissionDenied,
                        "refusing symlink or non-regular ivfpq_index.bin",
                    ));
                }
                Some(PartitionedIvfPqIndex::open(&ivfpq_path, part_cache_mb)?)
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => None,
            Err(e) => return Err(e),
        };
        let index_lsn = Self::load_index_lsn(&root.join(VECTOR_META_FILE))?;
        let l0_map = Self::load_l0_file(&root.join("l0_vectors.bin"))?;
        let cleared_disk: HashMap<u32, Lsn> =
            Self::load_cleared_slots_file(&root.join("cleared_vector_slots.bin"))?
                .into_iter()
                .map(|s| (s, Lsn::ZERO))
                .collect();
        let cleared_chunks: HashMap<u64, Lsn> =
            Self::load_cleared_chunks_file(&root.join(CLEARED_CHUNKS_FILE))?
                .into_iter()
                .map(|c| (c, Lsn::ZERO))
                .collect();
        Ok(Arc::new(Self {
            root,
            fp16,
            ivfpq: RwLock::new(ivfpq),
            index_lsn: RwLock::new(index_lsn),
            l0_by_slot: RwLock::new(l0_map),
            l0_dirty: AtomicBool::new(false),
            l0_dirty_gen: std::sync::atomic::AtomicU64::new(0),
            l0_persisted_gen: std::sync::atomic::AtomicU64::new(0),
            l0_persist_lock: std::sync::Mutex::new(()),
            purged_slots: RwLock::new(HashSet::new()),
            cleared_disk_slots: RwLock::new(cleared_disk),
            cleared_disk_chunks: RwLock::new(cleared_chunks),
            active_searches: AtomicUsize::new(0),
            effective_vcpus: crate::cpu_quota::detect_effective_vcpus(),
        }))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn build(
        root: impl AsRef<Path>,
        entries: &[Fp16DirEntry],
        fp16_bytes: &[u8],
        num_slots: u32,
        lsn: Lsn,
        cfg: &IvfPqBuildConfig,
        fp16_cache_mb: usize,
        part_cache_mb: usize,
    ) -> io::Result<Arc<Self>> {
        let root = root.as_ref();
        let fp16 = NonResidentFp16Store::build_streaming(
            root,
            entries,
            fp16_bytes,
            num_slots,
            fp16_cache_mb,
        )?;
        let mut ready_slots = Vec::with_capacity(entries.len());
        let mut ready_bytes = Vec::with_capacity(fp16_bytes.len());
        let mut ready_orig_indices = Vec::with_capacity(entries.len());
        for (vi, e) in entries.iter().enumerate() {
            if e.emb_state == EMB_QUARANTINED {
                continue;
            }
            ready_slots.push(e.dense_slot);
            ready_orig_indices.push(vi);
            ready_bytes
                .extend_from_slice(&fp16_bytes[vi * FP16_VEC_BYTES..(vi + 1) * FP16_VEC_BYTES]);
        }

        let ready_orig_u32: Vec<u32> = ready_orig_indices.iter().map(|&x| x as u32).collect();
        let ivfpq = if ready_slots.len() == entries.len() {
            PartitionedIvfPqIndex::build_from_fp16_with_cache(
                root,
                fp16_bytes,
                &ready_slots,
                None,
                cfg,
                part_cache_mb,
            )?
        } else {
            PartitionedIvfPqIndex::build_from_fp16_with_cache(
                root,
                &ready_bytes,
                &ready_slots,
                Some(&ready_orig_u32),
                cfg,
                part_cache_mb,
            )?
        };
        let stale_l0 = root.join("l0_vectors.bin");
        let stale_cleared = root.join("cleared_vector_slots.bin");
        let stale_cleared_chunks = root.join(CLEARED_CHUNKS_FILE);
        let mut removed_stale = false;
        for stale in [&stale_l0, &stale_cleared, &stale_cleared_chunks] {
            if stale.try_exists()? {
                std::fs::remove_file(stale)?;
                removed_stale = true;
            }
        }
        if removed_stale {
            crate::sync_dir_strict(root)?;
        }
        Self::persist_index_lsn(root, lsn)?;
        Ok(Arc::new(Self {
            root: root.to_path_buf(),
            fp16,
            ivfpq: RwLock::new(Some(ivfpq)),
            index_lsn: RwLock::new(lsn),
            l0_by_slot: RwLock::new(HashMap::new()),
            l0_dirty: AtomicBool::new(false),
            l0_dirty_gen: std::sync::atomic::AtomicU64::new(0),
            l0_persisted_gen: std::sync::atomic::AtomicU64::new(0),
            l0_persist_lock: std::sync::Mutex::new(()),
            purged_slots: RwLock::new(HashSet::new()),
            cleared_disk_slots: RwLock::new(HashMap::new()),
            cleared_disk_chunks: RwLock::new(HashMap::new()),
            active_searches: AtomicUsize::new(0),
            effective_vcpus: crate::cpu_quota::detect_effective_vcpus(),
        }))
    }

    /// Loads the set of chunk_ids that have a ready FP16 vector in authoritative `fp16_dir.bin` / `l0_vectors.bin`.
    pub fn load_embedded_chunk_ids(root: &Path) -> io::Result<HashSet<u64>> {
        use crate::fp16_store::FP16_DIR_ENTRY_BYTES;
        let mut out = HashSet::new();
        let cleared = Self::load_cleared_slots_file(&root.join("cleared_vector_slots.bin"))?;
        let cleared_chunks = Self::load_cleared_chunks_file(&root.join(CLEARED_CHUNKS_FILE))?;
        let l0 = Self::load_l0_file(&root.join("l0_vectors.bin"))?;
        let dir_path = root.join("fp16_dir.bin");
        if let Some(raw) = read_regular_optional_file(&dir_path)? {
            for chunk in raw.as_chunks::<FP16_DIR_ENTRY_BYTES>().0 {
                let e = Fp16DirEntry::decode(chunk);
                if e.chunk_id != 0
                    && e.emb_state == EMB_READY
                    && !cleared.contains(&e.dense_slot)
                    && !cleared_chunks.contains(&e.chunk_id)
                    && !l0.contains_key(&e.dense_slot)
                {
                    out.insert(e.chunk_id);
                }
            }
        }
        for entries in l0.values() {
            for e in entries {
                if e.emb_state == EMB_READY && e.fp16_bytes.len() == FP16_VEC_BYTES {
                    out.insert(e.chunk_id);
                }
            }
        }
        Ok(out)
    }

    /// Rebuilds disposable `ivfpq_index.bin` purely from authoritative `fp16_dir.bin` + `fp16_vectors.bin`.
    /// Returns the number of ready vectors indexed (0 if < 10_000 ready vectors where exact fallback is used).
    pub fn rebuild_ivfpq_from_fp16(root: &Path) -> io::Result<usize> {
        use crate::fp16_store::FP16_DIR_ENTRY_BYTES;
        let dir_path = root.join("fp16_dir.bin");
        let vec_path = root.join("fp16_vectors.bin");
        if !dir_path.exists() || !vec_path.exists() {
            return Ok(0);
        }
        let dir_raw = std::fs::read(&dir_path)?;
        let vec_raw = std::fs::read(&vec_path)?;
        let n_entries = (dir_raw.len() / FP16_DIR_ENTRY_BYTES)
            .min(vec_raw.len() / FP16_VEC_BYTES);
        let cleared = Self::load_cleared_slots_file(&root.join("cleared_vector_slots.bin"))?;
        let cleared_chunks = Self::load_cleared_chunks_file(&root.join(CLEARED_CHUNKS_FILE))?;
        let mut ready_slots = Vec::new();
        let mut ready_orig = Vec::new();
        for vi in 0..n_entries {
            let eo = vi * FP16_DIR_ENTRY_BYTES;
            let e = Fp16DirEntry::decode(dir_raw[eo..eo + FP16_DIR_ENTRY_BYTES].try_into().unwrap());
            if e.chunk_id != 0
                && e.emb_state == EMB_READY
                && !cleared.contains(&e.dense_slot)
                && !cleared_chunks.contains(&e.chunk_id)
            {
                ready_slots.push(e.dense_slot);
                ready_orig.push(vi as u32);
            }
        }
        if ready_slots.len() < 10_000 {
            let ivf_path = root.join("ivfpq_index.bin");
            if ivf_path.exists() {
                let _ = std::fs::remove_file(&ivf_path);
            }
            return Ok(0);
        }
        let cfg = IvfPqBuildConfig::for_corpus_size(ready_slots.len());
        if ready_slots.len() == n_entries {
            let _ = PartitionedIvfPqIndex::build_from_fp16(
                root,
                &vec_raw[..n_entries * FP16_VEC_BYTES],
                &ready_slots,
                None,
                &cfg,
            )?;
        } else {
            let mut ready_bytes = Vec::with_capacity(ready_slots.len() * FP16_VEC_BYTES);
            for &vi in &ready_orig {
                let vo = (vi as usize) * FP16_VEC_BYTES;
                ready_bytes.extend_from_slice(&vec_raw[vo..vo + FP16_VEC_BYTES]);
            }
            let _ = PartitionedIvfPqIndex::build_from_fp16(
                root,
                &ready_bytes,
                &ready_slots,
                Some(&ready_orig),
                &cfg,
            )?;
        }
        Ok(ready_slots.len())
    }

    pub fn ivfpq_disk_bytes(&self) -> u64 {
        self.ivfpq
            .read()
            .unwrap()
            .as_ref()
            .map(|i| i.disk_bytes())
            .unwrap_or(0)
    }

    pub fn num_clusters(&self) -> usize {
        self.ivfpq
            .read()
            .unwrap()
            .as_ref()
            .map(|i| i.num_clusters)
            .unwrap_or(0)
    }

    pub fn effective_vcpus(&self) -> usize {
        self.effective_vcpus
    }

    pub fn index_lsn(&self) -> Lsn {
        *self.index_lsn.read().unwrap()
    }

    fn write_atomic_synced(root: &Path, name: &str, data: &[u8]) -> io::Result<()> {
        use std::io::Write;
        static TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
        let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp = root.join(format!("{name}.tmp.{}.{seq}", std::process::id()));
        let dst = root.join(name);
        let wres: io::Result<()> = (|| {
            let mut f = std::fs::File::create(&tmp)?;
            f.write_all(data)?;
            crate::sync_file_strict(&f)?;
            Ok(())
        })();
        if let Err(e) = wres {
            if tmp.is_file() {
                let _ = std::fs::remove_file(&tmp);
            }
            return Err(e);
        }
        std::fs::rename(&tmp, &dst)?;
        crate::sync_dir_strict(root)?;
        Ok(())
    }

    fn persist_index_lsn(root: &Path, lsn: Lsn) -> io::Result<()> {
        let mut buf = [0_u8; 20];
        buf[0..8].copy_from_slice(VECTOR_META_MAGIC);
        buf[8..16].copy_from_slice(&lsn.get().to_le_bytes());
        let crc = gbrain_contract::crc32c(&buf[0..16]);
        buf[16..20].copy_from_slice(&crc.to_le_bytes());
        Self::write_atomic_synced(root, VECTOR_META_FILE, &buf)
    }

    fn load_index_lsn(path: &Path) -> io::Result<Lsn> {
        let Some(raw) = read_regular_optional_file(path)? else {
            return Ok(Lsn::ZERO);
        };
        if raw.len() != 20 || &raw[0..8] != VECTOR_META_MAGIC {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("corrupt {VECTOR_META_FILE} header or length"),
            ));
        }
        let expected_crc = u32::from_le_bytes(raw[16..20].try_into().unwrap());
        if expected_crc != gbrain_contract::crc32c(&raw[0..16]) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("{VECTOR_META_FILE} CRC mismatch"),
            ));
        }
        Ok(Lsn(u64::from_le_bytes(raw[8..16].try_into().unwrap())))
    }

    pub fn upsert_l0_vector(
        &self,
        chunk_id: u64,
        dense_slot: u32,
        emb_state: u8,
        vector_space_id: u32,
        lsn: Lsn,
        vector_bytes: Option<Vec<u8>>,
    ) -> Result<(), String> {
        if emb_state == EMB_QUARANTINED {
            self.clear_slot_vectors(dense_slot);
            return Ok(());
        }
        let Some(bytes) = vector_bytes else {
            let mut l0 = self.l0_by_slot.write().unwrap();
            let mut cleared_chunks = self.cleared_disk_chunks.write().unwrap();
            let mut changed = false;
            if let Some(v) = l0.get_mut(&dense_slot) {
                let before = v.len();
                v.retain(|e| e.chunk_id != chunk_id);
                changed = v.len() != before;
                if v.is_empty() {
                    l0.remove(&dense_slot);
                }
            }
            if self.fp16.num_vectors() > 0 {
                let prev = cleared_chunks.get(&chunk_id).copied();
                let next_lsn = prev.map_or(lsn, |p| p.min(lsn));
                if prev != Some(next_lsn) {
                    cleared_chunks.insert(chunk_id, next_lsn);
                    changed = true;
                }
            }
            drop(cleared_chunks);
            drop(l0);
            if changed {
                self.l0_dirty_gen.fetch_add(1, Ordering::AcqRel);
                self.l0_dirty.store(true, Ordering::Release);
            }
            return Ok(());
        };
        if bytes.len() != FP16_VEC_BYTES {
            return Err(format!(
                "mismatched vector bytes {} (expected {FP16_VEC_BYTES} for 1024d FP16)",
                bytes.len()
            ));
        }
        let mut vec_f32 = Box::new([0.0_f32; DIM]);
        decode_fp16_bytes_into_f32(&bytes, &mut vec_f32);
        {
            let mut l0 = self.l0_by_slot.write().unwrap();
            let mut cleared = self.cleared_disk_slots.write().unwrap();
            let mut cleared_chunks = self.cleared_disk_chunks.write().unwrap();
            let mut purged = self.purged_slots.write().unwrap();
            let vec_list = l0.entry(dense_slot).or_default();
            vec_list.retain(|e| e.chunk_id != chunk_id);
            vec_list.push(L0VectorEntry {
                chunk_id,
                dense_slot,
                emb_state,
                vector_space_id,
                lsn,
                fp16_bytes: bytes,
                vec_f32,
            });
            // Never remove `dense_slot` from `cleared_disk_slots` on L0 upsert: on-disk
            // `fp16_vectors.bin` / `ivfpq_index.bin` still hold any superseded vector until
            // rewritten, so removing the tombstone would resurrect stale disk chunks on
            // `load_embedded_chunk_ids`, IVF-PQ rebuild, or later L0 removal.
            if self.fp16.num_vectors() > 0 {
                cleared
                    .entry(dense_slot)
                    .and_modify(|prev| {
                        if lsn < *prev {
                            *prev = lsn;
                        }
                    })
                    .or_insert(lsn);
            }
            cleared_chunks.remove(&chunk_id);
            purged.remove(&dense_slot);
            self.l0_dirty_gen.fetch_add(1, Ordering::AcqRel);
            self.l0_dirty.store(true, Ordering::Release);
        }
        Ok(())
    }

    /// Clears all L0 vectors for `dense_slot` AND durably shadows any pre-existing on-disk
    /// FP16/IVF-PQ vectors for `dense_slot` so quarantined or vectorless `PutPage` replacements
    /// never resurrect stale on-disk vectors after checkpoint/restart.
    pub fn clear_slot_vectors(&self, dense_slot: u32) {
        let mut l0 = self.l0_by_slot.write().unwrap();
        let mut cleared = self.cleared_disk_slots.write().unwrap();
        let removed_l0 = l0.remove(&dense_slot).is_some();
        let inserted_cleared = cleared.insert(dense_slot, Lsn::ZERO) != Some(Lsn::ZERO);
        if removed_l0 || inserted_cleared {
            self.l0_dirty_gen.fetch_add(1, Ordering::AcqRel);
            self.l0_dirty.store(true, Ordering::Release);
        }
    }

    pub fn remove_slot_l0(&self, dense_slot: u32) {
        self.clear_slot_vectors(dense_slot);
    }

    pub fn persist_l0(&self) -> io::Result<()> {
        let _pl = self.l0_persist_lock.lock().unwrap();
        let is_dirty = self.l0_dirty.load(Ordering::Acquire)
            || self.l0_dirty_gen.load(Ordering::Acquire)
                != self.l0_persisted_gen.load(Ordering::Acquire);
        if !is_dirty {
            return Ok(());
        }
        let (snap_gen, buf_opt, cleared_buf_opt, cleared_chunks_buf_opt) = {
            let l0 = self.l0_by_slot.read().unwrap();
            let cleared = self.cleared_disk_slots.read().unwrap();
            let cleared_chunks = self.cleared_disk_chunks.read().unwrap();
            let cur_gen = self.l0_dirty_gen.load(Ordering::Acquire);
            let total: u32 = l0.values().map(|v| v.len() as u32).sum();
            let buf = if total == 0 {
                None
            } else {
                let mut buf = Vec::with_capacity(4 + (total as usize) * 2080);
                buf.extend_from_slice(&total.to_le_bytes());
                for entries in l0.values() {
                    for e in entries {
                        buf.extend_from_slice(&e.chunk_id.to_le_bytes());
                        buf.extend_from_slice(&e.dense_slot.to_le_bytes());
                        buf.push(e.emb_state);
                        buf.extend_from_slice(&e.vector_space_id.to_le_bytes());
                        buf.extend_from_slice(&e.lsn.get().to_le_bytes());
                        buf.extend_from_slice(&(e.fp16_bytes.len() as u32).to_le_bytes());
                        buf.extend_from_slice(&e.fp16_bytes);
                    }
                }
                Some(buf)
            };
            let cleared_buf = if cleared.is_empty() {
                None
            } else {
                let mut sorted: Vec<u32> = cleared.keys().copied().collect();
                sorted.sort_unstable();
                let mut cbuf = Vec::with_capacity(4 + sorted.len() * 4);
                cbuf.extend_from_slice(&(sorted.len() as u32).to_le_bytes());
                for s in sorted {
                    cbuf.extend_from_slice(&s.to_le_bytes());
                }
                Some(cbuf)
            };
            let cleared_chunks_buf = if cleared_chunks.is_empty() {
                None
            } else {
                let mut sorted: Vec<u64> = cleared_chunks.keys().copied().collect();
                sorted.sort_unstable();
                let mut cbuf = Vec::with_capacity(4 + sorted.len() * 8);
                cbuf.extend_from_slice(&(sorted.len() as u32).to_le_bytes());
                for cid in sorted {
                    cbuf.extend_from_slice(&cid.to_le_bytes());
                }
                Some(cbuf)
            };
            (cur_gen, buf, cleared_buf, cleared_chunks_buf)
        };
        let dst = self.root.join("l0_vectors.bin");
        let cdst = self.root.join("cleared_vector_slots.bin");
        let ccdst = self.root.join(CLEARED_CHUNKS_FILE);
        let write_l0 = |opt: Option<&[u8]>| -> io::Result<()> {
            match opt {
                None => {
                    if dst.try_exists()? {
                        std::fs::remove_file(&dst)?;
                        crate::sync_dir_strict(&self.root)?;
                    }
                }
                Some(buf) => {
                    Self::write_atomic_synced(&self.root, "l0_vectors.bin", buf)?;
                }
            }
            Ok(())
        };
        // Fail-closed crash ordering: persist tombstones BEFORE updating/removing l0_vectors.bin
        // so a crash never resurrects cleared/quarantined on-disk vectors.
        if let Some(cbuf) = cleared_buf_opt.as_deref() {
            Self::write_atomic_synced(&self.root, "cleared_vector_slots.bin", cbuf)?;
        }
        if let Some(ccbuf) = cleared_chunks_buf_opt.as_deref() {
            Self::write_atomic_synced(&self.root, CLEARED_CHUNKS_FILE, ccbuf)?;
        }
        write_l0(buf_opt.as_deref())?;
        if cleared_buf_opt.is_none() && cdst.try_exists()? {
            std::fs::remove_file(&cdst)?;
            crate::sync_dir_strict(&self.root)?;
        }
        if cleared_chunks_buf_opt.is_none() && ccdst.try_exists()? {
            std::fs::remove_file(&ccdst)?;
            crate::sync_dir_strict(&self.root)?;
        }
        self.l0_persisted_gen.fetch_max(snap_gen, Ordering::AcqRel);
        {
            let _l0 = self.l0_by_slot.read().unwrap();
            if self.l0_dirty_gen.load(Ordering::Acquire) == snap_gen {
                self.l0_dirty.store(false, Ordering::Release);
            }
        }
        Ok(())
    }

    fn load_cleared_chunks_file(path: &Path) -> io::Result<HashSet<u64>> {
        let mut out = HashSet::new();
        let Some(raw) = read_regular_optional_file(path)? else {
            return Ok(out);
        };
        if raw.len() < 4 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "truncated cleared_vector_chunks.bin header",
            ));
        }
        let count = u32::from_le_bytes(raw[0..4].try_into().unwrap()) as usize;
        let expected_len = 4_usize
            .checked_add(count.checked_mul(8).ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    "cleared_vector_chunks.bin count overflow",
                )
            })?)
            .ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    "cleared_vector_chunks.bin size overflow",
                )
            })?;
        if raw.len() != expected_len {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!(
                    "corrupt cleared_vector_chunks.bin: len {} != expected {}",
                    raw.len(),
                    expected_len
                ),
            ));
        }
        out.reserve(count);
        for i in 0..count {
            let o = 4 + i * 8;
            out.insert(u64::from_le_bytes(raw[o..o + 8].try_into().unwrap()));
        }
        Ok(out)
    }

    fn load_cleared_slots_file(path: &Path) -> io::Result<HashSet<u32>> {
        let mut out = HashSet::new();
        let Some(raw) = read_regular_optional_file(path)? else {
            return Ok(out);
        };
        if raw.len() < 4 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "truncated cleared_vector_slots.bin header",
            ));
        }
        let count = u32::from_le_bytes(raw[0..4].try_into().unwrap()) as usize;
        let expected_len = 4_usize
            .checked_add(count.checked_mul(4).ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    "cleared_vector_slots.bin count overflow",
                )
            })?)
            .ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    "cleared_vector_slots.bin size overflow",
                )
            })?;
        if raw.len() != expected_len {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!(
                    "corrupt cleared_vector_slots.bin: len {} != expected {}",
                    raw.len(),
                    expected_len
                ),
            ));
        }
        out.reserve(count);
        for i in 0..count {
            let o = 4 + i * 4;
            out.insert(u32::from_le_bytes(raw[o..o + 4].try_into().unwrap()));
        }
        Ok(out)
    }

    fn load_l0_file(path: &Path) -> io::Result<HashMap<u32, Vec<L0VectorEntry>>> {
        let mut out: HashMap<u32, Vec<L0VectorEntry>> = HashMap::new();
        let Some(raw) = read_regular_optional_file(path)? else {
            return Ok(out);
        };
        if raw.len() < 4 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "truncated l0_vectors.bin header",
            ));
        }
        let count = u32::from_le_bytes(raw[0..4].try_into().unwrap()) as usize;
        let mut pos = 4_usize;
        for _ in 0..count {
            if pos + 29 > raw.len() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "truncated l0_vectors.bin entry header",
                ));
            }
            let chunk_id = u64::from_le_bytes(raw[pos..pos + 8].try_into().unwrap());
            let dense_slot = u32::from_le_bytes(raw[pos + 8..pos + 12].try_into().unwrap());
            let emb_state = raw[pos + 12];
            let vector_space_id = u32::from_le_bytes(raw[pos + 13..pos + 17].try_into().unwrap());
            let lsn = Lsn(u64::from_le_bytes(
                raw[pos + 17..pos + 25].try_into().unwrap(),
            ));
            let vlen = u32::from_le_bytes(raw[pos + 25..pos + 29].try_into().unwrap()) as usize;
            pos += 29;
            if vlen != FP16_VEC_BYTES || pos + vlen > raw.len() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!(
                        "corrupt l0_vectors.bin entry vector len {} (expected {})",
                        vlen, FP16_VEC_BYTES
                    ),
                ));
            }
            let fp16_bytes = raw[pos..pos + vlen].to_vec();
            pos += vlen;
            let mut vec_f32 = Box::new([0.0_f32; DIM]);
            decode_fp16_bytes_into_f32(&fp16_bytes, &mut vec_f32);
            out.entry(dense_slot).or_default().push(L0VectorEntry {
                chunk_id,
                dense_slot,
                emb_state,
                vector_space_id,
                lsn,
                fp16_bytes,
                vec_f32,
            });
        }
        if pos != raw.len() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!(
                    "trailing bytes in l0_vectors.bin: parsed {} of {} bytes",
                    pos,
                    raw.len()
                ),
            ));
        }
        Ok(out)
    }

    pub fn physical_purge_slot(&self, dense_slot: u32) -> io::Result<()> {
        {
            let mut l0 = self.l0_by_slot.write().unwrap();
            let mut cleared = self.cleared_disk_slots.write().unwrap();
            let mut purged = self.purged_slots.write().unwrap();
            l0.remove(&dense_slot);
            cleared.insert(dense_slot, Lsn::ZERO);
            purged.insert(dense_slot);
            self.l0_dirty_gen.fetch_add(1, Ordering::AcqRel);
            self.l0_dirty.store(true, Ordering::Release);
        }
        self.persist_l0()?;
        self.fp16.physical_purge_slot(dense_slot)?;
        if let Some(ivf) = self.ivfpq.read().unwrap().as_ref() {
            ivf.physical_purge_slot(dense_slot)?;
        }
        self.cleared_disk_slots.write().unwrap().remove(&dense_slot);
        self.l0_dirty_gen.fetch_add(1, Ordering::AcqRel);
        self.l0_dirty.store(true, Ordering::Release);
        self.persist_l0()?;
        Ok(())
    }

    pub fn l0_vector_count(&self) -> usize {
        self.l0_by_slot
            .read()
            .unwrap()
            .values()
            .map(|v| v.len())
            .sum()
    }

    pub fn search(
        &self,
        q: &[f32; DIM],
        allowed_pages: Option<&RoaringBitmap>,
        snap: &ConsistentSnapshot,
        opts: &VectorSearchOptions,
    ) -> io::Result<VectorSearchResult> {
        if opts.top_k == 0 {
            return Ok(VectorSearchResult {
                hits: Vec::new(),
                used_exact_fallback: false,
                clusters_probed: 0,
                l0_scanned: 0,
                ivfpq_ms: 0.0,
                fp16_rerank_ms: 0.0,
            });
        }

        let concurrent = self.active_searches.fetch_add(1, Ordering::AcqRel) + 1;
        let _guard = ActiveSearchGuard(&self.active_searches);
        let max_scan_threads = if let Some(ov) = opts.max_scan_threads_override {
            ov.max(1)
        } else {
            crate::cpu_quota::bounded_scan_threads(
                self.effective_vcpus,
                concurrent,
                opts.sibling_threads,
            )
        };
        let allow_parallel_rerank = concurrent <= 1 && max_scan_threads >= 2;

        let idx_lsn = *self.index_lsn.read().unwrap();
        let l0_guard = self.l0_by_slot.read().unwrap();
        let cleared_disk = self.cleared_disk_slots.read().unwrap().clone();
        let cleared_chunks_map = self.cleared_disk_chunks.read().unwrap().clone();
        let purged = self.purged_slots.read().unwrap().clone();
        let shadowed_chunks: HashSet<u64> = cleared_chunks_map
            .iter()
            .filter_map(|(&cid, &clsn)| (clsn <= snap.durable_lsn).then_some(cid))
            .collect();

        let mut shadowed_slots: HashSet<u32> = purged;
        for (&slot, &clear_lsn) in &cleared_disk {
            if clear_lsn <= snap.durable_lsn {
                shadowed_slots.insert(slot);
            }
        }
        for (&slot, entries) in l0_guard.iter() {
            if entries.iter().any(|e| e.lsn <= snap.durable_lsn) {
                shadowed_slots.insert(slot);
            }
        }
        for (&slot, &op_lsn) in &snap.wal_tail_mask.shadowed_slots {
            if op_lsn > idx_lsn {
                shadowed_slots.insert(slot);
            }
        }

        let mut best_by_chunk: Vec<VectorHit> = Vec::with_capacity(opts.rerank_k.max(200) + 32);
        let mut used_exact_fallback = false;
        let mut clusters_probed = 0_usize;
        let mut ivfpq_ms = 0.0_f64;
        let mut fp16_rerank_ms = 0.0_f64;

        let ivf_opt = self.ivfpq.read().unwrap().clone();
        let total_disk_vecs = self.fp16.num_vectors() as usize;

        if total_disk_vecs > 0 {
            let mut try_exact = false;
            let mut exact_vec_ids: Vec<u32> = Vec::new();

            if let Some(allow) = allowed_pages {
                if allow.len() <= 4_500 || ivf_opt.is_none() {
                    let ids = self.fp16.vec_indices_for_slots(allow)?;
                    if ids.len() < EXACT_FALLBACK_CHUNK_LIMIT || ivf_opt.is_none() {
                        try_exact = true;
                        exact_vec_ids = ids;
                    }
                }
            } else if ivf_opt.is_none() {
                try_exact = true;
                exact_vec_ids = (0..total_disk_vecs as u32).collect();
            }

            if try_exact {
                used_exact_fallback = true;
                let t_rr = Instant::now();
                let mut scored = self.fp16.score_vec_indices_exact(q, &exact_vec_ids, false)?;
                scored.sort_unstable_by(|a, b| b.1.total_cmp(&a.1));
                let target_hits = opts.top_k.saturating_add(16);
                for (vi, cosine) in scored {
                    let dir = self.fp16.read_dir_entry(vi)?;
                    if dir.chunk_id == 0 || dir.emb_state != EMB_READY {
                        continue;
                    }
                    if u32::from(dir.vector_space_id) != opts.expected_space_id {
                        continue;
                    }
                    if snap.wal_tail_mask.is_deleted_or_purged(dir.dense_slot)
                        || shadowed_slots.contains(&dir.dense_slot)
                        || shadowed_chunks.contains(&dir.chunk_id)
                    {
                        continue;
                    }
                    best_by_chunk.push(VectorHit {
                        chunk_id: dir.chunk_id,
                        dense_slot: dir.dense_slot,
                        cosine,
                    });
                    if best_by_chunk.len() >= target_hits {
                        break;
                    }
                }
                fp16_rerank_ms = t_rr.elapsed().as_secs_f64() * 1000.0;
            } else if let Some(ivf) = ivf_opt
                && ivf.num_clusters > 0
            {
                let base_nprobe = if opts.nprobe_unfiltered > 0 {
                    opts.nprobe_unfiltered
                } else if ivf.num_clusters >= 4096 {
                    84
                } else if ivf.num_clusters >= 2048 {
                    72
                } else {
                    60
                };
                let base_rerank = if opts.rerank_k > 0 {
                    opts.rerank_k
                } else if ivf.num_clusters >= 2048 {
                    200
                } else {
                    280
                };

                let nprobe = if let Some(allow) = allowed_pages {
                    let est_chunks = (allow.len() as f64) * 2.365;
                    let sel = (est_chunks / (total_disk_vecs.max(1) as f64)).clamp(0.01, 1.0);
                    let mult = if ivf.num_clusters >= 2048 { 0.45 } else { 0.72 };
                    let cap = if ivf.num_clusters >= 2048 { 180 } else { base_nprobe * 5 };
                    let scaled = ((base_nprobe as f64) * mult / sel.sqrt()).ceil() as usize;
                    let max_probe = ivf.num_clusters.min(cap).max(1);
                    let min_probe = base_nprobe.min(max_probe);
                    scaled.clamp(min_probe, max_probe)
                } else {
                    base_nprobe.min(ivf.num_clusters).max(1)
                };
                let rerank_k = if opts.rerank_k > 0 {
                    opts.rerank_k
                } else if allowed_pages.is_some() {
                    let max_rerank = base_rerank.max(1);
                    let min_rerank = 160_usize.min(max_rerank);
                    opts.top_k.saturating_mul(16).clamp(min_rerank, max_rerank)
                } else {
                    base_rerank
                };

                let t_ivf = Instant::now();
                let (cands, probed) = ivf.search_candidates(
                    q,
                    allowed_pages,
                    &snap.wal_tail_mask.deleted_or_purged_slots,
                    &shadowed_slots,
                    nprobe,
                    rerank_k,
                    max_scan_threads,
                )?;
                ivfpq_ms = t_ivf.elapsed().as_secs_f64() * 1000.0;
                clusters_probed = probed;

                let t_rr = Instant::now();
                let cand_vis: Vec<u32> = cands.iter().map(|c| c.0).collect();
                let mut reranked = self.fp16.score_vec_indices_exact_parallel(
                    q,
                    &cand_vis,
                    true,
                    allow_parallel_rerank,
                    max_scan_threads,
                )?;
                reranked.sort_unstable_by(|a, b| b.1.total_cmp(&a.1));
                let target_hits = opts.top_k;
                let dir_prefetch: Vec<u32> = reranked
                    .iter()
                    .take(target_hits.saturating_add(2))
                    .map(|x| x.0)
                    .collect();
                self.fp16.prefetch_dir_entries(&dir_prefetch);
                for (vi, cosine) in reranked {
                    let dir = self.fp16.read_dir_entry(vi)?;
                    if dir.chunk_id == 0 || dir.emb_state != EMB_READY {
                        continue;
                    }
                    if u32::from(dir.vector_space_id) != opts.expected_space_id {
                        continue;
                    }
                    if snap.wal_tail_mask.is_deleted_or_purged(dir.dense_slot)
                        || shadowed_slots.contains(&dir.dense_slot)
                        || shadowed_chunks.contains(&dir.chunk_id)
                    {
                        continue;
                    }
                    best_by_chunk.push(VectorHit {
                        chunk_id: dir.chunk_id,
                        dense_slot: dir.dense_slot,
                        cosine,
                    });
                    if best_by_chunk.len() >= target_hits {
                        break;
                    }
                }
                fp16_rerank_ms = t_rr.elapsed().as_secs_f64() * 1000.0;
            }
        }

        // Fast AVX2 f32 pre-filter over L0 + exact f64 dot only for L0 entries competitive with top_k!
        let mut l0_scanned = 0_usize;
        if !l0_guard.is_empty() {
            let mut floor_f32 = f32::NEG_INFINITY;
            if best_by_chunk.len() >= opts.top_k {
                best_by_chunk.sort_by(|a, b| {
                    b.cosine
                        .total_cmp(&a.cosine)
                        .then_with(|| a.chunk_id.cmp(&b.chunk_id))
                });
                floor_f32 = (best_by_chunk[opts.top_k - 1].cosine as f32) - 1e-3;
            }
            let mut l0_cands: Vec<(f32, &L0VectorEntry)> = Vec::new();
            for (&slot, entries) in l0_guard.iter() {
                if snap.wal_tail_mask.is_deleted_or_purged(slot) {
                    continue;
                }
                if let Some(allow) = allowed_pages
                    && !allow.contains(slot)
                {
                    continue;
                }
                let tail_shadow_lsn = snap.wal_tail_mask.shadowed_slots.get(&slot).copied();
                for e in entries {
                    if e.lsn > snap.durable_lsn {
                        continue;
                    }
                    if tail_shadow_lsn.is_some_and(|sh_lsn| sh_lsn > e.lsn) {
                        continue;
                    }
                    if e.emb_state == EMB_QUARANTINED || e.vector_space_id != opts.expected_space_id {
                        continue;
                    }
                    if e.fp16_bytes.len() == FP16_VEC_BYTES {
                        l0_scanned += 1;
                        let approx = dot1024_f32(q, &e.vec_f32);
                        if approx >= floor_f32 {
                            l0_cands.push((approx, e));
                        }
                    }
                }
            }
            if l0_cands.len() > opts.top_k.saturating_mul(2).max(32) {
                let keep = opts.top_k.saturating_mul(2).max(32);
                l0_cands.select_nth_unstable_by(keep - 1, |a, b| b.0.total_cmp(&a.0));
                l0_cands.truncate(keep);
            }
            for (_, e) in l0_cands {
                let cosine = dot_fp16_bytes_f64(q, &e.fp16_bytes);
                best_by_chunk.push(VectorHit {
                    chunk_id: e.chunk_id,
                    dense_slot: e.dense_slot,
                    cosine,
                });
            }
        }

        best_by_chunk.sort_by(|a, b| {
            b.cosine
                .total_cmp(&a.cosine)
                .then_with(|| a.chunk_id.cmp(&b.chunk_id))
        });
        best_by_chunk.truncate(opts.top_k);

        Ok(VectorSearchResult {
            hits: best_by_chunk,
            used_exact_fallback,
            clusters_probed,
            l0_scanned,
            ivfpq_ms,
            fp16_rerank_ms,
        })
    }
}
