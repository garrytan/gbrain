#![forbid(unsafe_code)]

use crate::fp16::{DIM, FP16_VEC_BYTES, dot_fp16_bytes_f64};
use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{self, Write};
#[cfg(target_os = "linux")]
use std::num::NonZeroU64;
use std::os::unix::fs::FileExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock};

#[inline]
pub(crate) fn fadvise_willneed(f: &File, offset: u64, len: u64) {
    #[cfg(target_os = "linux")]
    if let Some(nz) = NonZeroU64::new(len) {
        let _ = rustix::fs::fadvise(f, offset, Some(nz), rustix::fs::Advice::WillNeed);
    }
    #[cfg(not(target_os = "linux"))]
    let _ = (f, offset, len);
}

pub const FP16_DIR_ENTRY_BYTES: usize = 16;
const CACHE_SHARDS: usize = 64;
const DIR_PAGE_ENTRIES: usize = 256; // 256 * 16 B = 4 KiB per cached dir page
const DIR_PAGE_BYTES: usize = DIR_PAGE_ENTRIES * FP16_DIR_ENTRY_BYTES;
const MAX_DIR_PAGES_PER_SHARD: usize = 16; // 64 * 16 * 4 KiB = 4 MiB max dir cache

#[derive(Debug, Clone, Copy, Default)]
pub struct Fp16DirEntry {
    pub chunk_id: u64,
    pub dense_slot: u32,
    pub emb_state: u8,
    pub vector_space_id: u8,
    pub flags: u16,
}

impl Fp16DirEntry {
    pub fn encode(self) -> [u8; FP16_DIR_ENTRY_BYTES] {
        let mut b = [0_u8; FP16_DIR_ENTRY_BYTES];
        b[0..8].copy_from_slice(&self.chunk_id.to_le_bytes());
        b[8..12].copy_from_slice(&self.dense_slot.to_le_bytes());
        b[12] = self.emb_state;
        b[13] = self.vector_space_id;
        b[14..16].copy_from_slice(&self.flags.to_le_bytes());
        b
    }

    pub fn decode(b: &[u8; FP16_DIR_ENTRY_BYTES]) -> Self {
        Self {
            chunk_id: u64::from_le_bytes(b[0..8].try_into().unwrap()),
            dense_slot: u32::from_le_bytes(b[8..12].try_into().unwrap()),
            emb_state: b[12],
            vector_space_id: b[13],
            flags: u16::from_le_bytes([b[14], b[15]]),
        }
    }
}

/// Pure-safe non-resident FP16 vector store read strictly via `FileExt::read_at`
/// with a 64-shard bounded cache (partial eviction), 4 KiB sharded dir-page cache,
/// and atomic pread counter.
pub struct NonResidentFp16Store {
    root: PathBuf,
    vec_file: RwLock<Option<Arc<File>>>,
    dir_file: RwLock<Option<Arc<File>>>,
    slot_map_file: RwLock<Option<Arc<File>>>,
    slot_idx_file: RwLock<Option<Arc<File>>>,
    num_vectors: RwLock<u32>,
    num_slots: RwLock<u32>,
    shards: Vec<RwLock<HashMap<u32, Arc<[u8; FP16_VEC_BYTES]>>>>,
    dir_shards: Vec<RwLock<HashMap<u32, Arc<Vec<u8>>>>>,
    max_per_shard: usize,
    pread_count: AtomicU64,
    cache_hits: AtomicU64,
    purge_epoch: AtomicU64,
}

impl NonResidentFp16Store {
    pub fn open_or_empty(root: impl AsRef<Path>, cache_mb: usize) -> io::Result<Arc<Self>> {
        let root = root.as_ref().to_path_buf();
        let vec_path = root.join("fp16_vectors.bin");
        let dir_path = root.join("fp16_dir.bin");
        let slot_map_path = root.join("fp16_slot_off.bin");
        let slot_idx_path = root.join("fp16_slot_vecs.bin");

        let (vec_file, num_vectors) = if vec_path.exists() {
            let f = File::open(&vec_path)?;
            let len = f.metadata()?.len();
            (Some(Arc::new(f)), (len / FP16_VEC_BYTES as u64) as u32)
        } else {
            (None, 0)
        };
        let dir_file = if dir_path.exists() {
            Some(Arc::new(File::open(&dir_path)?))
        } else {
            None
        };
        let (slot_map_file, num_slots) = if slot_map_path.exists() {
            let f = File::open(&slot_map_path)?;
            let len = f.metadata()?.len();
            let ns = (len / 4).saturating_sub(1) as u32;
            (Some(Arc::new(f)), ns)
        } else {
            (None, 0)
        };
        let slot_idx_file = if slot_idx_path.exists() {
            Some(Arc::new(File::open(&slot_idx_path)?))
        } else {
            None
        };

        let total_vecs = (cache_mb * 1024 * 1024) / FP16_VEC_BYTES;
        let max_per_shard = (total_vecs / CACHE_SHARDS).max(1);
        let mut shards = Vec::with_capacity(CACHE_SHARDS);
        let mut dir_shards = Vec::with_capacity(CACHE_SHARDS);
        for _ in 0..CACHE_SHARDS {
            shards.push(RwLock::new(HashMap::new()));
            dir_shards.push(RwLock::new(HashMap::new()));
        }

        Ok(Arc::new(Self {
            root,
            vec_file: RwLock::new(vec_file),
            dir_file: RwLock::new(dir_file),
            slot_map_file: RwLock::new(slot_map_file),
            slot_idx_file: RwLock::new(slot_idx_file),
            num_vectors: RwLock::new(num_vectors),
            num_slots: RwLock::new(num_slots),
            shards,
            dir_shards,
            max_per_shard,
            pread_count: AtomicU64::new(0),
            cache_hits: AtomicU64::new(0),
            purge_epoch: AtomicU64::new(0),
        }))
    }

    pub fn build_streaming(
        root: impl AsRef<Path>,
        entries: &[Fp16DirEntry],
        fp16_bytes: &[u8],
        num_slots: u32,
        cache_mb: usize,
    ) -> io::Result<Arc<Self>> {
        let root = root.as_ref();
        std::fs::create_dir_all(root)?;
        assert_eq!(fp16_bytes.len(), entries.len() * FP16_VEC_BYTES);

        let vec_tmp = root.join("fp16_vectors.bin.tmp");
        {
            let mut f = io::BufWriter::new(File::create(&vec_tmp)?);
            f.write_all(fp16_bytes)?;
            f.flush()?;
            crate::sync_file_strict(f.get_ref())?;
        }
        std::fs::rename(&vec_tmp, root.join("fp16_vectors.bin"))?;

        Self::build_dir_from_existing_vec_file(root, entries, num_slots, cache_mb)
    }

    pub fn build_dir_from_existing_vec_file(
        root: impl AsRef<Path>,
        entries: &[Fp16DirEntry],
        num_slots: u32,
        cache_mb: usize,
    ) -> io::Result<Arc<Self>> {
        let root = root.as_ref();
        let n_slots = num_slots.max(
            entries
                .iter()
                .map(|e| e.dense_slot + 1)
                .max()
                .unwrap_or(0),
        ) as usize;
        let mut deg = vec![0_u32; n_slots];
        let mut dir_buf = Vec::with_capacity(entries.len() * FP16_DIR_ENTRY_BYTES);
        for e in entries {
            dir_buf.extend_from_slice(&e.encode());
            if (e.dense_slot as usize) < n_slots {
                deg[e.dense_slot as usize] += 1;
            }
        }
        let mut off = vec![0_u32; n_slots + 1];
        for i in 0..n_slots {
            off[i + 1] = off[i] + deg[i];
        }
        let mut slot_vecs = vec![0_u32; off[n_slots] as usize];
        let mut cur = off[..n_slots].to_vec();
        for (vi, e) in entries.iter().enumerate() {
            let s = e.dense_slot as usize;
            if s < n_slots {
                slot_vecs[cur[s] as usize] = vi as u32;
                cur[s] += 1;
            }
        }

        let dir_tmp = root.join("fp16_dir.bin.tmp");
        {
            let mut f = File::create(&dir_tmp)?;
            f.write_all(&dir_buf)?;
            crate::sync_file_strict(&f)?;
        }
        std::fs::rename(&dir_tmp, root.join("fp16_dir.bin"))?;

        let mut off_bytes = Vec::with_capacity(off.len() * 4);
        for &o in &off {
            off_bytes.extend_from_slice(&o.to_le_bytes());
        }
        let off_tmp = root.join("fp16_slot_off.bin.tmp");
        {
            let mut f = File::create(&off_tmp)?;
            f.write_all(&off_bytes)?;
            crate::sync_file_strict(&f)?;
        }
        std::fs::rename(&off_tmp, root.join("fp16_slot_off.bin"))?;

        let mut sv_bytes = Vec::with_capacity(slot_vecs.len() * 4);
        for &vi in &slot_vecs {
            sv_bytes.extend_from_slice(&vi.to_le_bytes());
        }
        let sv_tmp = root.join("fp16_slot_vecs.bin.tmp");
        {
            let mut f = File::create(&sv_tmp)?;
            f.write_all(&sv_bytes)?;
            crate::sync_file_strict(&f)?;
        }
        std::fs::rename(&sv_tmp, root.join("fp16_slot_vecs.bin"))?;
        crate::sync_dir_strict(root)?;

        Self::open_or_empty(root, cache_mb)
    }

    pub fn num_vectors(&self) -> u32 {
        *self.num_vectors.read().unwrap()
    }

    pub fn pread_count(&self) -> u64 {
        self.pread_count.load(Ordering::Relaxed)
    }

    pub fn reset_pread_count(&self) {
        self.pread_count.store(0, Ordering::Relaxed);
    }

    pub fn cache_hits(&self) -> u64 {
        self.cache_hits.load(Ordering::Relaxed)
    }

    pub fn disk_bytes(&self) -> u64 {
        [
            "fp16_vectors.bin",
            "fp16_dir.bin",
            "fp16_slot_off.bin",
            "fp16_slot_vecs.bin",
        ]
        .iter()
        .map(|n| std::fs::metadata(self.root.join(n)).map(|m| m.len()).unwrap_or(0))
        .sum()
    }

    pub fn read_dir_entry(&self, vec_idx: u32) -> io::Result<Fp16DirEntry> {
        let page_id = vec_idx / (DIR_PAGE_ENTRIES as u32);
        let in_page = (vec_idx as usize) % DIR_PAGE_ENTRIES;
        let shard = (page_id as usize) & (CACHE_SHARDS - 1);
        if let Some(page) = self.dir_shards[shard].read().unwrap().get(&page_id) {
            let off = in_page * FP16_DIR_ENTRY_BYTES;
            if off + FP16_DIR_ENTRY_BYTES <= page.len() {
                let arr: &[u8; FP16_DIR_ENTRY_BYTES] =
                    page[off..off + FP16_DIR_ENTRY_BYTES].try_into().unwrap();
                return Ok(Fp16DirEntry::decode(arr));
            }
        }
        let epoch_before = self.purge_epoch.load(Ordering::Acquire);
        let guard = self.dir_file.read().unwrap();
        let f = guard
            .as_ref()
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "no fp16_dir.bin"))?;
        let total_vecs = *self.num_vectors.read().unwrap() as usize;
        let page_start_idx = (page_id as usize) * DIR_PAGE_ENTRIES;
        if (vec_idx as usize) >= total_vecs {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "vec_idx out of bounds",
            ));
        }
        let avail_entries = (total_vecs - page_start_idx).min(DIR_PAGE_ENTRIES);
        let byte_len = avail_entries * FP16_DIR_ENTRY_BYTES;
        let mut page = vec![0_u8; byte_len];
        f.read_exact_at(
            &mut page,
            (page_start_idx as u64) * (FP16_DIR_ENTRY_BYTES as u64),
        )?;
        let off = in_page * FP16_DIR_ENTRY_BYTES;
        let entry = Fp16DirEntry::decode(page[off..off + FP16_DIR_ENTRY_BYTES].try_into().unwrap());
        let arc = Arc::new(page);
        let mut w = self.dir_shards[shard].write().unwrap();
        if self.purge_epoch.load(Ordering::Acquire) == epoch_before {
            if w.len() >= MAX_DIR_PAGES_PER_SHARD {
                let mut keep = true;
                w.retain(|_, _| {
                    keep = !keep;
                    keep
                });
            }
            w.insert(page_id, arc);
        }
        let _ = DIR_PAGE_BYTES;
        Ok(entry)
    }

    fn insert_cached_vector_if_epoch(
        &self,
        vec_idx: u32,
        buf: [u8; FP16_VEC_BYTES],
        epoch_before: u64,
    ) -> Arc<[u8; FP16_VEC_BYTES]> {
        let shard = (vec_idx as usize) & (CACHE_SHARDS - 1);
        let arc = Arc::new(buf);
        let mut w = self.shards[shard].write().unwrap();
        if self.purge_epoch.load(Ordering::Acquire) == epoch_before {
            if w.len() >= self.max_per_shard {
                let mut keep = true;
                w.retain(|_, _| {
                    keep = !keep;
                    keep
                });
                if w.len() >= self.max_per_shard {
                    w.clear();
                }
            }
            w.insert(vec_idx, Arc::clone(&arc));
        }
        arc
    }

    /// Issues query-scoped async kernel readahead hints (`POSIX_FADV_WILLNEED`) for the exact
    /// uncached 4 KiB `fp16_dir.bin` pages needed by the final top-K hits of a vector query.
    pub fn prefetch_dir_entries(&self, vec_indices: &[u32]) {
        if vec_indices.len() < 2 {
            return;
        }
        let guard = self.dir_file.read().unwrap();
        let Some(f) = guard.as_ref() else {
            return;
        };
        let total_vecs = *self.num_vectors.read().unwrap() as usize;
        if total_vecs == 0 {
            return;
        }
        let mut miss_pages: Vec<u32> = Vec::with_capacity(vec_indices.len());
        for &vi in vec_indices {
            if (vi as usize) >= total_vecs {
                continue;
            }
            let page_id = vi / (DIR_PAGE_ENTRIES as u32);
            let shard = (page_id as usize) & (CACHE_SHARDS - 1);
            if !self.dir_shards[shard].read().unwrap().contains_key(&page_id) {
                miss_pages.push(page_id);
            }
        }
        if miss_pages.is_empty() {
            return;
        }
        miss_pages.sort_unstable();
        miss_pages.dedup();
        let mut i = 0;
        while i < miss_pages.len() {
            let start_pg = miss_pages[i];
            let mut end_i = i + 1;
            while end_i < miss_pages.len()
                && (miss_pages[end_i] - start_pg) < 16
                && (miss_pages[end_i] - miss_pages[end_i - 1]) <= 2
            {
                end_i += 1;
            }
            let last_pg = miss_pages[end_i - 1];
            let start_idx = (start_pg as usize) * DIR_PAGE_ENTRIES;
            let end_idx = (((last_pg as usize) + 1) * DIR_PAGE_ENTRIES).min(total_vecs);
            let byte_off = (start_idx as u64) * (FP16_DIR_ENTRY_BYTES as u64);
            let byte_len = ((end_idx.saturating_sub(start_idx)) as u64) * (FP16_DIR_ENTRY_BYTES as u64);
            fadvise_willneed(f, byte_off, byte_len);
            i = end_i;
        }
    }

    pub fn read_vector(&self, vec_idx: u32) -> io::Result<Arc<[u8; FP16_VEC_BYTES]>> {
        let shard = (vec_idx as usize) & (CACHE_SHARDS - 1);
        if let Some(v) = self.shards[shard].read().unwrap().get(&vec_idx) {
            self.cache_hits.fetch_add(1, Ordering::Relaxed);
            return Ok(Arc::clone(v));
        }
        let epoch_before = self.purge_epoch.load(Ordering::Acquire);
        let guard = self.vec_file.read().unwrap();
        let f = guard
            .as_ref()
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "no fp16_vectors.bin"))?;
        let mut buf = [0_u8; FP16_VEC_BYTES];
        f.read_exact_at(&mut buf, u64::from(vec_idx) * FP16_VEC_BYTES as u64)?;
        self.pread_count.fetch_add(1, Ordering::Relaxed);
        Ok(self.insert_cached_vector_if_epoch(vec_idx, buf, epoch_before))
    }

    pub fn vec_indices_for_slots(&self, slots: &roaring::RoaringBitmap) -> io::Result<Vec<u32>> {
        let off_g = self.slot_map_file.read().unwrap();
        let idx_g = self.slot_idx_file.read().unwrap();
        let (Some(off_f), Some(idx_f)) = (off_g.as_ref(), idx_g.as_ref()) else {
            return Ok(Vec::new());
        };
        let idx_file_len = idx_f.metadata()?.len();
        let n_slots = *self.num_slots.read().unwrap();
        let mut out = Vec::with_capacity((slots.len() as usize) * 3);
        let mut obuf = [0_u8; 8];
        let mut vbuf = Vec::new();
        for s in slots.iter() {
            if s >= n_slots {
                continue;
            }
            off_f.read_exact_at(&mut obuf, u64::from(s) * 4)?;
            let start = u32::from_le_bytes(obuf[0..4].try_into().unwrap()) as usize;
            let end = u32::from_le_bytes(obuf[4..8].try_into().unwrap()) as usize;
            if end <= start {
                continue;
            }
            let cnt = end - start;
            let end_bytes = (end as u64)
                .checked_mul(4)
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "fp16 slot_vecs offset overflow"))?;
            if end_bytes > idx_file_len || cnt > 16_000_000 {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "corrupt fp16_slot_vecs range exceeds file length",
                ));
            }
            vbuf.resize(cnt * 4, 0);
            idx_f.read_exact_at(&mut vbuf, (start * 4) as u64)?;
            for ch in vbuf.as_chunks::<4>().0 {
                out.push(u32::from_le_bytes(*ch));
            }
        }
        Ok(out)
    }

    /// Batched exact `f64` cosine scoring over a list of `vec_idx`s.
    pub fn score_vec_indices_exact(
        &self,
        q: &[f32; DIM],
        vec_indices: &[u32],
        use_cache: bool,
    ) -> io::Result<Vec<(u32, f64)>> {
        self.score_vec_indices_exact_parallel(q, vec_indices, use_cache, false, 1)
    }

    pub fn score_vec_indices_exact_parallel(
        &self,
        q: &[f32; DIM],
        vec_indices: &[u32],
        use_cache: bool,
        allow_parallel_rerank: bool,
        max_threads: usize,
    ) -> io::Result<Vec<(u32, f64)>> {
        if vec_indices.is_empty() {
            return Ok(Vec::new());
        }
        if use_cache && vec_indices.len() <= 512 {
            // 1. Score all cache hits immediately (zero syscalls) and gather misses.
            let mut res = Vec::with_capacity(vec_indices.len());
            let mut misses: Vec<u32> = Vec::new();
            for &vi in vec_indices {
                let shard = (vi as usize) & (CACHE_SHARDS - 1);
                if let Some(v) = self.shards[shard].read().unwrap().get(&vi) {
                    self.cache_hits.fetch_add(1, Ordering::Relaxed);
                    res.push((vi, dot_fp16_bytes_f64(q, &v[..])));
                } else {
                    misses.push(vi);
                }
            }
            if misses.is_empty() {
                return Ok(res);
            }

            // 2. Sort misses ascending by file offset, coalesce contiguous/nearby vectors into
            //    <= 64 KiB spans, and issue query-scoped POSIX_FADV_WILLNEED so the kernel
            //    dispatches all missing FP16 blocks in parallel across the storage queue!
            misses.sort_unstable();
            misses.dedup();
            let guard = self.vec_file.read().unwrap();
            let f = guard
                .as_ref()
                .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "no fp16_vectors.bin"))?;

            let spans = Self::coalesce_sorted_spans(&misses);
            let n_workers = if allow_parallel_rerank && spans.len() >= 12 && max_threads >= 2 {
                max_threads.min(16).min(spans.len() / 4).max(1)
            } else {
                1
            };

            if n_workers > 1 {
                let chunk_sz = spans.len().div_ceil(n_workers);
                let misses_ref = &misses;
                let outs: Vec<io::Result<Vec<(u32, f64)>>> = std::thread::scope(|sc| {
                    let mut handles = Vec::with_capacity(n_workers.saturating_sub(1));
                    let mut iter = spans.chunks(chunk_sz);
                    let first_slice = iter.next().unwrap_or(&[]);
                    for sl in iter {
                        handles.push(sc.spawn(move || {
                            self.read_and_score_spans_cached(f, q, misses_ref, sl, true)
                        }));
                    }
                    let first = self.read_and_score_spans_cached(f, q, misses_ref, first_slice, true);
                    let mut all = Vec::with_capacity(n_workers);
                    all.push(first);
                    for h in handles {
                        all.push(h.join().unwrap());
                    }
                    all
                });
                for part in outs {
                    res.extend(part?);
                }
            } else {
                res.extend(self.read_and_score_spans_cached(f, q, &misses, &spans, true)?);
            }
            return Ok(res);
        }

        let guard = self.vec_file.read().unwrap();
        let f = guard
            .as_ref()
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "no fp16_vectors.bin"))?;
        let mut sorted = vec_indices.to_vec();
        sorted.sort_unstable();
        sorted.dedup();
        let spans = Self::coalesce_sorted_spans(&sorted);
        let n_threads = max_threads.clamp(1, 4);
        if sorted.len() >= 1024 && n_threads > 1 {
            let chunk_sz = spans.len().div_ceil(n_threads);
            let sorted_ref = &sorted;
            let mut results: Vec<(u32, f64)> = Vec::with_capacity(sorted.len());
            let thread_outs: Vec<io::Result<Vec<(u32, f64)>>> = std::thread::scope(|sc| {
                let mut handles = Vec::with_capacity(n_threads.saturating_sub(1));
                let mut iter = spans.chunks(chunk_sz);
                let first_slice = iter.next().unwrap_or(&[]);
                for slice in iter {
                    handles.push(sc.spawn(move || {
                        self.read_and_score_spans_cached(f, q, sorted_ref, slice, false)
                    }));
                }
                let first = self.read_and_score_spans_cached(f, q, sorted_ref, first_slice, false);
                let mut all = Vec::with_capacity(n_threads);
                all.push(first);
                for h in handles {
                    all.push(h.join().unwrap());
                }
                all
            });
            for r in thread_outs {
                results.extend(r?);
            }
            return Ok(results);
        }

        self.read_and_score_spans_cached(f, q, &sorted, &spans, false)
    }

    fn coalesce_sorted_spans(sorted: &[u32]) -> Vec<(usize, usize)> {
        let mut spans = Vec::with_capacity(sorted.len());
        let mut i = 0;
        while i < sorted.len() {
            let start_vi = sorted[i];
            let mut end_i = i + 1;
            while end_i < sorted.len()
                && (sorted[end_i] - start_vi) < 32
                && (sorted[end_i] - sorted[end_i - 1]) <= 4
            {
                end_i += 1;
            }
            spans.push((i, end_i));
            i = end_i;
        }
        spans
    }

    fn read_and_score_spans_cached(
        &self,
        f: &File,
        q: &[f32; DIM],
        sorted: &[u32],
        spans: &[(usize, usize)],
        populate_cache: bool,
    ) -> io::Result<Vec<(u32, f64)>> {
        if spans.len() >= 4 {
            for &(i, end_i) in spans {
                let start_vi = sorted[i];
                let last_vi = sorted[end_i - 1];
                let byte_off = u64::from(start_vi) * FP16_VEC_BYTES as u64;
                let byte_len = u64::from(last_vi - start_vi + 1) * FP16_VEC_BYTES as u64;
                fadvise_willneed(f, byte_off, byte_len);
            }
        }
        let total_items: usize = spans.iter().map(|&(a, b)| b - a).sum();
        let mut out = Vec::with_capacity(total_items);
        let mut buf = Vec::with_capacity(64 * 1024);
        for &(i, end_i) in spans {
            let start_vi = sorted[i];
            let last_vi = sorted[end_i - 1];
            let span_vecs = (last_vi - start_vi + 1) as usize;
            let byte_len = span_vecs * FP16_VEC_BYTES;
            let epoch_before = self.purge_epoch.load(Ordering::Acquire);
            buf.resize(byte_len, 0);
            f.read_exact_at(&mut buf, u64::from(start_vi) * FP16_VEC_BYTES as u64)?;
            self.pread_count.fetch_add(1, Ordering::Relaxed);
            for &vi in &sorted[i..end_i] {
                let off = ((vi - start_vi) as usize) * FP16_VEC_BYTES;
                let vec_slice = &buf[off..off + FP16_VEC_BYTES];
                let sc = dot_fp16_bytes_f64(q, vec_slice);
                out.push((vi, sc));
                if populate_cache {
                    let mut arr = [0_u8; FP16_VEC_BYTES];
                    arr.copy_from_slice(vec_slice);
                    let _ = self.insert_cached_vector_if_epoch(vi, arr, epoch_before);
                }
            }
        }
        Ok(out)
    }

    pub fn physical_purge_slot(&self, dense_slot: u32) -> io::Result<usize> {
        let mut bm = roaring::RoaringBitmap::new();
        bm.insert(dense_slot);
        let vec_ids = self.vec_indices_for_slots(&bm)?;
        if vec_ids.is_empty() {
            return Ok(0);
        }
        let vec_path = self.root.join("fp16_vectors.bin");
        let dir_path = self.root.join("fp16_dir.bin");
        let vf = OpenOptions::new().read(true).write(true).open(&vec_path)?;
        let df = OpenOptions::new().read(true).write(true).open(&dir_path)?;
        self.purge_epoch.fetch_add(1, Ordering::AcqRel);
        let zeros = [0_u8; FP16_VEC_BYTES];
        let zero_dir = [0_u8; FP16_DIR_ENTRY_BYTES];
        for &vi in &vec_ids {
            vf.write_all_at(&zeros, u64::from(vi) * FP16_VEC_BYTES as u64)?;
            df.write_all_at(&zero_dir, u64::from(vi) * FP16_DIR_ENTRY_BYTES as u64)?;
        }
        crate::sync_file_strict(&vf)?;
        crate::sync_file_strict(&df)?;
        self.purge_epoch.fetch_add(1, Ordering::AcqRel);
        for &vi in &vec_ids {
            let shard = (vi as usize) & (CACHE_SHARDS - 1);
            self.shards[shard].write().unwrap().remove(&vi);
            let page_id = vi / (DIR_PAGE_ENTRIES as u32);
            let dshard = (page_id as usize) & (CACHE_SHARDS - 1);
            self.dir_shards[dshard].write().unwrap().remove(&page_id);
        }
        Ok(vec_ids.len())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fp16::encode_f32_slice_to_fp16;

    #[test]
    fn coalesced_sorted_rerank_respects_cold_open_and_cache_first() {
        let tmp = std::env::temp_dir().join(format!("gbrain_fp16_coalesce_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();

        let mut entries = Vec::new();
        let mut raw = Vec::new();
        let mut q = [0.0_f32; DIM];
        q[0] = 1.0;
        for i in 0..64_u32 {
            let mut v = [0.0_f32; DIM];
            v[0] = (i as f32 + 1.0) / 64.0;
            v[1] = (1.0 - v[0] * v[0]).max(0.0).sqrt();
            raw.extend_from_slice(&encode_f32_slice_to_fp16(&v));
            entries.push(Fp16DirEntry {
                chunk_id: u64::from(i) + 1,
                dense_slot: i,
                emb_state: 0,
                vector_space_id: 1,
                flags: 0,
            });
        }
        let store = NonResidentFp16Store::build_streaming(&tmp, &entries, &raw, 64, 16).unwrap();
        drop(store);

        // Reopen cold: guarantees zero fp16_vectors.bin preads before vector queries.
        let cold = NonResidentFp16Store::open_or_empty(&tmp, 16).unwrap();
        assert_eq!(cold.pread_count(), 0);

        // Unsorted indices spanning two contiguous runs [0..8] and [32..40]: coalescing reads 2 spans, not 16!
        let mut ids: Vec<u32> = (0..8).chain(32..40).collect();
        ids.reverse();
        let s1 = cold.score_vec_indices_exact_parallel(&q, &ids, true, true, 2).unwrap();
        assert_eq!(s1.len(), 16);
        assert!(cold.pread_count() <= 2, "expected <= 2 coalesced preads, got {}", cold.pread_count());

        // Second pass hits cache-first with zero additional preads!
        let preads_after_first = cold.pread_count();
        let s2 = cold.score_vec_indices_exact_parallel(&q, &ids, true, true, 2).unwrap();
        assert_eq!(s2.len(), 16);
        assert_eq!(cold.pread_count(), preads_after_first);

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
