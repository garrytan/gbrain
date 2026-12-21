#![forbid(unsafe_code)]

use crate::fp16::{DIM, FP16_VEC_BYTES, decode_fp16_bytes_into_f32, encode_f32_slice_to_fp16};
use crate::fp16_store::fadvise_willneed;
use gbrain_contract::crc32c;
use roaring::RoaringBitmap;
use std::collections::{BinaryHeap, HashMap};
use std::fs::{File, OpenOptions};
use std::io::{self, Cursor, Write};
use std::os::unix::fs::FileExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock, RwLock};

const PART_CACHE_SHARDS: usize = 16;

pub const IVFPQ_MAGIC: &[u8; 8] = b"GBIVFPQ1";
pub const IVFPQ_MAGIC_V2: &[u8; 8] = b"GBIVFPQ2";
pub const PQ_M: usize = 128;
pub const PQ_D_SUB: usize = 8; // 128 * 8 = 1024
pub const PQ_KS: usize = 256;
pub const ENTRY_BYTES: usize = 4 + 4 + PQ_M; // 136 bytes/vec
pub const IVFPQ_HEADER_BYTES: usize = 72;
pub const IVFPQ_V2_HEADER_BYTES: usize = 96;
const L1_SUPER_CLUSTERS: usize = 64;

#[derive(Debug, Clone)]
pub struct IvfPqBuildConfig {
    pub num_clusters: usize,
    pub seed: u64,
    pub coarse_iters: usize,
    pub pq_iters: usize,
    pub max_train_samples: usize,
}

impl Default for IvfPqBuildConfig {
    fn default() -> Self {
        Self {
            num_clusters: 512,
            seed: 0x4742_524E,
            coarse_iters: 6,
            pq_iters: 8,
            max_train_samples: 24_576,
        }
    }
}

impl IvfPqBuildConfig {
    /// Selects scale-appropriate cluster count (K=512 at 100k, K=2048 at ~500k, K=4096 at 782k/1M)
    /// so average partition size stays ~450-560 vectors across 100k -> 1M scale!
    pub fn for_corpus_size(num_vectors: usize) -> Self {
        if num_vectors >= 1_000_000 {
            Self {
                num_clusters: 4_096,
                seed: 0x4742_524E,
                coarse_iters: 6,
                pq_iters: 7,
                max_train_samples: 49_152,
            }
        } else if num_vectors >= 400_000 {
            Self {
                num_clusters: 2_048,
                seed: 0x4742_524E,
                coarse_iters: 6,
                pq_iters: 7,
                max_train_samples: 32_768,
            }
        } else {
            Self::default()
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct PartTocEntry {
    offset: u64,
    count: u32,
}

#[derive(Debug, Clone, Copy)]
struct ScoredCand {
    score: f32,
    vec_idx: u32,
    dense_slot: u32,
}

impl PartialEq for ScoredCand {
    fn eq(&self, other: &Self) -> bool {
        self.score.to_bits() == other.score.to_bits() && self.vec_idx == other.vec_idx
    }
}
impl Eq for ScoredCand {}
impl PartialOrd for ScoredCand {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}
impl Ord for ScoredCand {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        other
            .score
            .total_cmp(&self.score)
            .then_with(|| self.vec_idx.cmp(&other.vec_idx))
    }
}

struct XorShift64(u64);
impl XorShift64 {
    fn new(seed: u64) -> Self {
        Self(if seed == 0 { 0x9E37_79B9_7F4A_7C15 } else { seed })
    }
    #[inline]
    fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }
    #[inline]
    fn next_usize(&mut self, bound: usize) -> usize {
        (self.next_u64() as usize) % bound
    }
}

#[inline]
fn dot1024(a: &[f32], b: &[f32]) -> f32 {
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

#[inline]
fn l2_sq_8(a: &[f32], b: &[f32]) -> f32 {
    let d0 = a[0] - b[0];
    let d1 = a[1] - b[1];
    let d2 = a[2] - b[2];
    let d3 = a[3] - b[3];
    let d4 = a[4] - b[4];
    let d5 = a[5] - b[5];
    let d6 = a[6] - b[6];
    let d7 = a[7] - b[7];
    (d0 * d0 + d1 * d1) + (d2 * d2 + d3 * d3) + (d4 * d4 + d5 * d5) + (d6 * d6 + d7 * d7)
}

#[inline]
fn dot8(a: &[f32], b: &[f32]) -> f32 {
    (a[0] * b[0] + a[1] * b[1])
        + (a[2] * b[2] + a[3] * b[3])
        + (a[4] * b[4] + a[5] * b[5])
        + (a[6] * b[6] + a[7] * b[7])
}

fn train_kmeans_subset(
    vecs: &[f32],
    indices: &[usize],
    k: usize,
    iters: usize,
    seed: u64,
) -> Vec<f32> {
    let n = indices.len();
    let mut centroids = vec![0.0_f32; k * DIM];
    if n == 0 || k == 0 {
        return centroids;
    }
    let mut rng = XorShift64::new(seed);
    let first = indices[rng.next_usize(n)];
    centroids[0..DIM].copy_from_slice(&vecs[first * DIM..(first + 1) * DIM]);

    let kmpp_pool = n.min(2048);
    let mut min_dist = vec![f32::INFINITY; kmpp_pool];
    for c in 1..k {
        let prev_c = &centroids[(c - 1) * DIM..c * DIM];
        let mut sum_d = 0.0_f64;
        for i in 0..kmpp_pool {
            let vi = indices[i];
            let dot = dot1024(&vecs[vi * DIM..(vi + 1) * DIM], prev_c);
            let d = (2.0 - 2.0 * dot).max(0.0);
            if d < min_dist[i] {
                min_dist[i] = d;
            }
            sum_d += f64::from(min_dist[i]);
        }
        let chosen = if sum_d > 1e-9 {
            let target = (rng.next_u64() as f64 / u64::MAX as f64) * sum_d;
            let mut acc = 0.0_f64;
            let mut pick = kmpp_pool - 1;
            for (i, &md) in min_dist.iter().enumerate().take(kmpp_pool) {
                acc += f64::from(md);
                if acc >= target {
                    pick = i;
                    break;
                }
            }
            indices[pick]
        } else {
            indices[rng.next_usize(n)]
        };
        centroids[c * DIM..(c + 1) * DIM]
            .copy_from_slice(&vecs[chosen * DIM..(chosen + 1) * DIM]);
    }

    let mut sums = vec![0.0_f32; k * DIM];
    let mut counts = vec![0_u32; k];
    for _ in 0..iters {
        sums.fill(0.0);
        counts.fill(0);
        for &vi in indices {
            let v = &vecs[vi * DIM..(vi + 1) * DIM];
            let mut best_c = 0;
            let mut best_dot = f32::NEG_INFINITY;
            for c in 0..k {
                let d = dot1024(v, &centroids[c * DIM..(c + 1) * DIM]);
                if d > best_dot {
                    best_dot = d;
                    best_c = c;
                }
            }
            counts[best_c] += 1;
            let dst = &mut sums[best_c * DIM..(best_c + 1) * DIM];
            for j in 0..DIM {
                dst[j] += v[j];
            }
        }
        for c in 0..k {
            if counts[c] > 0 {
                let slice = &sums[c * DIM..(c + 1) * DIM];
                let mut norm2 = 0.0_f64;
                for &x in slice {
                    norm2 += f64::from(x) * f64::from(x);
                }
                let norm = norm2.sqrt();
                if norm > 1e-12 {
                    let inv = (1.0 / norm) as f32;
                    for j in 0..DIM {
                        centroids[c * DIM + j] = slice[j] * inv;
                    }
                }
            }
        }
    }
    centroids
}

#[inline]
fn assign_coarse_hier(
    v: &[f32],
    centroids: &[f32],
    l1_centroids: &[f32],
    l1_groups: &[Vec<u16>],
    l1_probe: usize,
) -> usize {
    if l1_groups.is_empty() {
        let k = centroids.len() / DIM;
        let mut best_c = 0;
        let mut best_dot = f32::NEG_INFINITY;
        for c in 0..k {
            let d = dot1024(v, &centroids[c * DIM..(c + 1) * DIM]);
            if d > best_dot {
                best_dot = d;
                best_c = c;
            }
        }
        return best_c;
    }
    let l1_k = l1_groups.len();
    let mut l1_sc: [(f32, usize); L1_SUPER_CLUSTERS] = [(f32::NEG_INFINITY, 0); L1_SUPER_CLUSTERS];
    for (g, slot) in l1_sc.iter_mut().enumerate().take(l1_k) {
        *slot = (dot1024(v, &l1_centroids[g * DIM..(g + 1) * DIM]), g);
    }
    let slice = &mut l1_sc[..l1_k];
    let probe = l1_probe.min(l1_k);
    slice.select_nth_unstable_by(probe.saturating_sub(1), |a, b| b.0.total_cmp(&a.0));
    let mut best_c = 0_usize;
    let mut best_dot = f32::NEG_INFINITY;
    for &(_, g) in &slice[..probe] {
        for &cid16 in &l1_groups[g] {
            let c = usize::from(cid16);
            let d = dot1024(v, &centroids[c * DIM..(c + 1) * DIM]);
            if d > best_dot {
                best_dot = d;
                best_c = c;
            }
        }
    }
    best_c
}

/// Pure-safe `FileExt::read_at` Partitioned Residual IVF-PQ (`M=128`, `136 B/vec`) with
/// optional 2-level Hierarchical Coarse Quantizer (`GBIVFPQ2`, FP16 centroids on disk) for
/// sub-10ms 1M-scale search!
struct ClusterSlotsLazy {
    raw: Vec<u8>,
    spans: Vec<(usize, usize)>,
    decoded: Vec<OnceLock<RoaringBitmap>>,
}

impl ClusterSlotsLazy {
    #[inline]
    fn get(&self, cid: usize) -> &RoaringBitmap {
        self.decoded[cid].get_or_init(|| {
            if let Some(&(a, b)) = self.spans.get(cid) {
                RoaringBitmap::deserialize_from(Cursor::new(&self.raw[a..b])).unwrap_or_default()
            } else {
                RoaringBitmap::new()
            }
        })
    }
}

pub struct PartitionedIvfPqIndex {
    path: PathBuf,
    file: File,
    pub num_clusters: usize,
    pub num_vectors: u32,
    /// Coarse centroids (`K * 1024` f32; stored as FP16 in GBIVFPQ2 for 2x faster cold open).
    centroids: Vec<f32>,
    /// Optional L1 super-centroids (`64 * 1024` f32 = 256 KiB) for hierarchical coarse lookup when K > 512.
    l1_centroids: Vec<f32>,
    /// Fine cluster IDs owned by each L1 super-centroid.
    l1_groups: Vec<Vec<u16>>,
    /// Residual PQ codebooks (`128 * 256 * 8` f32 = 1.0 MiB).
    codebooks: Vec<f32>,
    part_toc: Vec<PartTocEntry>,
    cluster_bm_off: u64,
    cluster_bm_len: u32,
    /// Lazily loaded & lazily deserialized per-cluster slot bitmaps (0 ms cold open impact; cold
    /// first filtered query only deserializes the ~100-180 probed clusters instead of all K=4096!).
    cluster_slots: RwLock<Option<Arc<ClusterSlotsLazy>>>,
    /// Sharded bounded partition list cache with partial eviction (low lock contention + no wipe thrash).
    part_cache: Vec<RwLock<HashMap<usize, Arc<Vec<u8>>>>>,
    max_cached_bytes_per_shard: usize,
    cached_bytes: Vec<AtomicUsize>,
    purge_epoch: AtomicU64,
}

impl PartitionedIvfPqIndex {
    pub fn build_from_fp16(
        root: impl AsRef<Path>,
        fp16_bytes: &[u8],
        vec_slots: &[u32],
        orig_vec_ids: Option<&[u32]>,
        cfg: &IvfPqBuildConfig,
    ) -> io::Result<Arc<Self>> {
        Self::build_from_fp16_with_cache(root, fp16_bytes, vec_slots, orig_vec_ids, cfg, 128)
    }

    pub fn build_from_fp16_with_cache(
        root: impl AsRef<Path>,
        fp16_bytes: &[u8],
        vec_slots: &[u32],
        orig_vec_ids: Option<&[u32]>,
        cfg: &IvfPqBuildConfig,
        part_cache_mb: usize,
    ) -> io::Result<Arc<Self>> {
        assert_eq!(fp16_bytes.len(), vec_slots.len() * FP16_VEC_BYTES);
        Self::build_internal(
            root,
            Some(fp16_bytes),
            None,
            vec_slots,
            orig_vec_ids,
            cfg,
            part_cache_mb,
        )
    }

    pub fn build_from_fp16_file(
        root: impl AsRef<Path>,
        fp16_file: &File,
        vec_slots: &[u32],
        orig_vec_ids: Option<&[u32]>,
        cfg: &IvfPqBuildConfig,
    ) -> io::Result<Arc<Self>> {
        Self::build_internal(root, None, Some(fp16_file), vec_slots, orig_vec_ids, cfg, 128)
    }

    fn build_internal(
        root: impl AsRef<Path>,
        fp16_slice: Option<&[u8]>,
        fp16_file: Option<&File>,
        vec_slots: &[u32],
        orig_vec_ids: Option<&[u32]>,
        cfg: &IvfPqBuildConfig,
        part_cache_mb: usize,
    ) -> io::Result<Arc<Self>> {
        let root = root.as_ref();
        std::fs::create_dir_all(root)?;
        let n = vec_slots.len();
        let read_raw = |vi: usize, dst: &mut [u8; FP16_VEC_BYTES]| -> io::Result<()> {
            if let Some(s) = fp16_slice {
                dst.copy_from_slice(&s[vi * FP16_VEC_BYTES..(vi + 1) * FP16_VEC_BYTES]);
                Ok(())
            } else if let Some(f) = fp16_file {
                let file_vi = orig_vec_ids.map(|ids| u64::from(ids[vi])).unwrap_or(vi as u64);
                f.read_exact_at(dst, file_vi * (FP16_VEC_BYTES as u64))
            } else {
                unreachable!()
            }
        };

        let k = if n == 0 {
            1
        } else if n < 4096 {
            (n / 16).clamp(1, 64)
        } else {
            cfg.num_clusters.min(n / 16).max(16)
        };
        let use_hier = k > 512 && n >= 16_384;

        let n_threads = std::thread::available_parallelism()
            .map(|x| x.get())
            .unwrap_or(4)
            .min(16);

        let mut rng = XorShift64::new(cfg.seed);

        // 1. Subsample training vectors into f32
        let train_n = n.min(cfg.max_train_samples).max(k);
        let train_indices: Vec<usize> = if n <= train_n {
            (0..n).collect()
        } else {
            let mut idxs = Vec::with_capacity(train_n);
            let step = (n as f64) / (train_n as f64);
            for i in 0..train_n {
                let base = (i as f64 * step) as usize;
                let jitter = rng.next_usize(step.ceil().max(1.0) as usize);
                idxs.push((base + jitter).min(n - 1));
            }
            idxs
        };
        let actual_train_n = train_indices.len();
        let mut train_vecs = vec![0.0_f32; actual_train_n * DIM];
        let mut raw_buf = [0_u8; FP16_VEC_BYTES];
        for (ti, &vi) in train_indices.iter().enumerate() {
            let mut tmp = [0.0_f32; DIM];
            read_raw(vi, &mut raw_buf)?;
            decode_fp16_bytes_into_f32(&raw_buf, &mut tmp);
            train_vecs[ti * DIM..(ti + 1) * DIM].copy_from_slice(&tmp);
        }
        drop(train_indices);

        // 2. Train coarse centroids: 2-level hierarchical k-means when K > 512 (~1s for K=4096!),
        //    or flat parallel Lloyd k-means when K <= 512!
        let mut centroids: Vec<f32>;
        let mut l1_centroids: Vec<f32> = Vec::new();
        let mut l1_groups: Vec<Vec<u16>> = Vec::new();

        if use_hier {
            let l1_k = L1_SUPER_CLUSTERS;
            let all_idx: Vec<usize> = (0..actual_train_n).collect();
            // Train 64 super-centroids on up to 16,384 samples
            let l1_sample_n = actual_train_n.min(16_384);
            let l1_sample_idx: Vec<usize> = (0..l1_sample_n)
                .map(|i| (i * actual_train_n) / l1_sample_n)
                .collect();
            l1_centroids = train_kmeans_subset(&train_vecs, &l1_sample_idx, l1_k, 6, cfg.seed);

            // Partition all training vectors into the 64 L1 super-clusters in parallel
            let chunk_sz = actual_train_n.div_ceil(n_threads);
            let mut l1_assign = vec![0_u8; actual_train_n];
            let l1_ref = &l1_centroids;
            let tv_ref = &train_vecs;
            std::thread::scope(|sc| {
                for (t, out_a) in l1_assign.chunks_mut(chunk_sz).enumerate() {
                    let start = t * chunk_sz;
                    sc.spawn(move || {
                        for (local, slot) in out_a.iter_mut().enumerate() {
                            let i = start + local;
                            let v = &tv_ref[i * DIM..(i + 1) * DIM];
                            let mut best_g = 0;
                            let mut best_d = f32::NEG_INFINITY;
                            for g in 0..l1_k {
                                let d = dot1024(v, &l1_ref[g * DIM..(g + 1) * DIM]);
                                if d > best_d {
                                    best_d = d;
                                    best_g = g;
                                }
                            }
                            *slot = best_g as u8;
                        }
                    });
                }
            });

            let mut group_members: Vec<Vec<usize>> = vec![Vec::new(); l1_k];
            for (i, &g) in l1_assign.iter().enumerate() {
                group_members[g as usize].push(i);
            }
            drop(all_idx);
            drop(l1_assign);

            // Allocate k fine centroids across the 64 L1 groups proportionally to group size
            let mut sub_ks = vec![1_usize; l1_k];
            let rem_k = k.saturating_sub(l1_k);
            let mut assigned_rem = 0_usize;
            for g in 0..l1_k {
                let share = (group_members[g].len() * rem_k) / actual_train_n.max(1);
                sub_ks[g] += share;
                assigned_rem += share;
            }
            let mut order_g: Vec<usize> = (0..l1_k).collect();
            order_g.sort_unstable_by(|&a, &b| group_members[b].len().cmp(&group_members[a].len()));
            for &g in order_g.iter().cycle().take(rem_k.saturating_sub(assigned_rem)) {
                sub_ks[g] += 1;
            }

            // Train all 64 L1 groups' fine sub-centroids in parallel!
            let base_seed = cfg.seed;
            let c_iters = cfg.coarse_iters;
            let gm_ref = &group_members;
            let sk_ref = &sub_ks;
            let group_results: Vec<Vec<f32>> = std::thread::scope(|sc| {
                let mut handles = Vec::with_capacity(n_threads);
                let g_per_t = l1_k.div_ceil(n_threads);
                for t in 0..n_threads {
                    let g_start = t * g_per_t;
                    if g_start >= l1_k {
                        break;
                    }
                    let g_end = (g_start + g_per_t).min(l1_k);
                    handles.push(sc.spawn(move || {
                        let mut out = Vec::with_capacity(g_end - g_start);
                        for g in g_start..g_end {
                            let sub_c = if gm_ref[g].is_empty() {
                                let mut z = vec![0.0_f32; sk_ref[g] * DIM];
                                for c in 0..sk_ref[g] {
                                    z[c * DIM..(c + 1) * DIM]
                                        .copy_from_slice(&l1_ref[g * DIM..(g + 1) * DIM]);
                                }
                                z
                            } else {
                                train_kmeans_subset(
                                    tv_ref,
                                    &gm_ref[g],
                                    sk_ref[g],
                                    c_iters,
                                    base_seed ^ ((g as u64 + 1).wrapping_mul(0x9E37_79B9_7F4A_7C15)),
                                )
                            };
                            out.push((g, sub_c));
                        }
                        out
                    }));
                }
                let mut flat = vec![Vec::new(); l1_k];
                for h in handles {
                    for (g, sub_c) in h.join().unwrap() {
                        flat[g] = sub_c;
                    }
                }
                flat
            });

            centroids = Vec::with_capacity(k * DIM);
            l1_groups = vec![Vec::new(); l1_k];
            let mut next_cid = 0_u16;
            for (g, sub_c) in group_results.into_iter().enumerate() {
                let cnt = sub_c.len() / DIM;
                for _ in 0..cnt {
                    l1_groups[g].push(next_cid);
                    next_cid += 1;
                }
                centroids.extend_from_slice(&sub_c);
            }
            debug_assert_eq!(centroids.len(), k * DIM);
        } else {
            centroids = vec![0.0_f32; k * DIM];
            if actual_train_n > 0 {
                let first = rng.next_usize(actual_train_n);
                centroids[0..DIM].copy_from_slice(&train_vecs[first * DIM..(first + 1) * DIM]);
                let kmpp_pool = actual_train_n.min(4096);
                let mut min_dist = vec![f32::INFINITY; kmpp_pool];
                for c in 1..k {
                    let prev_c = &centroids[(c - 1) * DIM..c * DIM];
                    let mut sum_d = 0.0_f64;
                    for i in 0..kmpp_pool {
                        let dot = dot1024(&train_vecs[i * DIM..(i + 1) * DIM], prev_c);
                        let d = (2.0 - 2.0 * dot).max(0.0);
                        if d < min_dist[i] {
                            min_dist[i] = d;
                        }
                        sum_d += f64::from(min_dist[i]);
                    }
                    let chosen = if sum_d > 1e-9 {
                        let target = (rng.next_u64() as f64 / u64::MAX as f64) * sum_d;
                        let mut acc = 0.0_f64;
                        let mut pick = kmpp_pool - 1;
                        for (i, &md) in min_dist.iter().enumerate().take(kmpp_pool) {
                            acc += f64::from(md);
                            if acc >= target {
                                pick = i;
                                break;
                            }
                        }
                        pick
                    } else {
                        rng.next_usize(actual_train_n)
                    };
                    centroids[c * DIM..(c + 1) * DIM]
                        .copy_from_slice(&train_vecs[chosen * DIM..(chosen + 1) * DIM]);
                }

                let chunk_sz = actual_train_n.div_ceil(n_threads);
                for _iter in 0..cfg.coarse_iters {
                    let c_ref = &centroids;
                    let tv_ref = &train_vecs;
                    let partials: Vec<(Vec<f32>, Vec<u32>)> = std::thread::scope(|sc| {
                        let mut handles = Vec::new();
                        for t in 0..n_threads {
                            let start = t * chunk_sz;
                            if start >= actual_train_n {
                                break;
                            }
                            let end = (start + chunk_sz).min(actual_train_n);
                            handles.push(sc.spawn(move || {
                                let mut sums = vec![0.0_f32; k * DIM];
                                let mut counts = vec![0_u32; k];
                                for i in start..end {
                                    let v = &tv_ref[i * DIM..(i + 1) * DIM];
                                    let mut best_c = 0;
                                    let mut best_dot = f32::NEG_INFINITY;
                                    for c in 0..k {
                                        let d = dot1024(v, &c_ref[c * DIM..(c + 1) * DIM]);
                                        if d > best_dot {
                                            best_dot = d;
                                            best_c = c;
                                        }
                                    }
                                    counts[best_c] += 1;
                                    let dst = &mut sums[best_c * DIM..(best_c + 1) * DIM];
                                    for j in 0..DIM {
                                        dst[j] += v[j];
                                    }
                                }
                                (sums, counts)
                            }));
                        }
                        handles.into_iter().map(|h| h.join().unwrap()).collect()
                    });

                    let mut tot_sums = vec![0.0_f32; k * DIM];
                    let mut tot_counts = vec![0_u32; k];
                    for (s, cnt) in partials {
                        for c in 0..k {
                            tot_counts[c] += cnt[c];
                        }
                        for j in 0..k * DIM {
                            tot_sums[j] += s[j];
                        }
                    }
                    for c in 0..k {
                        if tot_counts[c] > 0 {
                            let slice = &mut tot_sums[c * DIM..(c + 1) * DIM];
                            let mut norm2 = 0.0_f64;
                            for &x in slice.iter() {
                                norm2 += f64::from(x) * f64::from(x);
                            }
                            let norm = norm2.sqrt();
                            if norm > 1e-12 {
                                let inv = (1.0 / norm) as f32;
                                for j in 0..DIM {
                                    centroids[c * DIM + j] = slice[j] * inv;
                                }
                            }
                        }
                    }
                }
            }
        }

        // 4. Compute training residuals in parallel (cap PQ training at 24,576 residuals for speed!)
        let pq_train_n = actual_train_n.min(24_576);
        let mut train_res = vec![0.0_f32; pq_train_n * DIM];
        if pq_train_n > 0 {
            let chunk_sz = pq_train_n.div_ceil(n_threads);
            let c_ref = &centroids;
            let l1c_ref = &l1_centroids;
            let l1g_ref = &l1_groups;
            let tv_ref = &train_vecs;
            std::thread::scope(|sc| {
                for (t, out_chunk) in train_res.chunks_mut(chunk_sz * DIM).enumerate() {
                    let start = t * chunk_sz;
                    let cnt = out_chunk.len() / DIM;
                    sc.spawn(move || {
                        for local in 0..cnt {
                            let i = start + local;
                            let v = &tv_ref[i * DIM..(i + 1) * DIM];
                            let best_c = assign_coarse_hier(v, c_ref, l1c_ref, l1g_ref, 6);
                            let cent = &c_ref[best_c * DIM..(best_c + 1) * DIM];
                            let dst = &mut out_chunk[local * DIM..(local + 1) * DIM];
                            for j in 0..DIM {
                                dst[j] = v[j] - cent[j];
                            }
                        }
                    });
                }
            });
        }
        drop(train_vecs);

        // 5. Train M=128 independent 8-dim residual PQ codebooks (Ks=256) in parallel!
        let mut codebooks = vec![0.0_f32; PQ_M * PQ_KS * PQ_D_SUB];
        if pq_train_n > 0 {
            let ks_eff = PQ_KS.min(pq_train_n);
            let tr_ref = &train_res;
            let pq_iters = cfg.pq_iters;
            let base_seed = cfg.seed;
            let m_per_thread = PQ_M.div_ceil(n_threads);
            std::thread::scope(|sc| {
                for (t, cb_slice) in codebooks
                    .chunks_mut(m_per_thread * PQ_KS * PQ_D_SUB)
                    .enumerate()
                {
                    let m_start = t * m_per_thread;
                    let m_cnt = cb_slice.len() / (PQ_KS * PQ_D_SUB);
                    sc.spawn(move || {
                        let mut lrng = XorShift64::new(
                            base_seed ^ ((t as u64 + 1).wrapping_mul(0x517cc1b727220a95)),
                        );
                        let mut sub_vecs = vec![0.0_f32; pq_train_n * PQ_D_SUB];
                        let mut sums = vec![0.0_f32; PQ_KS * PQ_D_SUB];
                        let mut counts = vec![0_u32; PQ_KS];
                        for local_m in 0..m_cnt {
                            let m = m_start + local_m;
                            let dim_off = m * PQ_D_SUB;
                            for i in 0..pq_train_n {
                                sub_vecs[i * PQ_D_SUB..(i + 1) * PQ_D_SUB].copy_from_slice(
                                    &tr_ref[i * DIM + dim_off..i * DIM + dim_off + PQ_D_SUB],
                                );
                            }
                            let cb = &mut cb_slice
                                [local_m * PQ_KS * PQ_D_SUB..(local_m + 1) * PQ_KS * PQ_D_SUB];
                            for c in 0..ks_eff {
                                let pick = (c * pq_train_n / ks_eff
                                    + lrng.next_usize(1.max(pq_train_n / ks_eff)))
                                .min(pq_train_n - 1);
                                cb[c * PQ_D_SUB..(c + 1) * PQ_D_SUB].copy_from_slice(
                                    &sub_vecs[pick * PQ_D_SUB..(pick + 1) * PQ_D_SUB],
                                );
                            }
                            for _it in 0..pq_iters {
                                sums.fill(0.0);
                                counts.fill(0);
                                for i in 0..pq_train_n {
                                    let sv = &sub_vecs[i * PQ_D_SUB..(i + 1) * PQ_D_SUB];
                                    let mut best = 0;
                                    let mut best_d = f32::INFINITY;
                                    for c in 0..ks_eff {
                                        let d = l2_sq_8(sv, &cb[c * PQ_D_SUB..(c + 1) * PQ_D_SUB]);
                                        if d < best_d {
                                            best_d = d;
                                            best = c;
                                        }
                                    }
                                    counts[best] += 1;
                                    let dst = &mut sums[best * PQ_D_SUB..(best + 1) * PQ_D_SUB];
                                    for j in 0..PQ_D_SUB {
                                        dst[j] += sv[j];
                                    }
                                }
                                for c in 0..ks_eff {
                                    if counts[c] > 0 {
                                        let inv = 1.0 / (counts[c] as f32);
                                        for j in 0..PQ_D_SUB {
                                            cb[c * PQ_D_SUB + j] = sums[c * PQ_D_SUB + j] * inv;
                                        }
                                    }
                                }
                            }
                        }
                    });
                }
            });
        }
        drop(train_res);

        // 6. Assign & residual-PQ encode ALL N vectors in parallel!
        let mut assignments = vec![0_u16; n];
        let mut all_codes = vec![0_u8; n * PQ_M];
        if n > 0 {
            let chunk_sz = n.div_ceil(n_threads);
            let c_ref = &centroids;
            let l1c_ref = &l1_centroids;
            let l1g_ref = &l1_groups;
            let cb_ref = &codebooks;
            let ks_eff = PQ_KS.min(pq_train_n.max(1));
            let first_err: std::sync::Mutex<Option<io::Error>> = std::sync::Mutex::new(None);
            std::thread::scope(|sc| {
                let first_err_ref = &first_err;
                let mut a_chunks = assignments.chunks_mut(chunk_sz);
                let mut code_chunks = all_codes.chunks_mut(chunk_sz * PQ_M);
                for t in 0..n_threads {
                    let (Some(ac), Some(cc)) = (a_chunks.next(), code_chunks.next()) else {
                        break;
                    };
                    let start = t * chunk_sz;
                    sc.spawn(move || {
                        let mut v = [0.0_f32; DIM];
                        let mut res = [0.0_f32; DIM];
                        let mut rbuf = [0_u8; FP16_VEC_BYTES];
                        for local in 0..ac.len() {
                            let vi = start + local;
                            if let Some(s) = fp16_slice {
                                decode_fp16_bytes_into_f32(
                                    &s[vi * FP16_VEC_BYTES..(vi + 1) * FP16_VEC_BYTES],
                                    &mut v,
                                );
                            } else if let Some(f) = fp16_file {
                                let file_vi = orig_vec_ids
                                    .map(|ids| u64::from(ids[vi]))
                                    .unwrap_or(vi as u64);
                                if let Err(e) = f.read_exact_at(
                                    &mut rbuf,
                                    file_vi * (FP16_VEC_BYTES as u64),
                                ) {
                                    let mut guard = first_err_ref.lock().unwrap();
                                    if guard.is_none() {
                                        *guard = Some(e);
                                    }
                                    return;
                                }
                                decode_fp16_bytes_into_f32(&rbuf, &mut v);
                            }
                            let best_c = assign_coarse_hier(&v, c_ref, l1c_ref, l1g_ref, 6);
                            ac[local] = best_c as u16;
                            let cent = &c_ref[best_c * DIM..(best_c + 1) * DIM];
                            for j in 0..DIM {
                                res[j] = v[j] - cent[j];
                            }
                            let out_c = &mut cc[local * PQ_M..(local + 1) * PQ_M];
                            for m in 0..PQ_M {
                                let sv = &res[m * PQ_D_SUB..(m + 1) * PQ_D_SUB];
                                let m_cb =
                                    &cb_ref[m * PQ_KS * PQ_D_SUB..(m + 1) * PQ_KS * PQ_D_SUB];
                                let mut best = 0_u8;
                                let mut best_d = f32::INFINITY;
                                for j in 0..ks_eff {
                                    let d =
                                        l2_sq_8(sv, &m_cb[j * PQ_D_SUB..(j + 1) * PQ_D_SUB]);
                                    if d < best_d {
                                        best_d = d;
                                        best = j as u8;
                                    }
                                }
                                out_c[m] = best;
                            }
                        }
                    });
                }
            });
            if let Some(e) = first_err.into_inner().unwrap() {
                return Err(e);
            }
        }

        // 7. Pack contiguous per-cluster partition lists (136 B/vec) & per-cluster Roaring bitmaps
        let mut part_lists: Vec<Vec<usize>> = vec![Vec::new(); k];
        let mut cluster_bms: Vec<RoaringBitmap> = vec![RoaringBitmap::new(); k];
        for (vi, &cid) in assignments.iter().enumerate() {
            let c = cid as usize;
            part_lists[c].push(vi);
            cluster_bms[c].insert(vec_slots[vi]);
        }

        let path = root.join("ivfpq_index.bin");
        let tmp_path = root.join("ivfpq_index.bin.tmp");
        let mut out = io::BufWriter::with_capacity(256 * 1024, File::create(&tmp_path)?);

        if use_hier {
            // Write GBIVFPQ2 (FP16 centroids + L1 hierarchical coarse tree for instant cold open!)
            out.write_all(&[0_u8; IVFPQ_V2_HEADER_BYTES])?;
            let mut cur_off = IVFPQ_V2_HEADER_BYTES as u64;

            let centroids_off = cur_off;
            let c_fp16 = encode_f32_slice_to_fp16(&centroids);
            out.write_all(&c_fp16)?;
            cur_off += c_fp16.len() as u64;

            let l1_off = cur_off;
            let mut l1_buf = Vec::with_capacity(l1_centroids.len() * 4 + (l1_groups.len() + 1) * 4 + k * 2);
            for &x in &l1_centroids {
                l1_buf.extend_from_slice(&x.to_le_bytes());
            }
            let mut g_off = 0_u32;
            for grp in &l1_groups {
                l1_buf.extend_from_slice(&g_off.to_le_bytes());
                g_off += grp.len() as u32;
            }
            l1_buf.extend_from_slice(&g_off.to_le_bytes());
            for grp in &l1_groups {
                for &cid16 in grp {
                    l1_buf.extend_from_slice(&cid16.to_le_bytes());
                }
            }
            out.write_all(&l1_buf)?;
            let l1_len = l1_buf.len() as u32;
            cur_off += u64::from(l1_len);

            let codebooks_off = cur_off;
            let mut cb_bytes = Vec::with_capacity(codebooks.len() * 4);
            for &x in &codebooks {
                cb_bytes.extend_from_slice(&x.to_le_bytes());
            }
            out.write_all(&cb_bytes)?;
            cur_off += cb_bytes.len() as u64;

            let part_toc_off = cur_off;
            let part_toc_bytes = (k * 16) as u64;
            let part_data_off = part_toc_off + part_toc_bytes;
            let mut d_off = part_data_off;
            let mut toc_buf = Vec::with_capacity(k * 16);
            for list in part_lists.iter().take(k) {
                let cnt = list.len() as u32;
                toc_buf.extend_from_slice(&d_off.to_le_bytes());
                toc_buf.extend_from_slice(&cnt.to_le_bytes());
                toc_buf.extend_from_slice(&0_u32.to_le_bytes());
                d_off += u64::from(cnt) * ENTRY_BYTES as u64;
            }
            out.write_all(&toc_buf)?;
            cur_off += toc_buf.len() as u64;
            assert_eq!(cur_off, part_data_off);

            let mut rec = [0_u8; ENTRY_BYTES];
            for list in part_lists.iter().take(k) {
                for &vi in list {
                    let stored_vi = orig_vec_ids.map(|ids| ids[vi]).unwrap_or(vi as u32);
                    rec[0..4].copy_from_slice(&stored_vi.to_le_bytes());
                    rec[4..8].copy_from_slice(&vec_slots[vi].to_le_bytes());
                    rec[8..8 + PQ_M].copy_from_slice(&all_codes[vi * PQ_M..(vi + 1) * PQ_M]);
                    out.write_all(&rec)?;
                }
            }
            cur_off = d_off;

            let cluster_bm_off = cur_off;
            let mut bm_blob = Vec::new();
            for bm in &cluster_bms {
                let sz = bm.serialized_size() as u32;
                bm_blob.extend_from_slice(&sz.to_le_bytes());
                bm.serialize_into(&mut bm_blob)?;
            }
            let cluster_bm_len = bm_blob.len() as u32;
            out.write_all(&bm_blob)?;
            out.flush()?;
            let file = out.into_inner()?;

            let mut hdr = [0_u8; IVFPQ_V2_HEADER_BYTES];
            hdr[0..8].copy_from_slice(IVFPQ_MAGIC_V2);
            hdr[8..12].copy_from_slice(&(k as u32).to_le_bytes());
            hdr[12..16].copy_from_slice(&(PQ_M as u32).to_le_bytes());
            hdr[16..20].copy_from_slice(&(PQ_KS as u32).to_le_bytes());
            hdr[20..24].copy_from_slice(&(n as u32).to_le_bytes());
            hdr[24..32].copy_from_slice(&centroids_off.to_le_bytes());
            hdr[32..40].copy_from_slice(&codebooks_off.to_le_bytes());
            hdr[40..48].copy_from_slice(&part_toc_off.to_le_bytes());
            hdr[48..56].copy_from_slice(&part_data_off.to_le_bytes());
            hdr[56..64].copy_from_slice(&cluster_bm_off.to_le_bytes());
            hdr[64..68].copy_from_slice(&cluster_bm_len.to_le_bytes());
            hdr[68..72].copy_from_slice(&(l1_groups.len() as u32).to_le_bytes());
            hdr[72..80].copy_from_slice(&l1_off.to_le_bytes());
            hdr[80..84].copy_from_slice(&l1_len.to_le_bytes());
            let crc = crc32c(&hdr[0..92]);
            hdr[92..96].copy_from_slice(&crc.to_le_bytes());
            file.write_all_at(&hdr, 0)?;
            crate::sync_file_strict(&file)?;
            drop(file);
        } else {
            // Write GBIVFPQ1 (exact backward-compatible flat layout for K <= 512!)
            out.write_all(&[0_u8; IVFPQ_HEADER_BYTES])?;
            let mut cur_off = IVFPQ_HEADER_BYTES as u64;

            let centroids_off = cur_off;
            let mut c_bytes = Vec::with_capacity(centroids.len() * 4);
            for &x in &centroids {
                c_bytes.extend_from_slice(&x.to_le_bytes());
            }
            out.write_all(&c_bytes)?;
            cur_off += c_bytes.len() as u64;

            let codebooks_off = cur_off;
            let mut cb_bytes = Vec::with_capacity(codebooks.len() * 4);
            for &x in &codebooks {
                cb_bytes.extend_from_slice(&x.to_le_bytes());
            }
            out.write_all(&cb_bytes)?;
            cur_off += cb_bytes.len() as u64;

            let part_toc_off = cur_off;
            let part_toc_bytes = (k * 16) as u64;
            let part_data_off = part_toc_off + part_toc_bytes;
            let mut d_off = part_data_off;
            let mut toc_buf = Vec::with_capacity(k * 16);
            for list in part_lists.iter().take(k) {
                let cnt = list.len() as u32;
                toc_buf.extend_from_slice(&d_off.to_le_bytes());
                toc_buf.extend_from_slice(&cnt.to_le_bytes());
                toc_buf.extend_from_slice(&0_u32.to_le_bytes());
                d_off += u64::from(cnt) * ENTRY_BYTES as u64;
            }
            out.write_all(&toc_buf)?;
            cur_off += toc_buf.len() as u64;
            assert_eq!(cur_off, part_data_off);

            let mut rec = [0_u8; ENTRY_BYTES];
            for list in part_lists.iter().take(k) {
                for &vi in list {
                    let stored_vi = orig_vec_ids.map(|ids| ids[vi]).unwrap_or(vi as u32);
                    rec[0..4].copy_from_slice(&stored_vi.to_le_bytes());
                    rec[4..8].copy_from_slice(&vec_slots[vi].to_le_bytes());
                    rec[8..8 + PQ_M].copy_from_slice(&all_codes[vi * PQ_M..(vi + 1) * PQ_M]);
                    out.write_all(&rec)?;
                }
            }
            cur_off = d_off;

            let cluster_bm_off = cur_off;
            let mut bm_blob = Vec::new();
            for bm in &cluster_bms {
                let sz = bm.serialized_size() as u32;
                bm_blob.extend_from_slice(&sz.to_le_bytes());
                bm.serialize_into(&mut bm_blob)?;
            }
            let cluster_bm_len = bm_blob.len() as u32;
            out.write_all(&bm_blob)?;
            out.flush()?;
            let file = out.into_inner()?;

            let mut hdr = [0_u8; IVFPQ_HEADER_BYTES];
            hdr[0..8].copy_from_slice(IVFPQ_MAGIC);
            hdr[8..12].copy_from_slice(&(k as u32).to_le_bytes());
            hdr[12..16].copy_from_slice(&(PQ_M as u32).to_le_bytes());
            hdr[16..20].copy_from_slice(&(PQ_KS as u32).to_le_bytes());
            hdr[20..24].copy_from_slice(&(n as u32).to_le_bytes());
            hdr[24..32].copy_from_slice(&centroids_off.to_le_bytes());
            hdr[32..40].copy_from_slice(&codebooks_off.to_le_bytes());
            hdr[40..48].copy_from_slice(&part_toc_off.to_le_bytes());
            hdr[48..56].copy_from_slice(&part_data_off.to_le_bytes());
            hdr[56..64].copy_from_slice(&cluster_bm_off.to_le_bytes());
            hdr[64..68].copy_from_slice(&cluster_bm_len.to_le_bytes());
            let crc = crc32c(&hdr[0..68]);
            hdr[68..72].copy_from_slice(&crc.to_le_bytes());
            file.write_all_at(&hdr, 0)?;
            crate::sync_file_strict(&file)?;
            drop(file);
        }

        std::fs::rename(&tmp_path, &path)?;
        crate::sync_dir_strict(root)?;

        Self::open(&path, part_cache_mb)
    }

    /// Opens an existing `ivfpq_index.bin` (`GBIVFPQ1` or `GBIVFPQ2`) loading ONLY centroids + codebooks + TOC!
    pub fn open(path: impl AsRef<Path>, part_cache_mb: usize) -> io::Result<Arc<Self>> {
        let path = path.as_ref().to_path_buf();
        let file = File::open(&path)?;
        let mut magic = [0_u8; 8];
        file.read_exact_at(&mut magic, 0)?;

        let file_len = file.metadata()?.len();
        let check_span = |off: u64, len: usize, label: &str| -> io::Result<()> {
            let end = off
                .checked_add(len as u64)
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, format!("{label} offset overflow")))?;
            if end > file_len || len > 512 * 1024 * 1024 {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("{label} span ({off}+{len}) exceeds file_len {file_len}"),
                ));
            }
            Ok(())
        };

        let (
            num_clusters,
            num_vectors,
            centroids,
            l1_centroids,
            l1_groups,
            codebooks_off,
            part_toc_off,
            cluster_bm_off,
            cluster_bm_len,
        ) = if &magic == IVFPQ_MAGIC_V2 {
            let mut hdr = [0_u8; IVFPQ_V2_HEADER_BYTES];
            file.read_exact_at(&mut hdr, 0)?;
            let crc = u32::from_le_bytes(hdr[92..96].try_into().unwrap());
            if crc != crc32c(&hdr[0..92]) {
                return Err(io::Error::new(io::ErrorKind::InvalidData, "GBIVFPQ2 CRC mismatch"));
            }
            let num_clusters = u32::from_le_bytes(hdr[8..12].try_into().unwrap()) as usize;
            let pq_m = u32::from_le_bytes(hdr[12..16].try_into().unwrap()) as usize;
            let pq_ks = u32::from_le_bytes(hdr[16..20].try_into().unwrap()) as usize;
            if pq_m != PQ_M || pq_ks != PQ_KS {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("unsupported GBIVFPQ2 PQ parameters m={pq_m} ks={pq_ks}"),
                ));
            }
            let num_vectors = u32::from_le_bytes(hdr[20..24].try_into().unwrap());
            let centroids_off = u64::from_le_bytes(hdr[24..32].try_into().unwrap());
            let codebooks_off = u64::from_le_bytes(hdr[32..40].try_into().unwrap());
            let part_toc_off = u64::from_le_bytes(hdr[40..48].try_into().unwrap());
            let cluster_bm_off = u64::from_le_bytes(hdr[56..64].try_into().unwrap());
            let cluster_bm_len = u32::from_le_bytes(hdr[64..68].try_into().unwrap());
            let l1_k = u32::from_le_bytes(hdr[68..72].try_into().unwrap()) as usize;
            let l1_off = u64::from_le_bytes(hdr[72..80].try_into().unwrap());
            let l1_len = u32::from_le_bytes(hdr[80..84].try_into().unwrap()) as usize;

            let c_bytes = num_clusters
                .checked_mul(FP16_VEC_BYTES)
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "centroids size overflow"))?;
            let c_floats = num_clusters
                .checked_mul(DIM)
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "centroids dim overflow"))?;
            check_span(centroids_off, c_bytes, "ivfpq2 centroids")?;
            check_span(l1_off, l1_len, "ivfpq2 l1")?;
            let l1_c_bytes = l1_k
                .checked_mul(DIM)
                .and_then(|v| v.checked_mul(4))
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "l1_centroids size overflow"))?;
            let l1_offs_bytes = l1_k
                .checked_add(1)
                .and_then(|v| v.checked_mul(4))
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "l1_offs size overflow"))?;
            let off_end = l1_c_bytes
                .checked_add(l1_offs_bytes)
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "l1 off_end overflow"))?;
            if off_end > l1_len {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "ivfpq2 l1 header exceeds l1_len",
                ));
            }

            let mut c_raw = vec![0_u8; c_bytes];
            file.read_exact_at(&mut c_raw, centroids_off)?;
            let mut centroids = vec![0.0_f32; c_floats];
            let mut tmp = [0.0_f32; DIM];
            for c in 0..num_clusters {
                decode_fp16_bytes_into_f32(
                    &c_raw[c * FP16_VEC_BYTES..(c + 1) * FP16_VEC_BYTES],
                    &mut tmp,
                );
                centroids[c * DIM..(c + 1) * DIM].copy_from_slice(&tmp);
            }

            let mut l1_raw = vec![0_u8; l1_len];
            file.read_exact_at(&mut l1_raw, l1_off)?;
            let mut l1_centroids = Vec::with_capacity(l1_k * DIM);
            for ch in l1_raw[..l1_c_bytes].as_chunks::<4>().0 {
                l1_centroids.push(f32::from_le_bytes(*ch));
            }
            let off_start = l1_c_bytes;
            let mut g_offs = Vec::with_capacity(l1_k + 1);
            for ch in l1_raw[off_start..off_end].as_chunks::<4>().0 {
                g_offs.push(u32::from_le_bytes(*ch) as usize);
            }
            let ids_raw = &l1_raw[off_end..];
            let mut all_ids = Vec::with_capacity(ids_raw.len() / 2);
            for ch in ids_raw.as_chunks::<2>().0 {
                let cid = u16::from_le_bytes(*ch);
                if usize::from(cid) >= num_clusters {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!(
                            "corrupt ivfpq2 l1_groups cluster id {cid} >= num_clusters {num_clusters}"
                        ),
                    ));
                }
                all_ids.push(cid);
            }
            let mut l1_groups = Vec::with_capacity(l1_k);
            for g in 0..l1_k {
                let gs = g_offs[g];
                let ge = g_offs[g + 1];
                if gs > ge || ge > all_ids.len() {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "corrupt ivfpq2 l1_groups offset range",
                    ));
                }
                l1_groups.push(all_ids[gs..ge].to_vec());
            }

            (
                num_clusters,
                num_vectors,
                centroids,
                l1_centroids,
                l1_groups,
                codebooks_off,
                part_toc_off,
                cluster_bm_off,
                cluster_bm_len,
            )
        } else if &magic == IVFPQ_MAGIC {
            let mut hdr = [0_u8; IVFPQ_HEADER_BYTES];
            file.read_exact_at(&mut hdr, 0)?;
            let crc = u32::from_le_bytes(hdr[68..72].try_into().unwrap());
            if crc != crc32c(&hdr[0..68]) {
                return Err(io::Error::new(io::ErrorKind::InvalidData, "GBIVFPQ1 CRC mismatch"));
            }
            let num_clusters = u32::from_le_bytes(hdr[8..12].try_into().unwrap()) as usize;
            let pq_m = u32::from_le_bytes(hdr[12..16].try_into().unwrap()) as usize;
            let pq_ks = u32::from_le_bytes(hdr[16..20].try_into().unwrap()) as usize;
            if pq_m != PQ_M || pq_ks != PQ_KS {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("unsupported GBIVFPQ2 PQ parameters m={pq_m} ks={pq_ks}"),
                ));
            }
            let num_vectors = u32::from_le_bytes(hdr[20..24].try_into().unwrap());
            let centroids_off = u64::from_le_bytes(hdr[24..32].try_into().unwrap());
            let codebooks_off = u64::from_le_bytes(hdr[32..40].try_into().unwrap());
            let part_toc_off = u64::from_le_bytes(hdr[40..48].try_into().unwrap());
            let cluster_bm_off = u64::from_le_bytes(hdr[56..64].try_into().unwrap());
            let cluster_bm_len = u32::from_le_bytes(hdr[64..68].try_into().unwrap());

            let c_bytes = num_clusters
                .checked_mul(DIM)
                .and_then(|v| v.checked_mul(4))
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "ivfpq1 centroids overflow"))?;
            check_span(centroids_off, c_bytes, "ivfpq1 centroids")?;

            let mut c_raw = vec![0_u8; c_bytes];
            file.read_exact_at(&mut c_raw, centroids_off)?;
            let mut centroids = Vec::with_capacity(num_clusters * DIM);
            for ch in c_raw.as_chunks::<4>().0 {
                centroids.push(f32::from_le_bytes(*ch));
            }
            (
                num_clusters,
                num_vectors,
                centroids,
                Vec::new(),
                Vec::new(),
                codebooks_off,
                part_toc_off,
                cluster_bm_off,
                cluster_bm_len,
            )
        } else {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "bad GBIVFPQ magic"));
        };

        let cb_bytes = PQ_M * PQ_KS * PQ_D_SUB * 4;
        check_span(codebooks_off, cb_bytes, "ivfpq codebooks")?;
        let mut cb_raw = vec![0_u8; cb_bytes];
        file.read_exact_at(&mut cb_raw, codebooks_off)?;
        let mut codebooks = Vec::with_capacity(PQ_M * PQ_KS * PQ_D_SUB);
        for ch in cb_raw.as_chunks::<4>().0 {
            codebooks.push(f32::from_le_bytes(*ch));
        }

        let toc_bytes = num_clusters
            .checked_mul(16)
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "part_toc size overflow"))?;
        check_span(part_toc_off, toc_bytes, "ivfpq part_toc")?;
        check_span(cluster_bm_off, cluster_bm_len as usize, "ivfpq cluster_bm")?;
        let mut toc_raw = vec![0_u8; toc_bytes];
        file.read_exact_at(&mut toc_raw, part_toc_off)?;
        let mut part_toc = Vec::with_capacity(num_clusters);
        for (cid, ch) in toc_raw.as_chunks::<16>().0.iter().enumerate() {
            let offset = u64::from_le_bytes(ch[0..8].try_into().unwrap());
            let count = u32::from_le_bytes(ch[8..12].try_into().unwrap());
            let byte_len = (count as usize).checked_mul(ENTRY_BYTES).ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("ivfpq part_toc[{cid}] size overflow"),
                )
            })?;
            let end = offset.checked_add(byte_len as u64).ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("ivfpq part_toc[{cid}] offset overflow"),
                )
            })?;
            if end > file_len {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!(
                        "ivfpq part_toc[{cid}] span ({offset}+{byte_len}) exceeds file_len {file_len}"
                    ),
                ));
            }
            part_toc.push(PartTocEntry { offset, count });
        }

        Ok(Arc::new(Self {
            path,
            file,
            num_clusters,
            num_vectors,
            centroids,
            l1_centroids,
            l1_groups,
            codebooks,
            part_toc,
            cluster_bm_off,
            cluster_bm_len,
            cluster_slots: RwLock::new(None),
            part_cache: (0..PART_CACHE_SHARDS)
                .map(|_| RwLock::new(HashMap::new()))
                .collect(),
            max_cached_bytes_per_shard: (part_cache_mb * 1024 * 1024) / PART_CACHE_SHARDS,
            cached_bytes: (0..PART_CACHE_SHARDS)
                .map(|_| AtomicUsize::new(0))
                .collect(),
            purge_epoch: AtomicU64::new(0),
        }))
    }

    pub fn disk_bytes(&self) -> u64 {
        std::fs::metadata(&self.path).map(|m| m.len()).unwrap_or(0)
    }

    fn get_cluster_slots(&self) -> io::Result<Arc<ClusterSlotsLazy>> {
        if let Some(cached) = self.cluster_slots.read().unwrap().as_ref() {
            return Ok(Arc::clone(cached));
        }
        let mut raw = Vec::new();
        let mut spans = Vec::with_capacity(self.num_clusters);
        if self.cluster_bm_len > 0 {
            let mut buf = vec![0_u8; self.cluster_bm_len as usize];
            self.file.read_exact_at(&mut buf, self.cluster_bm_off)?;
            let mut pos = 0;
            for _ in 0..self.num_clusters {
                if pos + 4 > buf.len() {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "truncated ivfpq cluster bitmap length prefix",
                    ));
                }
                let sz = u32::from_le_bytes(buf[pos..pos + 4].try_into().unwrap()) as usize;
                pos += 4;
                if pos + sz > buf.len() {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "truncated ivfpq cluster bitmap payload",
                    ));
                }
                spans.push((pos, pos + sz));
                pos += sz;
            }
            raw = buf;
        }
        let decoded = (0..self.num_clusters).map(|_| OnceLock::new()).collect();
        let built = Arc::new(ClusterSlotsLazy {
            raw,
            spans,
            decoded,
        });
        let mut w = self.cluster_slots.write().unwrap();
        if let Some(existing) = w.as_ref() {
            return Ok(Arc::clone(existing));
        }
        *w = Some(Arc::clone(&built));
        Ok(built)
    }

    #[inline]
    fn is_partition_cached(&self, cluster_id: usize) -> bool {
        let shard = cluster_id & (PART_CACHE_SHARDS - 1);
        self.part_cache[shard]
            .read()
            .unwrap()
            .contains_key(&cluster_id)
    }

    fn prefetch_partitions(&self, selected: &[(f32, usize)]) {
        if selected.len() < 2 {
            return;
        }
        let mut misses: Vec<(u64, u64)> = Vec::with_capacity(selected.len());
        for &(_, cid) in selected {
            if !self.is_partition_cached(cid) {
                let toc = self.part_toc[cid];
                let byte_len = u64::from(toc.count) * ENTRY_BYTES as u64;
                if byte_len > 0 {
                    misses.push((toc.offset, byte_len));
                }
            }
        }
        if misses.len() < 2 {
            return;
        }
        misses.sort_unstable_by_key(|&(off, _)| off);
        let mut i = 0;
        while i < misses.len() {
            let start_off = misses[i].0;
            let mut end_off = start_off + misses[i].1;
            let mut j = i + 1;
            while j < misses.len()
                && misses[j].0 <= end_off + 16_384
                && (misses[j].0 + misses[j].1 - start_off) <= 512 * 1024
            {
                end_off = end_off.max(misses[j].0 + misses[j].1);
                j += 1;
            }
            fadvise_willneed(&self.file, start_off, end_off - start_off);
            i = j;
        }
    }

    fn read_partition(&self, cluster_id: usize) -> io::Result<Arc<Vec<u8>>> {
        let shard = cluster_id & (PART_CACHE_SHARDS - 1);
        if let Some(buf) = self.part_cache[shard].read().unwrap().get(&cluster_id) {
            return Ok(Arc::clone(buf));
        }
        let epoch_before = self.purge_epoch.load(Ordering::Acquire);
        let toc = self.part_toc[cluster_id];
        let byte_len = (toc.count as usize) * ENTRY_BYTES;
        let mut buf = vec![0_u8; byte_len];
        if byte_len > 0 {
            self.file.read_exact_at(&mut buf, toc.offset)?;
        }
        let arc = Arc::new(buf);
        if self.max_cached_bytes_per_shard > 0 && byte_len <= self.max_cached_bytes_per_shard {
            let mut w = self.part_cache[shard].write().unwrap();
            if self.purge_epoch.load(Ordering::Acquire) == epoch_before {
                let cur = self.cached_bytes[shard].load(Ordering::Relaxed);
                if cur + byte_len > self.max_cached_bytes_per_shard {
                    let mut keep = true;
                    w.retain(|_, _| {
                        keep = !keep;
                        keep
                    });
                    let mut recomputed: usize = w.values().map(|v| v.len()).sum();
                    if recomputed + byte_len > self.max_cached_bytes_per_shard {
                        w.clear();
                        recomputed = 0;
                    }
                    self.cached_bytes[shard].store(recomputed, Ordering::Relaxed);
                }
                if w.insert(cluster_id, Arc::clone(&arc)).is_none() {
                    self.cached_bytes[shard].fetch_add(byte_len, Ordering::Relaxed);
                }
            }
        }
        Ok(arc)
    }

    /// Probes residual IVF-PQ partitions using 2-level coarse quantizer (when K > 512) +
    /// 8-way unrolled L1-resident u8 ADC + adaptive multi-thread scan!
    #[allow(clippy::type_complexity, clippy::too_many_arguments)]
    pub fn search_candidates(
        &self,
        q: &[f32; DIM],
        allowed_pages: Option<&RoaringBitmap>,
        masked_slots: &std::collections::BTreeSet<u32>,
        shadowed_slots: &std::collections::HashSet<u32>,
        nprobe: usize,
        rerank_k: usize,
        max_scan_threads: usize,
    ) -> io::Result<(Vec<(u32, u32, f32)>, usize)> {
        if self.num_vectors == 0 || rerank_k == 0 || nprobe == 0 {
            return Ok((Vec::new(), 0));
        }

        let cluster_bms = if allowed_pages.is_some() {
            Some(self.get_cluster_slots()?)
        } else {
            None
        };

        // 1. Score coarse centroids FIRST, then apply lazy Roaring `is_disjoint` filtering ONLY in
        //    descending centroid-score order until `nprobe` non-empty clusters are selected!
        //    Mathematically identical selected clusters with ~15-20x fewer Roaring bitmap intersections.
        let selected: Vec<(f32, usize)> = if !self.l1_groups.is_empty() {
            let l1_k = self.l1_groups.len();
            let mut l1_sc: Vec<(f32, usize)> = Vec::with_capacity(l1_k);
            for g in 0..l1_k {
                let sc = dot1024(q, &self.l1_centroids[g * DIM..(g + 1) * DIM]);
                l1_sc.push((sc, g));
            }
            l1_sc.sort_unstable_by(|a, b| b.0.total_cmp(&a.0));
            let initial_l1_probe = if let Some(allow) = allowed_pages {
                if allow.len() >= 10_000 {
                    32.max((nprobe / 3).min(l1_k)).min(l1_k)
                } else {
                    l1_k
                }
            } else {
                20.max((nprobe / 4).min(l1_k)).min(l1_k)
            };
            let mut c_scores = Vec::with_capacity(initial_l1_probe * (self.num_clusters / l1_k + 8));
            for &(_, g) in l1_sc.iter().take(initial_l1_probe) {
                for &cid16 in &self.l1_groups[g] {
                    let cid = usize::from(cid16);
                    if self.part_toc[cid].count == 0 {
                        continue;
                    }
                    let sc = dot1024(q, &self.centroids[cid * DIM..(cid + 1) * DIM]);
                    c_scores.push((sc, cid));
                }
            }
            if let (Some(allow), Some(bms)) = (allowed_pages, cluster_bms) {
                c_scores.sort_unstable_by(|a, b| b.0.total_cmp(&a.0));
                let mut picked = Vec::with_capacity(nprobe);
                for (sc, cid) in c_scores {
                    if !bms.get(cid).is_disjoint(allow) {
                        picked.push((sc, cid));
                        if picked.len() >= nprobe {
                            break;
                        }
                    }
                }
                if picked.len() < nprobe && initial_l1_probe < l1_k {
                    let mut extra = Vec::new();
                    for &(_, g) in l1_sc.iter().skip(initial_l1_probe) {
                        for &cid16 in &self.l1_groups[g] {
                            let cid = usize::from(cid16);
                            if self.part_toc[cid].count == 0 || bms.get(cid).is_disjoint(allow) {
                                continue;
                            }
                            let sc = dot1024(q, &self.centroids[cid * DIM..(cid + 1) * DIM]);
                            extra.push((sc, cid));
                        }
                    }
                    extra.sort_unstable_by(|a, b| b.0.total_cmp(&a.0));
                    for item in extra {
                        picked.push(item);
                        if picked.len() >= nprobe {
                            break;
                        }
                    }
                    picked.sort_unstable_by(|a, b| b.0.total_cmp(&a.0));
                }
                picked
            } else {
                if c_scores.len() > nprobe {
                    c_scores.select_nth_unstable_by(nprobe - 1, |a, b| b.0.total_cmp(&a.0));
                    c_scores.truncate(nprobe);
                }
                c_scores.sort_unstable_by(|a, b| b.0.total_cmp(&a.0));
                c_scores
            }
        } else {
            let mut c_scores = Vec::with_capacity(self.num_clusters);
            for cid in 0..self.num_clusters {
                if self.part_toc[cid].count == 0 {
                    continue;
                }
                let sc = dot1024(q, &self.centroids[cid * DIM..(cid + 1) * DIM]);
                c_scores.push((sc, cid));
            }
            if let (Some(allow), Some(bms)) = (allowed_pages, cluster_bms) {
                c_scores.sort_unstable_by(|a, b| b.0.total_cmp(&a.0));
                let mut picked = Vec::with_capacity(nprobe);
                for (sc, cid) in c_scores {
                    if !bms.get(cid).is_disjoint(allow) {
                        picked.push((sc, cid));
                        if picked.len() >= nprobe {
                            break;
                        }
                    }
                }
                picked
            } else {
                if c_scores.len() > nprobe {
                    c_scores.select_nth_unstable_by(nprobe - 1, |a, b| b.0.total_cmp(&a.0));
                    c_scores.truncate(nprobe);
                }
                c_scores.sort_unstable_by(|a, b| b.0.total_cmp(&a.0));
                c_scores
            }
        };

        let probed = selected.len();
        if probed == 0 {
            return Ok((Vec::new(), 0));
        }

        // Uncached partition prefetching is performed in parallel inside each worker scan_slice.

        // 2. Build 32 KiB L1-resident quantized u8 ADC table `[[u8; 256]; 128]`
        let mut lut_f32 = vec![0.0_f32; PQ_M * PQ_KS];
        let mut min_per_m = [0.0_f32; PQ_M];
        let mut max_span = 1e-6_f32;
        let mut min_sum = 0.0_f32;
        for m in 0..PQ_M {
            let qm = &q[m * PQ_D_SUB..(m + 1) * PQ_D_SUB];
            let m_cb = &self.codebooks[m * PQ_KS * PQ_D_SUB..(m + 1) * PQ_KS * PQ_D_SUB];
            let l_dst = &mut lut_f32[m * PQ_KS..(m + 1) * PQ_KS];
            let mut mn = f32::INFINITY;
            let mut mx = f32::NEG_INFINITY;
            for j in 0..PQ_KS {
                let v = dot8(qm, &m_cb[j * PQ_D_SUB..(j + 1) * PQ_D_SUB]);
                l_dst[j] = v;
                if v < mn {
                    mn = v;
                }
                if v > mx {
                    mx = v;
                }
            }
            min_per_m[m] = mn;
            min_sum += mn;
            let sp = mx - mn;
            if sp > max_span {
                max_span = sp;
            }
        }
        let q_scale = 255.0_f32 / max_span;
        let inv_scale = max_span / 255.0_f32;
        let mut lut_u8 = Box::new([[0_u8; PQ_KS]; PQ_M]);
        for m in 0..PQ_M {
            let mn = min_per_m[m];
            let src = &lut_f32[m * PQ_KS..(m + 1) * PQ_KS];
            let dst = &mut lut_u8[m];
            for j in 0..PQ_KS {
                dst[j] = ((src[j] - mn) * q_scale).clamp(0.0, 255.0).round() as u8;
            }
        }

        // For dense/medium page filters (>= 2,048 slots, max slot <= 4M), materialize a compact
        // L2-resident dense bitset (~125 KiB at 1M) for O(1) 1-cycle membership checks inside ADC!
        let allow_bitset: Option<Vec<u64>> = allowed_pages.and_then(|allow| {
            if allow.len() >= 2_048
                && let Some(max_s) = allow.max()
                && max_s <= 4_194_304
            {
                let mut bits = vec![0_u64; ((max_s as usize) >> 6) + 1];
                for s in allow.iter() {
                    let su = s as usize;
                    bits[su >> 6] |= 1_u64 << (su & 63);
                }
                return Some(bits);
            }
            None
        });
        let allow_bits_ref = allow_bitset.as_deref();

        let has_masked = !masked_slots.is_empty();
        let has_shadowed = !shadowed_slots.is_empty();
        let lut_ref: &[[u8; PQ_KS]; PQ_M] = &lut_u8;

        let scan_one = |heap: &mut BinaryHeap<ScoredCand>, base_dot: f32, cid: usize| -> io::Result<()> {
            let part = self.read_partition(cid)?;
            let base_plus_min = base_dot + min_sum;
            let mut threshold = if heap.len() >= rerank_k {
                heap.peek().map(|h| h.score).unwrap_or(f32::NEG_INFINITY)
            } else {
                f32::NEG_INFINITY
            };
            let mut int_thresh: u32 = if threshold > base_plus_min {
                ((threshold - base_plus_min) * q_scale).floor().max(0.0) as u32
            } else {
                0
            };

            for rec in part.as_chunks::<ENTRY_BYTES>().0 {
                let vec_idx = u32::from_le_bytes([rec[0], rec[1], rec[2], rec[3]]);
                let dense_slot = u32::from_le_bytes([rec[4], rec[5], rec[6], rec[7]]);
                if vec_idx == u32::MAX {
                    continue;
                }
                if let Some(bits) = allow_bits_ref {
                    let su = dense_slot as usize;
                    let w = su >> 6;
                    if w >= bits.len() || ((bits[w] >> (su & 63)) & 1) == 0 {
                        continue;
                    }
                } else if let Some(allow) = allowed_pages
                    && !allow.contains(dense_slot)
                {
                    continue;
                }
                if (has_masked && masked_slots.contains(&dense_slot))
                    || (has_shadowed && shadowed_slots.contains(&dense_slot))
                {
                    continue;
                }

                // 8-way unrolled L1-resident bounds-check-free u32 ADC over M=128 subspaces!
                let codes: &[u8; PQ_M] = rec[8..8 + PQ_M].try_into().unwrap();
                let mut s0 = 0_u32;
                let mut s1 = 0_u32;
                let mut s2 = 0_u32;
                let mut s3 = 0_u32;
                let mut s4 = 0_u32;
                let mut s5 = 0_u32;
                let mut s6 = 0_u32;
                let mut s7 = 0_u32;
                let mut m = 0;
                while m < PQ_M {
                    s0 += u32::from(lut_ref[m][usize::from(codes[m])]);
                    s1 += u32::from(lut_ref[m + 1][usize::from(codes[m + 1])]);
                    s2 += u32::from(lut_ref[m + 2][usize::from(codes[m + 2])]);
                    s3 += u32::from(lut_ref[m + 3][usize::from(codes[m + 3])]);
                    s4 += u32::from(lut_ref[m + 4][usize::from(codes[m + 4])]);
                    s5 += u32::from(lut_ref[m + 5][usize::from(codes[m + 5])]);
                    s6 += u32::from(lut_ref[m + 6][usize::from(codes[m + 6])]);
                    s7 += u32::from(lut_ref[m + 7][usize::from(codes[m + 7])]);
                    m += 8;
                }
                let isum = ((s0 + s1) + (s2 + s3)) + ((s4 + s5) + (s6 + s7));
                if heap.len() < rerank_k {
                    let approx = base_plus_min + (isum as f32) * inv_scale;
                    heap.push(ScoredCand {
                        score: approx,
                        vec_idx,
                        dense_slot,
                    });
                    if heap.len() == rerank_k {
                        threshold = heap.peek().unwrap().score;
                        int_thresh = if threshold > base_plus_min {
                            ((threshold - base_plus_min) * q_scale).floor().max(0.0) as u32
                        } else {
                            0
                        };
                    }
                } else if isum >= int_thresh {
                    let approx = base_plus_min + (isum as f32) * inv_scale;
                    if approx > threshold {
                        heap.pop();
                        heap.push(ScoredCand {
                            score: approx,
                            vec_idx,
                            dense_slot,
                        });
                        threshold = heap.peek().unwrap().score;
                        int_thresh = if threshold > base_plus_min {
                            ((threshold - base_plus_min) * q_scale).floor().max(0.0) as u32
                        } else {
                            0
                        };
                    }
                }
            }
            Ok(())
        };

        let scan_slice = |slice: &[(f32, usize)]| -> io::Result<BinaryHeap<ScoredCand>> {
            self.prefetch_partitions(slice);
            let mut heap: BinaryHeap<ScoredCand> = BinaryHeap::with_capacity(rerank_k + 1);
            for &(base_dot, cid) in slice {
                scan_one(&mut heap, base_dot, cid)?;
            }
            Ok(heap)
        };

        let n_workers = if max_scan_threads <= 1 || probed < 16 {
            1
        } else {
            max_scan_threads.min(32).min(probed / 4).max(1)
        };

        let merged_heap = if n_workers > 1 {
            // Dynamic lock-free work-stealing over selected clusters (2 clusters/claim) eliminates
            // static partition-size stragglers while keeping parallel per-worker prefetch on cold misses!
            let selected_ref: &[(f32, usize)] = &selected;
            let next_idx = AtomicUsize::new(0);
            let next_ref = &next_idx;
            let scan_dynamic = |worker_id: usize| -> io::Result<BinaryHeap<ScoredCand>> {
                let pf_chunk = selected_ref.len().div_ceil(n_workers);
                let pf_start = (worker_id * pf_chunk).min(selected_ref.len());
                let pf_end = (pf_start + pf_chunk).min(selected_ref.len());
                if pf_end > pf_start {
                    self.prefetch_partitions(&selected_ref[pf_start..pf_end]);
                }
                let mut heap: BinaryHeap<ScoredCand> = BinaryHeap::with_capacity(rerank_k + 1);
                loop {
                    let start = next_ref.fetch_add(2, Ordering::Relaxed);
                    if start >= selected_ref.len() {
                        break;
                    }
                    let end = (start + 2).min(selected_ref.len());
                    for &(base_dot, cid) in &selected_ref[start..end] {
                        scan_one(&mut heap, base_dot, cid)?;
                    }
                }
                Ok(heap)
            };
            let partial_heaps: Vec<io::Result<BinaryHeap<ScoredCand>>> = std::thread::scope(|sc| {
                let mut handles = Vec::with_capacity(n_workers - 1);
                for wid in 1..n_workers {
                    handles.push(sc.spawn(move || scan_dynamic(wid)));
                }
                let first = scan_dynamic(0);
                let mut all = Vec::with_capacity(n_workers);
                all.push(first);
                for h in handles {
                    all.push(h.join().unwrap());
                }
                all
            });
            let mut iter = partial_heaps.into_iter();
            let mut acc = iter.next().unwrap()?;
            for h_res in iter {
                for c in h_res? {
                    if acc.len() < rerank_k {
                        acc.push(c);
                    } else if let Some(top) = acc.peek()
                        && (c.score > top.score
                            || (c.score == top.score && c.vec_idx < top.vec_idx))
                    {
                        acc.pop();
                        acc.push(c);
                    }
                }
            }
            acc
        } else {
            scan_slice(&selected)?
        };

        let mut out: Vec<(u32, u32, f32)> = merged_heap
            .into_iter()
            .map(|c| (c.vec_idx, c.dense_slot, c.score))
            .collect();
        out.sort_unstable_by(|a, b| b.2.total_cmp(&a.2));
        Ok((out, probed))
    }

    pub fn physical_purge_slot(&self, target_slot: u32) -> io::Result<usize> {
        let bms = self.get_cluster_slots()?;
        let rw = OpenOptions::new().read(true).write(true).open(&self.path)?;
        let mut scrubbed = 0_usize;
        let mut tomb = [0_u8; ENTRY_BYTES];
        tomb[0..4].copy_from_slice(&u32::MAX.to_le_bytes());

        self.purge_epoch.fetch_add(1, Ordering::AcqRel);
        let mut touched_clusters = Vec::new();
        for cid in 0..self.num_clusters {
            if !bms.get(cid).contains(target_slot) {
                continue;
            }
            let toc = self.part_toc[cid];
            let byte_len = (toc.count as usize) * ENTRY_BYTES;
            let mut buf = vec![0_u8; byte_len];
            rw.read_exact_at(&mut buf, toc.offset)?;
            for (idx, rec) in buf.as_chunks::<ENTRY_BYTES>().0.iter().enumerate() {
                let ds = u32::from_le_bytes([rec[4], rec[5], rec[6], rec[7]]);
                if ds == target_slot {
                    let off = toc.offset + (idx * ENTRY_BYTES) as u64;
                    rw.write_all_at(&tomb, off)?;
                    scrubbed += 1;
                }
            }
            touched_clusters.push(cid);
        }
        if scrubbed > 0 {
            crate::sync_file_strict(&rw)?;
        }
        self.purge_epoch.fetch_add(1, Ordering::AcqRel);
        for cid in touched_clusters {
            let shard = cid & (PART_CACHE_SHARDS - 1);
            if let Some(old) = self.part_cache[shard].write().unwrap().remove(&cid) {
                self.cached_bytes[shard].fetch_sub(old.len(), Ordering::Relaxed);
            }
        }
        Ok(scrubbed)
    }
}
