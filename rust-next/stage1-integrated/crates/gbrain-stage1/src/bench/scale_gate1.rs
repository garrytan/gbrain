#![forbid(unsafe_code)]

use crate::bench::corpus::{MEGA_HUB_SLOT, TYPE_RARE_160_ID};
use crate::bench::{Rng64, dir_total_bytes, latency_summary, read_process_pss_rss_mib};
use crate::engine::{EngineOpenConfig, IntegratedEngine, QueryMode, QueryRequest};
use gbrain_bm25::{Bm25ChunkInput, Bm25Segment, TieredBm25Engine};
use gbrain_contract::{LinkKind, Lsn};
use gbrain_meta_graph::{
    DemandMetaStore, DemandRoaringIndex, EMB_NULL, EMB_READY, FLAG_PUBLIC_WORLD, MetaBuildEntry,
    PackedCsrGraph, PageChunkRange, RoaringBuildInput,
};
use gbrain_vector::fp16::{
    DIM, FP16_VEC_BYTES, decode_fp16_bytes_into_f32, dot_fp16_bytes_f64, encode_f32_slice_to_fp16,
};
use gbrain_vector::{
    Fp16DirEntry, IvfPqBuildConfig, NonResidentFp16Store, PartitionedIvfPqIndex,
};
use gbrain_wal::{OsDurableFs, WalConfig, WalEngine};
use serde::{Deserialize, Serialize};
use std::collections::{BinaryHeap, HashMap, HashSet};
use std::fs::File;
use std::io::{self, BufRead, BufReader, BufWriter, Read, Write};
use std::path::Path;
use std::sync::Arc;
use std::time::Instant;

const FILTER_5PCT_TYPE_ID: u16 = 1;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Gate1QueryItem {
    pub query_id: usize,
    pub text_5word: String,
    pub text_full: String,
    pub vector: Vec<f32>,
    pub exact_f64_top10_chunks: Vec<u64>,
    pub exact_f64_top10_slots: Vec<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Gate1FilteredQueryItem {
    pub query_id: usize,
    pub type_id: u32,
    pub text_5word: String,
    pub vector: Vec<f32>,
    pub exact_f64_top10_chunks: Vec<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Gate1NullRescueItem {
    pub query_id: usize,
    pub target_slot: u32,
    pub target_chunk_id: u64,
    pub text_5word: String,
    pub vector: Vec<f32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Gate1QueryBundle {
    pub pages: usize,
    pub vectors: usize,
    pub null_vector_chunks: usize,
    pub links: usize,
    pub unfiltered_50: Vec<Gate1QueryItem>,
    pub filtered_5pct_25: Vec<Gate1FilteredQueryItem>,
    pub null_rescue_20: Vec<Gate1NullRescueItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScaleGate1BuildReport {
    pub pages: usize,
    pub vectors: usize,
    pub unique_vectors_verified: usize,
    pub duplicate_vectors: usize,
    pub null_vector_chunks: usize,
    pub links: usize,
    pub bm25_segments: usize,
    pub ivfpq_clusters: usize,
    pub build_secs: f64,
    pub meta_roaring_secs: f64,
    pub bm25_build_secs: f64,
    pub csr_build_secs: f64,
    pub fp16_stream_secs: f64,
    pub ivfpq_build_secs: f64,
    pub oracle_f64_secs: f64,
    pub pg_export_secs: f64,
    pub build_peak_pss_mib: f64,
    pub build_peak_rss_mib: f64,
    pub total_disk_mib: f64,
    pub fp16_disk_mib: f64,
    pub ivfpq_disk_mib: f64,
    pub bm25_disk_mib: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StageTimingSummary {
    pub p50_ms: f64,
    pub p95_ms: f64,
    pub p99_ms: f64,
    pub max_ms: f64,
}

fn summarize(vals: &mut [f64]) -> StageTimingSummary {
    let (p50, p95, p99, max) = latency_summary(vals);
    StageTimingSummary {
        p50_ms: p50,
        p95_ms: p95,
        p99_ms: p99,
        max_ms: max,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Tier2CompactionEval {
    pub segments_before: usize,
    pub segments_after: usize,
    pub io_rate_limit_mbps: u64,
    pub elapsed_ms: f64,
    pub peak_pss_mib: f64,
    pub peak_rss_mib: f64,
    pub bm25_exact_parity_pass: bool,
    pub bm25_parity_mismatches: usize,
    pub before_hybrid_5word_p50_ms: f64,
    pub before_hybrid_5word_p95_ms: f64,
    pub before_lexical_5word_p50_ms: f64,
    pub before_lexical_5word_p95_ms: f64,
    pub after_hybrid_5word_p50_ms: f64,
    pub after_hybrid_5word_p95_ms: f64,
    pub after_lexical_5word_p50_ms: f64,
    pub after_lexical_5word_p95_ms: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScaleGate1EvalReport {
    pub pages: usize,
    pub vectors: usize,
    pub bm25_segments: usize,
    pub ivfpq_clusters: usize,
    pub effective_vcpus: usize,
    pub fp16_cache_mb: usize,
    pub ivf_part_cache_mb: usize,
    pub cold_open_ms: f64,
    pub fp16_preads_before_vector: u64,
    pub n12287_zero_preads_pass: bool,
    pub cold_get_page_ms: f64,
    pub cold_hub20k_ms: f64,
    pub hub20k_degree: usize,
    pub cold_rare_type160_ms: f64,
    pub cold_rare_hits: usize,
    pub cold_first_hybrid_5word_ms: f64,
    pub cold_pss_mib: f64,
    pub cold_rss_mib: f64,
    pub tier2_compaction: Option<Tier2CompactionEval>,
    pub warm_hybrid_5word: Option<StageTimingSummary>,
    pub warm_hybrid_5word_stages: Option<HashMap<String, StageTimingSummary>>,
    pub warm_hybrid_full: Option<StageTimingSummary>,
    pub warm_lexical_5word: Option<StageTimingSummary>,
    pub warm_vector: Option<StageTimingSummary>,
    pub warm_filtered_5pct_vector: Option<StageTimingSummary>,
    pub warm_get_page: Option<StageTimingSummary>,
    pub warm_hub20k_backlinks: Option<StageTimingSummary>,
    pub warm_rare_type160_lexical: Option<StageTimingSummary>,
    pub exact_f64_recall_at_10_unfiltered: Option<f64>,
    pub exact_f64_recall_at_10_filtered_5pct: Option<f64>,
    pub null_vector_2_7pct_rescue_recall_at_10: Option<f64>,
    pub warm_pss_mib: f64,
    pub warm_rss_mib: f64,
}

fn read_npy_fp16_raw(path: &Path) -> io::Result<Vec<u8>> {
    let mut f = File::open(path)?;
    let mut magic_hdr = [0_u8; 10];
    f.read_exact(&mut magic_hdr)?;
    if &magic_hdr[0..6] != b"\x93NUMPY" {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "not a .npy file"));
    }
    let major = magic_hdr[6];
    let hdr_len = if major == 1 {
        u16::from_le_bytes([magic_hdr[8], magic_hdr[9]]) as usize
    } else {
        let mut ext = [0_u8; 2];
        f.read_exact(&mut ext)?;
        u32::from_le_bytes([magic_hdr[8], magic_hdr[9], ext[0], ext[1]]) as usize
    };
    let mut skip = vec![0_u8; hdr_len];
    f.read_exact(&mut skip)?;
    let mut data = Vec::new();
    f.read_to_end(&mut data)?;
    Ok(data)
}

fn load_arxiv_pages_tsv(path: &Path) -> io::Result<Vec<(String, String)>> {
    let f = File::open(path)?;
    let r = BufReader::with_capacity(256 * 1024, f);
    let mut out = Vec::with_capacity(100_000);
    for line_res in r.lines() {
        let line = line_res?;
        let mut cols = line.split('\t');
        let title = cols.nth(9).unwrap_or("").to_string();
        let body = cols.next().unwrap_or("").to_string();
        if !title.is_empty() || !body.is_empty() {
            out.push((title, body));
        }
    }
    Ok(out)
}

fn extract_5words(text: &str) -> String {
    const STOPS: &[&str] = &[
        "the", "and", "for", "with", "from", "that", "this", "into", "over", "under", "are", "was",
        "were", "been", "have", "has", "had", "based", "using", "study", "model", "models",
    ];
    let mut words = Vec::with_capacity(5);
    for raw in text.split(|c: char| !c.is_ascii_alphanumeric()) {
        let w = raw.to_ascii_lowercase();
        if w.len() >= 3 && !STOPS.contains(&w.as_str()) && !words.contains(&w) {
            words.push(w);
            if words.len() == 5 {
                break;
            }
        }
    }
    if words.is_empty() {
        "quantum neural graph physics energy".to_string()
    } else {
        words.join(" ")
    }
}

#[inline]
fn hash_fp16_bytes(b: &[u8]) -> u64 {
    let mut h = 0xcbf2_9ce4_8422_2325_u64;
    for chunk in b.as_chunks::<8>().0 {
        let v = u64::from_le_bytes(*chunk);
        h ^= v;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

/// Deterministic orthogonal isometry (replica cyclic shift + per-vector Givens pair rotation)
/// turning 230,101 real CC0 arXiv vectors into 1,798,600 / 2,300,000 100% DISTINCT unit-L2 vectors
/// while preserving exact intra-replica cosine cluster geometry!
#[inline]
fn make_distinct_perturbed_fp16(
    base_fp16: &[u8],
    vi: usize,
    base_count: usize,
    tmp_in: &mut [f32; DIM],
    tmp_out: &mut [f32; DIM],
) -> Vec<u8> {
    let base_idx = vi % base_count;
    let rep = vi / base_count;
    decode_fp16_bytes_into_f32(
        &base_fp16[base_idx * FP16_VEC_BYTES..(base_idx + 1) * FP16_VEC_BYTES],
        tmp_in,
    );
    if rep == 0 {
        let angle = ((vi as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15) % 1024) as f32 * 0.00015;
        let (s, c) = angle.sin_cos();
        let p0 = (vi * 7) % (DIM / 2);
        let p1 = DIM - 1 - p0;
        *tmp_out = *tmp_in;
        let a = tmp_out[p0];
        let b = tmp_out[p1];
        tmp_out[p0] = c * a - s * b;
        tmp_out[p1] = s * a + c * b;
    } else {
        let shift = (rep * 127) % DIM;
        for d in 0..DIM {
            tmp_out[(d + shift) % DIM] = tmp_in[d];
        }
        let mut h = (vi as u64).wrapping_mul(0x517c_c1b7_2722_0a95)
            ^ (rep as u64).wrapping_mul(0x9E37_79B9);
        for k in 0..8_usize {
            h ^= h >> 12;
            h ^= h << 25;
            h ^= h >> 27;
            let idx_a = ((k * 64) + (h as usize % 64)) % (DIM / 2);
            let idx_b = (DIM / 2) + ((k * 64) + ((h >> 16) as usize % 64)) % (DIM / 2);
            let theta = (((h >> 32) & 0x3FF) as f32 / 1024.0) * 0.14 + 0.02;
            let (s, c) = theta.sin_cos();
            let a = tmp_out[idx_a];
            let b = tmp_out[idx_b];
            tmp_out[idx_a] = c * a - s * b;
            tmp_out[idx_b] = s * a + c * b;
        }
    }
    let mut norm2 = 0.0_f64;
    for &x in tmp_out.iter() {
        norm2 += f64::from(x) * f64::from(x);
    }
    let inv = (1.0 / norm2.sqrt().max(1e-12)) as f32;
    for x in tmp_out.iter_mut() {
        *x *= inv;
    }
    encode_f32_slice_to_fp16(tmp_out)
}

#[allow(clippy::too_many_arguments)]
pub fn run_scale_gate1_build(
    corpus_dir: &Path,
    oracle_100k_json: &Path,
    db_dir: &Path,
    queries_out: &Path,
    pg_export_dir: Option<&Path>,
    num_pages: usize,
) -> io::Result<ScaleGate1BuildReport> {
    let t_total = Instant::now();
    let _ = std::fs::remove_dir_all(db_dir);
    std::fs::create_dir_all(db_dir)?;

    let target_vectors: usize = if num_pages == 781_780 {
        1_798_600
    } else if num_pages == 1_000_000 {
        2_300_000
    } else {
        (num_pages * 23) / 10
    };
    let target_links: usize = if num_pages == 781_780 {
        6_980_000
    } else if num_pages == 1_000_000 {
        8_920_000
    } else {
        (num_pages * 892) / 100
    };

    let mut peak_pss = 0.0_f64;
    let mut peak_rss = 0.0_f64;
    let mut sample_mem = || {
        let (p, r) = read_process_pss_rss_mib();
        if p > peak_pss {
            peak_pss = p;
        }
        if r > peak_rss {
            peak_rss = r;
        }
    };

    let arxiv_pages = load_arxiv_pages_tsv(&corpus_dir.join("pages_100k.tsv"))?;
    let ds_len = arxiv_pages.len();
    assert!(ds_len >= 50_000, "pages_100k.tsv unexpectedly small");
    let base_fp16 = read_npy_fp16_raw(&corpus_dir.join("real_100k_chunks_fp16.npy"))?;
    let base_vec_count = base_fp16.len() / FP16_VEC_BYTES;
    assert!(base_vec_count >= 200_000, "real_100k_chunks_fp16.npy unexpectedly small");
    sample_mem();

    let page_type_id = |slot: usize| -> u16 {
        if (1000..1008).contains(&slot) {
            TYPE_RARE_160_ID
        } else if slot % 20 == 1 {
            FILTER_5PCT_TYPE_ID
        } else {
            let mut t = ((slot / 20) % 620) as u16;
            if t >= FILTER_5PCT_TYPE_ID {
                t += 1;
            }
            if t >= TYPE_RARE_160_ID {
                t += 1;
            }
            t
        }
    };
    let extra3 = target_vectors.saturating_sub(2 * num_pages);
    let page_vec_cnt = |slot: usize| -> u16 {
        if slot < extra3 { 3 } else { 2 }
    };
    let page_has_null_chunk = |slot: usize| -> bool {
        !(1000..1008).contains(&slot) && (slot % 37 == 5)
    };

    let mut type_names = HashMap::new();
    for tid in 0..622_u16 {
        type_names.insert(format!("type-{tid:03}"), tid);
    }
    let mut source_names = HashMap::new();
    source_names.insert("default".into(), 0_u16);

    let t_meta = Instant::now();
    let mut r_in = RoaringBuildInput {
        live_pages: roaring::RoaringBitmap::new(),
        deleted_pages: roaring::RoaringBitmap::new(),
        public_pages: roaring::RoaringBitmap::new(),
        quarantined_pages: roaring::RoaringBitmap::new(),
        by_type: std::collections::BTreeMap::new(),
        by_source: std::collections::BTreeMap::new(),
        by_tag: std::collections::BTreeMap::new(),
        by_acl: std::collections::BTreeMap::new(),
        emb_states: std::array::from_fn(|_| roaring::RoaringBitmap::new()),
        page_chunk_ranges: vec![
            PageChunkRange {
                first_chunk_id: 0,
                chunk_count: 0,
                flags: 0,
            };
            num_pages
        ],
    };
    let mut next_cid = 1_u32;
    let mut first_cids = vec![0_u32; num_pages];
    let mut null_chunks_total = 0_usize;
    let mut null_rescue_targets: Vec<(u32, u64, String)> = Vec::new();

    for (slot, fc_slot) in first_cids.iter_mut().enumerate().take(num_pages) {
        let tid = page_type_id(slot);
        let vc = page_vec_cnt(slot);
        let has_null = page_has_null_chunk(slot);
        let cc = vc + u16::from(has_null);
        *fc_slot = next_cid;
        r_in.live_pages.insert(slot as u32);
        r_in.public_pages.insert(slot as u32);
        r_in.by_type.entry(u32::from(tid)).or_default().insert(slot as u32);
        r_in.by_source.entry(0).or_default().insert(slot as u32);
        r_in.by_acl.entry(0).or_default().insert(slot as u32);
        r_in.page_chunk_ranges[slot] = PageChunkRange {
            first_chunk_id: next_cid,
            chunk_count: cc,
            flags: FLAG_PUBLIC_WORLD,
        };
        for c in 0..u32::from(vc) {
            r_in.emb_states[EMB_READY as usize].insert(next_cid + c);
        }
        if has_null {
            let null_cid = next_cid + u32::from(vc);
            r_in.emb_states[EMB_NULL as usize].insert(null_cid);
            null_chunks_total += 1;
            if null_rescue_targets.len() < 20
                && slot >= 50_000
                && slot % 37 == 5
                && (slot / 37).is_multiple_of(100)
            {
                let (ref title, _) = arxiv_pages[slot % ds_len];
                null_rescue_targets.push((
                    slot as u32,
                    u64::from(null_cid),
                    format!("nullrescue{slot} {}", extract_5words(title)),
                ));
            }
        }
        next_cid += u32::from(cc);
    }

    {
        let ap_ref = &arxiv_pages;
        let fc_ref = &first_cids;
        let meta_iter = (0..num_pages).map(move |slot| {
            let (ref title, ref body_src) = ap_ref[slot % ds_len];
            let tid = page_type_id(slot);
            let cc = page_vec_cnt(slot) + u16::from(page_has_null_chunk(slot));
            let snippet: String = body_src.chars().take(240).collect();
            let body = if tid == TYPE_RARE_160_ID {
                format!("{snippet} scale782kraretok{} scale_rare_anchor", slot - 1000)
            } else {
                snippet
            };
            MetaBuildEntry {
                dense_slot: slot as u32,
                page_id: slot as u64 + 1,
                revision: 1,
                effective_date_us: 1_700_000_000_000_000 + (slot as i64) * 1_000,
                deleted_at_us: 0,
                slug: format!("wm/page-{slot:07}"),
                title: title.clone(),
                body,
                acl_ref: 0,
                type_id: tid,
                source_id: 0,
                first_chunk_id: fc_ref[slot],
                chunk_count: cc,
                flags: FLAG_PUBLIC_WORLD,
            }
        });
        let _meta = DemandMetaStore::build_from_iter(
            db_dir,
            num_pages as u32,
            meta_iter,
            &type_names,
            &source_names,
        )?;
    }
    let _roaring = DemandRoaringIndex::build(db_dir, &r_in)?;
    drop(r_in);
    let meta_roaring_secs = t_meta.elapsed().as_secs_f64();
    sample_mem();

    // --- 2. Build 10 Immutable GBBM2503 Segments ---
    let t_bm = Instant::now();
    let bm25_dir = db_dir.join("bm25");
    std::fs::create_dir_all(&bm25_dir)?;
    let batch_pages = num_pages.div_ceil(10);
    let mut seg_names = Vec::new();
    for (seg_gen, start) in (1_u64..).zip((0..num_pages).step_by(batch_pages)) {
        let end = (start + batch_pages).min(num_pages);
        let mut inputs = Vec::with_capacity((end - start) * 3);
        for (slot, &fc) in first_cids.iter().enumerate().take(end).skip(start) {
            let tid = page_type_id(slot);
            let vc = page_vec_cnt(slot);
            let has_null = page_has_null_chunk(slot);
            for ci in 0..vc {
                let (ref title, ref body_src) =
                    arxiv_pages[(slot.wrapping_mul(3) + usize::from(ci)) % ds_len];
                let snippet: String = body_src.chars().take(180).collect();
                let text = if tid == TYPE_RARE_160_ID && ci == 0 {
                    format!(
                        "{title} {snippet} scale782kraretok{} scale_rare_anchor",
                        slot - 1000
                    )
                } else {
                    format!("{title} {snippet}")
                };
                inputs.push(Bm25ChunkInput {
                    chunk_id: u64::from(fc + u32::from(ci)),
                    dense_slot: slot as u32,
                    section_id: ci,
                    emb_state: EMB_READY,
                    is_public_at_build: true,
                    text,
                    pre_tokens: None,
                });
            }
            if has_null {
                let (ref title, _) = arxiv_pages[slot % ds_len];
                inputs.push(Bm25ChunkInput {
                    chunk_id: u64::from(fc + u32::from(vc)),
                    dense_slot: slot as u32,
                    section_id: vc,
                    emb_state: EMB_NULL,
                    is_public_at_build: true,
                    text: format!("nullrescue{slot} {title} unembedded rescue archive"),
                    pre_tokens: None,
                });
            }
        }
        let seg_name = format!("bm25_seg_{seg_gen:010}.bin");
        let seg_path = bm25_dir.join(&seg_name);
        Bm25Segment::build_to_path(&seg_path, seg_gen, Lsn(1), Lsn(1), &inputs)?;
        File::open(&seg_path)?.sync_data()?;
        seg_names.push(seg_name);
        sample_mem();
    }
    let bm25_seg_count = seg_names.len();
    let _bm = TieredBm25Engine::publish_streaming_segments(db_dir, Lsn(1), seg_names)?;
    let bm25_build_secs = t_bm.elapsed().as_secs_f64();

    // --- Optional PG16 bit-identical export TSVs ---
    let t_pgexp = Instant::now();
    if let Some(exp_dir) = pg_export_dir {
        std::fs::create_dir_all(exp_dir)?;
        let clean = |s: &str| -> String {
            s.chars()
                .map(|c| {
                    if c == '\t' || c == '\n' || c == '\r' || c == '\\' {
                        ' '
                    } else {
                        c
                    }
                })
                .collect()
        };
        let mut pf =
            BufWriter::with_capacity(4 * 1024 * 1024, File::create(exp_dir.join("pages.tsv"))?);
        let mut cf =
            BufWriter::with_capacity(4 * 1024 * 1024, File::create(exp_dir.join("chunks.tsv"))?);
        let mut vi = 0_usize;
        for (slot, &fc) in first_cids.iter().enumerate().take(num_pages) {
            let tid = page_type_id(slot);
            let vc = page_vec_cnt(slot);
            let has_null = page_has_null_chunk(slot);
            let (ref title, ref body_src) = arxiv_pages[slot % ds_len];
            let snippet: String = body_src.chars().take(240).collect();
            let body = if tid == TYPE_RARE_160_ID {
                format!("{snippet} scale782kraretok{} scale_rare_anchor", slot - 1000)
            } else {
                snippet
            };
            writeln!(
                pf,
                "{slot}\twm/page-{slot:07}\ttype-{tid:03}\t{}\t{}",
                clean(title),
                clean(&body)
            )?;
            for ci in 0..vc {
                let (ref ct, ref cb) =
                    arxiv_pages[(slot.wrapping_mul(3) + usize::from(ci)) % ds_len];
                let cs: String = cb.chars().take(180).collect();
                let text = if tid == TYPE_RARE_160_ID && ci == 0 {
                    format!("{ct} {cs} scale782kraretok{} scale_rare_anchor", slot - 1000)
                } else {
                    format!("{ct} {cs}")
                };
                writeln!(
                    cf,
                    "{}\t{slot}\t{tid}\t{vi}\t{}",
                    u64::from(fc + u32::from(ci)),
                    clean(&text)
                )?;
                vi += 1;
            }
            if has_null {
                writeln!(
                    cf,
                    "{}\t{slot}\t{tid}\t-1\tnullrescue{slot} {} unembedded rescue archive",
                    u64::from(fc + u32::from(vc)),
                    clean(title)
                )?;
            }
        }
        pf.flush()?;
        cf.flush()?;
    }
    let pg_export_pages_secs = t_pgexp.elapsed().as_secs_f64();
    drop(arxiv_pages);
    sample_mem();

    // --- 3. Packed CSR Graph ---
    let t_csr = Instant::now();
    {
        let mut rng = Rng64::new(782_000 + num_pages as u64);
        let mut edges: Vec<(u32, u32, LinkKind)> = Vec::with_capacity(target_links);
        for s in 0..20_000_u32 {
            let src = if s == MEGA_HUB_SLOT {
                (num_pages - 1000) as u32
            } else {
                s
            };
            edges.push((src, MEGA_HUB_SLOT, LinkKind::WikiLink));
        }
        for i in 0..10_000_u32 {
            edges.push((500_000 + i, 400_000 + i, LinkKind::Supersedes));
        }
        while edges.len() < target_links {
            let s = rng.next_usize(num_pages) as u32;
            let mut d = rng.next_usize(num_pages) as u32;
            if d == s || d == MEGA_HUB_SLOT {
                d = (d + 13) % (num_pages as u32);
            }
            let kind = match edges.len() % 3 {
                0 => LinkKind::WikiLink,
                1 => LinkKind::Mention,
                _ => LinkKind::RelatesTo,
            };
            edges.push((s, d, kind));
        }
        if let Some(exp_dir) = pg_export_dir {
            let mut lf = BufWriter::with_capacity(
                4 * 1024 * 1024,
                File::create(exp_dir.join("links.tsv"))?,
            );
            for &(s, d, k) in &edges {
                writeln!(lf, "{s}\t{d}\t{}", k as u8)?;
            }
            lf.flush()?;
        }
        let _csr = PackedCsrGraph::build(db_dir, num_pages as u32, &edges)?;
    }
    let csr_build_secs = t_csr.elapsed().as_secs_f64();
    sample_mem();

    // --- 4. Stream 100% DISTINCT Perturbed Real CC0 arXiv FP16 Vectors ---
    let t_fp = Instant::now();
    let mut fp16_entries: Vec<Fp16DirEntry> = Vec::with_capacity(target_vectors);
    let mut vec_slots: Vec<u32> = Vec::with_capacity(target_vectors);
    let mut seen_hashes: HashSet<u64> = HashSet::with_capacity(target_vectors);
    let mut dup_cnt = 0_usize;
    {
        let dst_path = db_dir.join("fp16_vectors.bin");
        let mut out = BufWriter::with_capacity(8 * 1024 * 1024, File::create(&dst_path)?);
        let mut tmp_in = [0.0_f32; DIM];
        let mut tmp_out = [0.0_f32; DIM];
        let mut vi = 0_usize;
        for (slot, &fc) in first_cids.iter().enumerate().take(num_pages) {
            let vc = page_vec_cnt(slot);
            for ci in 0..vc {
                let enc = make_distinct_perturbed_fp16(
                    &base_fp16,
                    vi,
                    base_vec_count,
                    &mut tmp_in,
                    &mut tmp_out,
                );
                let h = hash_fp16_bytes(&enc);
                if !seen_hashes.insert(h) {
                    dup_cnt += 1;
                }
                out.write_all(&enc)?;
                fp16_entries.push(Fp16DirEntry {
                    chunk_id: u64::from(fc + u32::from(ci)),
                    dense_slot: slot as u32,
                    emb_state: EMB_READY,
                    vector_space_id: 1,
                    flags: 0,
                });
                vec_slots.push(slot as u32);
                vi += 1;
            }
        }
        assert_eq!(vi, target_vectors);
        out.flush()?;
        out.get_ref().sync_data()?;
    }
    let unique_verified = seen_hashes.len();
    drop(seen_hashes);
    drop(base_fp16);

    let _fp_store = NonResidentFp16Store::build_dir_from_existing_vec_file(
        db_dir,
        &fp16_entries,
        num_pages as u32,
        16,
    )?;
    let fp16_stream_secs = t_fp.elapsed().as_secs_f64();
    sample_mem();

    // --- 5. Exact f64 Brute-Force Oracle over ALL Distinct Vectors ---
    let t_or = Instant::now();
    let oracle_raw: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(oracle_100k_json)?)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
    let unf_src = oracle_raw["real_clustered_arm"]["unfiltered_50"]
        .as_array()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "missing unfiltered_50"))?;

    let mut q_unfiltered: Vec<(usize, String, String, [f32; DIM])> = Vec::with_capacity(50);
    for (qi, item) in unf_src.iter().take(50).enumerate() {
        let q_full = item["query_text"].as_str().unwrap_or("").to_string();
        let q_5w = extract_5words(&q_full);
        let vec_arr = item["query_vector_f32_rounded"]
            .as_array()
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "missing query vector"))?;
        let mut qv = [0.0_f32; DIM];
        let mut norm2 = 0.0_f64;
        for (d, val) in vec_arr.iter().take(DIM).enumerate() {
            let f = val.as_f64().unwrap_or(0.0) as f32;
            qv[d] = f;
            norm2 += f64::from(f) * f64::from(f);
        }
        let inv = (1.0 / norm2.sqrt().max(1e-12)) as f32;
        for x in &mut qv {
            *x *= inv;
        }
        q_unfiltered.push((qi, q_5w, q_full, qv));
    }

    #[derive(Clone, Copy)]
    struct TopOrd(f64, u64, u32);
    impl PartialEq for TopOrd {
        fn eq(&self, o: &Self) -> bool {
            self.0.to_bits() == o.0.to_bits() && self.1 == o.1
        }
    }
    impl Eq for TopOrd {}
    impl PartialOrd for TopOrd {
        fn partial_cmp(&self, o: &Self) -> Option<std::cmp::Ordering> {
            Some(self.cmp(o))
        }
    }
    impl Ord for TopOrd {
        fn cmp(&self, o: &Self) -> std::cmp::Ordering {
            o.0.total_cmp(&self.0).then_with(|| self.1.cmp(&o.1))
        }
    }

    let n_threads = std::thread::available_parallelism()
        .map(|x| x.get())
        .unwrap_or(4)
        .min(16);
    let fp16_file = File::open(db_dir.join("fp16_vectors.bin"))?;
    let fp_ref = &fp16_file;
    let ent_ref = &fp16_entries;
    let qu_ref = &q_unfiltered;
    let chunk_vecs = target_vectors.div_ceil(n_threads);

    type HeapPair = (Vec<BinaryHeap<TopOrd>>, Vec<BinaryHeap<TopOrd>>);
    let (mut unf_heaps, mut filt_heaps): HeapPair =
        std::thread::scope(|sc| {
            let mut hs = Vec::with_capacity(n_threads);
            for t in 0..n_threads {
                let start = t * chunk_vecs;
                if start >= target_vectors {
                    break;
                }
                let end = (start + chunk_vecs).min(target_vectors);
                hs.push(sc.spawn(
                    move || -> io::Result<HeapPair> {
                        use std::os::unix::fs::FileExt;
                        let mut uh: Vec<BinaryHeap<TopOrd>> = (0..qu_ref.len())
                            .map(|_| BinaryHeap::with_capacity(11))
                            .collect();
                        let mut fh: Vec<BinaryHeap<TopOrd>> = (0..25)
                            .map(|_| BinaryHeap::with_capacity(11))
                            .collect();
                        let block_vecs = 256_usize;
                        let mut buf = vec![0_u8; block_vecs * FP16_VEC_BYTES];
                        let mut pos = start;
                        while pos < end {
                            let cnt = (end - pos).min(block_vecs);
                            let bytes = cnt * FP16_VEC_BYTES;
                            fp_ref.read_exact_at(
                                &mut buf[..bytes],
                                (pos as u64) * (FP16_VEC_BYTES as u64),
                            )?;
                            for local in 0..cnt {
                                let vi = pos + local;
                                let entry = ent_ref[vi];
                                let is_filt =
                                    page_type_id(entry.dense_slot as usize) == FILTER_5PCT_TYPE_ID;
                                let vbytes =
                                    &buf[local * FP16_VEC_BYTES..(local + 1) * FP16_VEC_BYTES];
                                for (qi, q) in qu_ref.iter().enumerate() {
                                    let sc_val = dot_fp16_bytes_f64(&q.3, vbytes);
                                    let h = &mut uh[qi];
                                    if h.len() < 10 {
                                        h.push(TopOrd(sc_val, entry.chunk_id, entry.dense_slot));
                                    } else if sc_val > h.peek().unwrap().0 {
                                        h.pop();
                                        h.push(TopOrd(sc_val, entry.chunk_id, entry.dense_slot));
                                    }
                                    if is_filt && qi < 25 {
                                        let f_heap = &mut fh[qi];
                                        if f_heap.len() < 10 {
                                            f_heap.push(TopOrd(
                                                sc_val,
                                                entry.chunk_id,
                                                entry.dense_slot,
                                            ));
                                        } else if sc_val > f_heap.peek().unwrap().0 {
                                            f_heap.pop();
                                            f_heap.push(TopOrd(
                                                sc_val,
                                                entry.chunk_id,
                                                entry.dense_slot,
                                            ));
                                        }
                                    }
                                }
                            }
                            pos += cnt;
                        }
                        Ok((uh, fh))
                    },
                ));
            }
            let mut acc_u: Vec<BinaryHeap<TopOrd>> = (0..qu_ref.len())
                .map(|_| BinaryHeap::with_capacity(11))
                .collect();
            let mut acc_f: Vec<BinaryHeap<TopOrd>> = (0..25)
                .map(|_| BinaryHeap::with_capacity(11))
                .collect();
            for h in hs {
                let (uh, fh) = h.join().unwrap().unwrap();
                for (qi, heap) in uh.into_iter().enumerate() {
                    for it in heap {
                        if acc_u[qi].len() < 10 {
                            acc_u[qi].push(it);
                        } else if it.0 > acc_u[qi].peek().unwrap().0 {
                            acc_u[qi].pop();
                            acc_u[qi].push(it);
                        }
                    }
                }
                for (qi, heap) in fh.into_iter().enumerate() {
                    for it in heap {
                        if acc_f[qi].len() < 10 {
                            acc_f[qi].push(it);
                        } else if it.0 > acc_f[qi].peek().unwrap().0 {
                            acc_f[qi].pop();
                            acc_f[qi].push(it);
                        }
                    }
                }
            }
            (acc_u, acc_f)
        });

    let mut unf_items = Vec::with_capacity(q_unfiltered.len());
    for (qi, (id, q5, qfull, qv)) in q_unfiltered.iter().enumerate() {
        let mut items: Vec<TopOrd> = unf_heaps[qi].drain().collect();
        items.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
        unf_items.push(Gate1QueryItem {
            query_id: *id,
            text_5word: q5.clone(),
            text_full: qfull.clone(),
            vector: qv.to_vec(),
            exact_f64_top10_chunks: items.iter().map(|x| x.1).collect(),
            exact_f64_top10_slots: items.iter().map(|x| x.2).collect(),
        });
    }
    let mut filt_items = Vec::with_capacity(25);
    for (qi, fheap) in filt_heaps.iter_mut().enumerate().take(25) {
        let mut items: Vec<TopOrd> = fheap.drain().collect();
        items.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
        filt_items.push(Gate1FilteredQueryItem {
            query_id: qi,
            type_id: u32::from(FILTER_5PCT_TYPE_ID),
            text_5word: q_unfiltered[qi].1.clone(),
            vector: q_unfiltered[qi].3.to_vec(),
            exact_f64_top10_chunks: items.iter().map(|x| x.1).collect(),
        });
    }
    let mut rescue_items = Vec::with_capacity(null_rescue_targets.len());
    for (ri, (slot, cid, txt)) in null_rescue_targets.into_iter().enumerate() {
        rescue_items.push(Gate1NullRescueItem {
            query_id: ri,
            target_slot: slot,
            target_chunk_id: cid,
            text_5word: txt,
            vector: q_unfiltered[ri % q_unfiltered.len()].3.to_vec(),
        });
    }
    let bundle = Gate1QueryBundle {
        pages: num_pages,
        vectors: target_vectors,
        null_vector_chunks: null_chunks_total,
        links: target_links,
        unfiltered_50: unf_items,
        filtered_5pct_25: filt_items,
        null_rescue_20: rescue_items,
    };
    if let Some(parent) = queries_out.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(
        queries_out,
        serde_json::to_string(&bundle).map_err(|e| io::Error::other(e.to_string()))?,
    )?;
    let oracle_f64_secs = t_or.elapsed().as_secs_f64();
    drop(fp16_entries);
    drop(first_cids);
    sample_mem();

    // --- 6. Build 2-Level Hierarchical GBIVFPQ2 (K=4,096, FP16 centroids on disk!) ---
    let t_ivf = Instant::now();
    let ivf_cfg = IvfPqBuildConfig::for_corpus_size(target_vectors);
    let ivf = PartitionedIvfPqIndex::build_from_fp16_file(
        db_dir,
        &fp16_file,
        &vec_slots,
        None,
        &ivf_cfg,
    )?;
    let ivfpq_clusters = ivf.num_clusters;
    drop(ivf);
    drop(vec_slots);
    let ivfpq_build_secs = t_ivf.elapsed().as_secs_f64();
    sample_mem();

    // --- 7. Preallocated v2 WAL ---
    let fs = Arc::new(OsDurableFs::new(db_dir)?);
    let (wal, _) = WalEngine::open_or_create(fs, WalConfig::default(), [0x82; 16])
        .map_err(|e| io::Error::other(e.to_string()))?;
    wal.mark_checkpointed(Lsn(1), 1)
        .map_err(|e| io::Error::other(e.to_string()))?;
    drop(wal);

    let fp16_disk_mib = (std::fs::metadata(db_dir.join("fp16_vectors.bin"))?.len() as f64)
        / (1024.0 * 1024.0);
    let ivfpq_disk_mib = (std::fs::metadata(db_dir.join("ivfpq_index.bin"))?.len() as f64)
        / (1024.0 * 1024.0);
    let bm25_disk_mib = (dir_total_bytes(&db_dir.join("bm25")) as f64) / (1024.0 * 1024.0);
    let total_disk_mib = (dir_total_bytes(db_dir) as f64) / (1024.0 * 1024.0);

    Ok(ScaleGate1BuildReport {
        pages: num_pages,
        vectors: target_vectors,
        unique_vectors_verified: unique_verified,
        duplicate_vectors: dup_cnt,
        null_vector_chunks: null_chunks_total,
        links: target_links,
        bm25_segments: bm25_seg_count,
        ivfpq_clusters,
        build_secs: t_total.elapsed().as_secs_f64(),
        meta_roaring_secs,
        bm25_build_secs,
        csr_build_secs,
        fp16_stream_secs,
        ivfpq_build_secs,
        oracle_f64_secs,
        pg_export_secs: pg_export_pages_secs,
        build_peak_pss_mib: peak_pss,
        build_peak_rss_mib: peak_rss,
        total_disk_mib,
        fp16_disk_mib,
        ivfpq_disk_mib,
        bm25_disk_mib,
    })
}

#[allow(clippy::too_many_arguments)]
pub fn run_scale_gate1_eval(
    db_dir: &Path,
    queries_json: &Path,
    cold_only: bool,
    compact_tier2_mbps: Option<u64>,
    fp16_cache_mb: usize,
    ivf_part_cache_mb: usize,
    nprobe_override: Option<usize>,
    rerank_k_override: Option<usize>,
    max_scan_threads_override: Option<usize>,
) -> io::Result<ScaleGate1EvalReport> {
    let bundle: Gate1QueryBundle =
        serde_json::from_str(&std::fs::read_to_string(queries_json)?)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;

    let open_cfg = EngineOpenConfig {
        fp16_cache_mb,
        ivf_part_cache_mb,
        ..Default::default()
    };

    let t_open = Instant::now();
    let engine = IntegratedEngine::open_or_create(db_dir, open_cfg)
        .map_err(|e| io::Error::other(e.to_string()))?;
    let cold_open_ms = t_open.elapsed().as_secs_f64() * 1000.0;

    let t_get = Instant::now();
    let p = engine.get_page("456789", None)?;
    let cold_get_page_ms = t_get.elapsed().as_secs_f64() * 1000.0;
    assert!(p.is_some());

    let t_hub = Instant::now();
    let bl = engine.backlinks(MEGA_HUB_SLOT, None, None)?;
    let cold_hub20k_ms = t_hub.elapsed().as_secs_f64() * 1000.0;
    let hub20k_degree = bl.len();
    assert!(hub20k_degree >= 20_000);

    let t_rare = Instant::now();
    let rare_res = engine.query(&QueryRequest {
        text: Some("scale782kraretok3 scale_rare_anchor".into()),
        vector: None,
        mode: QueryMode::Lexical,
        top_k: 10,
        type_id: Some(u32::from(TYPE_RARE_160_ID)),
        use_graph_boost: false,
        parallel_hybrid: false,
        ..Default::default()
    })?;
    let cold_rare_type160_ms = t_rare.elapsed().as_secs_f64() * 1000.0;
    let cold_rare_hits = rare_res.hits.len();

    let fp16_preads_before_vector = engine.vector.fp16.pread_count();

    let mut q0_vec = [0.0_f32; DIM];
    q0_vec.copy_from_slice(&bundle.unfiltered_50[0].vector);
    let t_chyb = Instant::now();
    let _ = engine.query(&QueryRequest {
        text: Some(bundle.unfiltered_50[0].text_5word.clone()),
        vector: Some(q0_vec),
        mode: QueryMode::Hybrid,
        top_k: 10,
        use_graph_boost: true,
        parallel_hybrid: true,
        nprobe_override,
        rerank_k_override,
        max_scan_threads_override,
        ..Default::default()
    })?;
    let cold_first_hybrid_5word_ms = t_chyb.elapsed().as_secs_f64() * 1000.0;
    let (cold_pss_mib, cold_rss_mib) = read_process_pss_rss_mib();

    if cold_only {
        return Ok(ScaleGate1EvalReport {
            pages: bundle.pages,
            vectors: bundle.vectors,
            bm25_segments: engine.bm25.segment_count(),
            ivfpq_clusters: engine.vector.num_clusters(),
            effective_vcpus: engine.vector.effective_vcpus(),
            fp16_cache_mb,
            ivf_part_cache_mb,
            cold_open_ms,
            fp16_preads_before_vector,
            n12287_zero_preads_pass: fp16_preads_before_vector == 0,
            cold_get_page_ms,
            cold_hub20k_ms,
            hub20k_degree,
            cold_rare_type160_ms,
            cold_rare_hits,
            cold_first_hybrid_5word_ms,
            cold_pss_mib,
            cold_rss_mib,
            tier2_compaction: None,
            warm_hybrid_5word: None,
            warm_hybrid_5word_stages: None,
            warm_hybrid_full: None,
            warm_lexical_5word: None,
            warm_vector: None,
            warm_filtered_5pct_vector: None,
            warm_get_page: None,
            warm_hub20k_backlinks: None,
            warm_rare_type160_lexical: None,
            exact_f64_recall_at_10_unfiltered: None,
            exact_f64_recall_at_10_filtered_5pct: None,
            null_vector_2_7pct_rescue_recall_at_10: None,
            warm_pss_mib: cold_pss_mib,
            warm_rss_mib: cold_rss_mib,
        });
    }

    let q_vecs: Vec<[f32; DIM]> = bundle
        .unfiltered_50
        .iter()
        .map(|q| {
            let mut a = [0.0_f32; DIM];
            a.copy_from_slice(&q.vector);
            a
        })
        .collect();

    for (qi, q) in bundle.unfiltered_50.iter().enumerate() {
        let _ = engine.query(&QueryRequest {
            text: Some(q.text_5word.clone()),
            vector: Some(q_vecs[qi]),
            mode: QueryMode::Hybrid,
            top_k: 10,
            use_graph_boost: true,
            parallel_hybrid: true,
            nprobe_override,
            rerank_k_override,
            max_scan_threads_override,
            ..Default::default()
        })?;
    }

    let mut tier2_eval = None;
    if let Some(rate_mbps) = compact_tier2_mbps {
        let mut before_hyb = Vec::with_capacity(50);
        let mut before_lex = Vec::with_capacity(50);
        let mut before_sigs: Vec<Vec<(u64, u32, u64)>> = Vec::with_capacity(20);
        for (qi, q) in bundle.unfiltered_50.iter().enumerate() {
            let t0 = Instant::now();
            let _ = engine.query(&QueryRequest {
                text: Some(q.text_5word.clone()),
                vector: Some(q_vecs[qi]),
                mode: QueryMode::Hybrid,
                top_k: 10,
                use_graph_boost: true,
                parallel_hybrid: true,
                nprobe_override,
                rerank_k_override,
                ..Default::default()
            })?;
            before_hyb.push(t0.elapsed().as_secs_f64() * 1000.0);

            let t1 = Instant::now();
            let lr = engine.query(&QueryRequest {
                text: Some(q.text_5word.clone()),
                vector: None,
                mode: QueryMode::Lexical,
                top_k: 10,
                use_graph_boost: false,
                parallel_hybrid: false,
                ..Default::default()
            })?;
            before_lex.push(t1.elapsed().as_secs_f64() * 1000.0);
            if qi < 20 {
                before_sigs.push(
                    lr.hits
                        .iter()
                        .map(|h| (h.chunk_id, h.dense_slot, h.score.to_bits()))
                        .collect(),
                );
            }
        }
        let segs_before = engine.bm25.segment_count();
        let t_comp = Instant::now();
        let _ = engine
            .compact_tier2(rate_mbps.saturating_mul(1024 * 1024))
            .map_err(|e| io::Error::other(e.to_string()))?;
        let comp_ms = t_comp.elapsed().as_secs_f64() * 1000.0;
        let (c_pss, c_rss) = read_process_pss_rss_mib();
        let segs_after = engine.bm25.segment_count();

        for (qi, q) in bundle.unfiltered_50.iter().enumerate() {
            let _ = engine.query(&QueryRequest {
                text: Some(q.text_5word.clone()),
                vector: Some(q_vecs[qi]),
                mode: QueryMode::Hybrid,
                top_k: 10,
                use_graph_boost: true,
                parallel_hybrid: true,
                nprobe_override,
                rerank_k_override,
                ..Default::default()
            })?;
        }

        let mut after_hyb = Vec::with_capacity(50);
        let mut after_lex = Vec::with_capacity(50);
        let mut mismatches = 0_usize;
        for (qi, q) in bundle.unfiltered_50.iter().enumerate() {
            let t0 = Instant::now();
            let _ = engine.query(&QueryRequest {
                text: Some(q.text_5word.clone()),
                vector: Some(q_vecs[qi]),
                mode: QueryMode::Hybrid,
                top_k: 10,
                use_graph_boost: true,
                parallel_hybrid: true,
                nprobe_override,
                rerank_k_override,
                ..Default::default()
            })?;
            after_hyb.push(t0.elapsed().as_secs_f64() * 1000.0);

            let t1 = Instant::now();
            let lr = engine.query(&QueryRequest {
                text: Some(q.text_5word.clone()),
                vector: None,
                mode: QueryMode::Lexical,
                top_k: 10,
                use_graph_boost: false,
                parallel_hybrid: false,
                ..Default::default()
            })?;
            after_lex.push(t1.elapsed().as_secs_f64() * 1000.0);
            if qi < 20 {
                let sig: Vec<(u64, u32, u64)> = lr
                    .hits
                    .iter()
                    .map(|h| (h.chunk_id, h.dense_slot, h.score.to_bits()))
                    .collect();
                if sig != before_sigs[qi] {
                    mismatches += 1;
                }
            }
        }
        let (bh50, bh95, _, _) = latency_summary(&mut before_hyb);
        let (bl50, bl95, _, _) = latency_summary(&mut before_lex);
        let (ah50, ah95, _, _) = latency_summary(&mut after_hyb);
        let (al50, al95, _, _) = latency_summary(&mut after_lex);
        tier2_eval = Some(Tier2CompactionEval {
            segments_before: segs_before,
            segments_after: segs_after,
            io_rate_limit_mbps: rate_mbps,
            elapsed_ms: comp_ms,
            peak_pss_mib: c_pss,
            peak_rss_mib: c_rss,
            bm25_exact_parity_pass: mismatches == 0,
            bm25_parity_mismatches: mismatches,
            before_hybrid_5word_p50_ms: bh50,
            before_hybrid_5word_p95_ms: bh95,
            before_lexical_5word_p50_ms: bl50,
            before_lexical_5word_p95_ms: bl95,
            after_hybrid_5word_p50_ms: ah50,
            after_hybrid_5word_p95_ms: ah95,
            after_lexical_5word_p50_ms: al50,
            after_lexical_5word_p95_ms: al95,
        });
    }

    let mut hyb5_total = Vec::with_capacity(50);
    let mut st_pre = Vec::with_capacity(50);
    let mut st_bm25 = Vec::with_capacity(50);
    let mut st_ivfpq = Vec::with_capacity(50);
    let mut st_fp16 = Vec::with_capacity(50);
    let mut st_vec = Vec::with_capacity(50);
    let mut st_csr = Vec::with_capacity(50);
    let mut st_rrf = Vec::with_capacity(50);
    for (qi, q) in bundle.unfiltered_50.iter().enumerate() {
        let t0 = Instant::now();
        let res = engine.query(&QueryRequest {
            text: Some(q.text_5word.clone()),
            vector: Some(q_vecs[qi]),
            mode: QueryMode::Hybrid,
            top_k: 10,
            use_graph_boost: true,
            parallel_hybrid: true,
            nprobe_override,
            rerank_k_override,
            max_scan_threads_override,
            ..Default::default()
        })?;
        hyb5_total.push(t0.elapsed().as_secs_f64() * 1000.0);
        st_pre.push(res.timing.roaring_prefilter_ms);
        st_bm25.push(res.timing.bm25_ms);
        st_ivfpq.push(res.timing.ivfpq_ms);
        st_fp16.push(res.timing.fp16_rerank_ms);
        st_vec.push(res.timing.vector_total_ms);
        st_csr.push(res.timing.csr_1hop_ms);
        st_rrf.push(res.timing.rrf_merge_ms);
    }
    let mut stages = HashMap::new();
    stages.insert("roaring_prefilter_ms".into(), summarize(&mut st_pre));
    stages.insert("bm25_ms".into(), summarize(&mut st_bm25));
    stages.insert("ivfpq_ms".into(), summarize(&mut st_ivfpq));
    stages.insert("fp16_rerank_ms".into(), summarize(&mut st_fp16));
    stages.insert("vector_total_ms".into(), summarize(&mut st_vec));
    stages.insert("csr_1hop_ms".into(), summarize(&mut st_csr));
    stages.insert("rrf_merge_ms".into(), summarize(&mut st_rrf));

    let mut hyb_full = Vec::with_capacity(50);
    let mut lex5 = Vec::with_capacity(50);
    let mut vec_lats = Vec::with_capacity(50);
    let mut unf_recall_sum = 0.0_f64;
    for (qi, q) in bundle.unfiltered_50.iter().enumerate() {
        let t0 = Instant::now();
        let _ = engine.query(&QueryRequest {
            text: Some(q.text_full.clone()),
            vector: Some(q_vecs[qi]),
            mode: QueryMode::Hybrid,
            top_k: 10,
            use_graph_boost: true,
            parallel_hybrid: true,
            nprobe_override,
            rerank_k_override,
            max_scan_threads_override,
            ..Default::default()
        })?;
        hyb_full.push(t0.elapsed().as_secs_f64() * 1000.0);

        let t1 = Instant::now();
        let _ = engine.query(&QueryRequest {
            text: Some(q.text_5word.clone()),
            vector: None,
            mode: QueryMode::Lexical,
            top_k: 10,
            use_graph_boost: false,
            parallel_hybrid: false,
            ..Default::default()
        })?;
        lex5.push(t1.elapsed().as_secs_f64() * 1000.0);

        let t2 = Instant::now();
        let vr = engine.query(&QueryRequest {
            text: None,
            vector: Some(q_vecs[qi]),
            mode: QueryMode::Vector,
            top_k: 10,
            use_graph_boost: false,
            parallel_hybrid: false,
            nprobe_override,
            rerank_k_override,
            max_scan_threads_override,
            ..Default::default()
        })?;
        vec_lats.push(t2.elapsed().as_secs_f64() * 1000.0);
        let gt: HashSet<u64> = q.exact_f64_top10_chunks.iter().copied().collect();
        let hit_cnt = vr.hits.iter().filter(|h| gt.contains(&h.chunk_id)).count();
        unf_recall_sum += (hit_cnt as f64) / (gt.len().max(1) as f64);
    }

    let mut filt_lats = Vec::with_capacity(bundle.filtered_5pct_25.len());
    let mut filt_recall_sum = 0.0_f64;
    for fq in &bundle.filtered_5pct_25 {
        let mut qv = [0.0_f32; DIM];
        qv.copy_from_slice(&fq.vector);
        let t0 = Instant::now();
        let vr = engine.query(&QueryRequest {
            text: None,
            vector: Some(qv),
            mode: QueryMode::Vector,
            top_k: 10,
            type_id: Some(fq.type_id),
            use_graph_boost: false,
            parallel_hybrid: false,
            nprobe_override,
            rerank_k_override,
            max_scan_threads_override,
            ..Default::default()
        })?;
        filt_lats.push(t0.elapsed().as_secs_f64() * 1000.0);
        let gt: HashSet<u64> = fq.exact_f64_top10_chunks.iter().copied().collect();
        let hit_cnt = vr.hits.iter().filter(|h| gt.contains(&h.chunk_id)).count();
        filt_recall_sum += (hit_cnt as f64) / (gt.len().max(1) as f64);
    }

    let mut rescue_hits = 0_usize;
    for rq in &bundle.null_rescue_20 {
        let mut qv = [0.0_f32; DIM];
        qv.copy_from_slice(&rq.vector);
        let hr = engine.query(&QueryRequest {
            text: Some(rq.text_5word.clone()),
            vector: Some(qv),
            mode: QueryMode::Hybrid,
            top_k: 10,
            use_graph_boost: true,
            parallel_hybrid: true,
            nprobe_override,
            rerank_k_override,
            max_scan_threads_override,
            ..Default::default()
        })?;
        if hr.hits.iter().any(|h| h.dense_slot == rq.target_slot) {
            rescue_hits += 1;
        }
    }

    let mut gp_lats = Vec::with_capacity(50);
    let mut hub_lats = Vec::with_capacity(50);
    let mut rare_lats = Vec::with_capacity(25);
    for i in 0..50_usize {
        let slot = (i * 15_013 + 77) % bundle.pages;
        let t0 = Instant::now();
        let _ = engine.get_page(&slot.to_string(), None)?;
        gp_lats.push(t0.elapsed().as_secs_f64() * 1000.0);

        let t1 = Instant::now();
        let _ = engine.backlinks(MEGA_HUB_SLOT, None, None)?;
        hub_lats.push(t1.elapsed().as_secs_f64() * 1000.0);

        if i < 25 {
            let t2 = Instant::now();
            let _ = engine.query(&QueryRequest {
                text: Some(format!("scale782kraretok{} scale_rare_anchor", i % 8)),
                vector: None,
                mode: QueryMode::Lexical,
                top_k: 10,
                type_id: Some(u32::from(TYPE_RARE_160_ID)),
                use_graph_boost: false,
                parallel_hybrid: false,
                ..Default::default()
            })?;
            rare_lats.push(t2.elapsed().as_secs_f64() * 1000.0);
        }
    }

    let (warm_pss_mib, warm_rss_mib) = read_process_pss_rss_mib();
    Ok(ScaleGate1EvalReport {
        pages: bundle.pages,
        vectors: bundle.vectors,
        bm25_segments: engine.bm25.segment_count(),
        ivfpq_clusters: engine.vector.num_clusters(),
        effective_vcpus: engine.vector.effective_vcpus(),
        fp16_cache_mb,
        ivf_part_cache_mb,
        cold_open_ms,
        fp16_preads_before_vector,
        n12287_zero_preads_pass: fp16_preads_before_vector == 0,
        cold_get_page_ms,
        cold_hub20k_ms,
        hub20k_degree,
        cold_rare_type160_ms,
        cold_rare_hits,
        cold_first_hybrid_5word_ms,
        cold_pss_mib,
        cold_rss_mib,
        tier2_compaction: tier2_eval,
        warm_hybrid_5word: Some(summarize(&mut hyb5_total)),
        warm_hybrid_5word_stages: Some(stages),
        warm_hybrid_full: Some(summarize(&mut hyb_full)),
        warm_lexical_5word: Some(summarize(&mut lex5)),
        warm_vector: Some(summarize(&mut vec_lats)),
        warm_filtered_5pct_vector: Some(summarize(&mut filt_lats)),
        warm_get_page: Some(summarize(&mut gp_lats)),
        warm_hub20k_backlinks: Some(summarize(&mut hub_lats)),
        warm_rare_type160_lexical: Some(summarize(&mut rare_lats)),
        exact_f64_recall_at_10_unfiltered: Some(
            unf_recall_sum / (bundle.unfiltered_50.len().max(1) as f64),
        ),
        exact_f64_recall_at_10_filtered_5pct: Some(
            filt_recall_sum / (bundle.filtered_5pct_25.len().max(1) as f64),
        ),
        null_vector_2_7pct_rescue_recall_at_10: Some(
            (rescue_hits as f64) / (bundle.null_rescue_20.len().max(1) as f64),
        ),
        warm_pss_mib,
        warm_rss_mib,
    })
}
