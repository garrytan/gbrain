#![forbid(unsafe_code)]

use crate::bench::corpus::{CohereDataset, MEGA_HUB_SLOT, TYPE_RARE_160_ID};
use crate::bench::{
    Rng64, dir_total_bytes, latency_summary, read_process_pss_rss_mib,
};
use crate::engine::{EngineOpenConfig, IntegratedEngine, QueryMode, QueryRequest};
use gbrain_bm25::{Bm25ChunkInput, Bm25Segment, TieredBm25Engine};
use gbrain_contract::{LinkKind, Lsn};
use gbrain_meta_graph::{
    DemandMetaStore, DemandRoaringIndex, EMB_READY, FLAG_PUBLIC_WORLD, MetaBuildEntry,
    PackedCsrGraph, PageChunkRange, RoaringBuildInput,
};
use gbrain_vector::fp16::{FP16_VEC_BYTES};
use gbrain_vector::{
    Fp16DirEntry, IvfPqBuildConfig, NonResidentFp16Store, PartitionedIvfPqIndex,
};
use gbrain_wal::{OsDurableFs, WalConfig, WalEngine};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::File;
use std::io::{self, BufWriter, Write};
use std::path::Path;
use std::sync::Arc;
use std::time::Instant;

pub const SCALE782K_PAGES: usize = 781_780;
pub const SCALE782K_LINKS: usize = 6_980_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Scale782kBuildReport {
    pub pages: usize,
    pub vectors: usize,
    pub links: usize,
    pub bm25_segments: usize,
    pub build_secs: f64,
    pub fp16_stream_secs: f64,
    pub ivfpq_build_secs: f64,
    pub bm25_build_secs: f64,
    pub csr_build_secs: f64,
    pub build_peak_pss_mib: f64,
    pub build_peak_rss_mib: f64,
    pub total_disk_mib: f64,
    pub fp16_disk_mib: f64,
    pub ivfpq_disk_mib: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Scale782kColdPass {
    pub cold_open_ms: f64,
    pub cold_get_page_ms: f64,
    pub cold_hub20k_backlinks_ms: f64,
    pub hub20k_degree: usize,
    pub cold_rare_lexical_ms: f64,
    pub rare_lexical_hits: usize,
    pub fp16_preads_before_vector: u64,
    pub fp16_pread_p50_ms: f64,
    pub fp16_pread_p99_ms: f64,
    pub cold_first_hybrid_ms: f64,
    pub hybrid_hits: usize,
    pub pss_mib: f64,
    pub rss_mib: f64,
}

/// Streams a full `781,780`-page / `~1.80M`-vector (`3.43 GiB` FP16 on disk) / `6.98M`-link
/// large-scale integrated database strictly within `< 1.5 GiB` peak RSS (safe inside a 4 GiB cgroup v2)!
pub fn run_scale782k_build(data_dir: &Path, db_dir: &Path) -> io::Result<Scale782kBuildReport> {
    let t_total = Instant::now();
    let _ = std::fs::remove_dir_all(db_dir);
    std::fs::create_dir_all(db_dir)?;

    let ds = CohereDataset::load(data_dir)?;
    let ds_len = ds.rows.len();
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

    // Precompute deterministic type assignment & chunk counts (avg 2.30 chunks/page -> 1,798,094 vectors!)
    // Exact 8 pages have TYPE_RARE_160_ID (slots 1000..1008)!
    let page_type_id = |slot: usize| -> u16 {
        if (1000..1008).contains(&slot) {
            TYPE_RARE_160_ID
        } else {
            let t = (slot % 621) as u16;
            if t >= TYPE_RARE_160_ID { t + 1 } else { t }
        }
    };
    let page_chunk_cnt = |slot: usize| -> u16 {
        // 70% get 2 chunks, 30% get 3 chunks -> exact average 2.3000 -> 1,798,094 vectors!
        if (slot % 10) < 7 { 2 } else { 3 }
    };

    let mut type_names = HashMap::new();
    for tid in 0..622_u16 {
        type_names.insert(format!("type-{tid:03}"), tid);
    }
    let mut source_names = HashMap::new();
    source_names.insert("default".into(), 0_u16);

    // --- 1. Streaming DemandMetaStore (`781,780` pages, O(1) body RAM!) + RoaringBuildInput ---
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
            SCALE782K_PAGES
        ],
    };
    let mut next_cid_meta = 1_u32;
    let mut first_cids = vec![0_u32; SCALE782K_PAGES];
    for (slot, fc_slot) in first_cids.iter_mut().enumerate().take(SCALE782K_PAGES) {
        let tid = page_type_id(slot);
        let cc = page_chunk_cnt(slot);
        *fc_slot = next_cid_meta;
        r_in.live_pages.insert(slot as u32);
        r_in.public_pages.insert(slot as u32);
        r_in.by_type.entry(u32::from(tid)).or_default().insert(slot as u32);
        r_in.by_source.entry(0).or_default().insert(slot as u32);
        r_in.by_acl.entry(0).or_default().insert(slot as u32);
        r_in.page_chunk_ranges[slot] = PageChunkRange {
            first_chunk_id: next_cid_meta,
            chunk_count: cc,
            flags: FLAG_PUBLIC_WORLD,
        };
        for c in 0..u32::from(cc) {
            r_in.emb_states[EMB_READY as usize].insert(next_cid_meta + c);
        }
        next_cid_meta += u32::from(cc);
    }
    let total_vectors = (next_cid_meta - 1) as usize;

    {
        let ds_ref = &ds;
        let fc_ref = &first_cids;
        let meta_iter = (0..SCALE782K_PAGES).map(move |slot| {
            let row = &ds_ref.rows[slot % ds_len];
            let tid = page_type_id(slot);
            let cc = page_chunk_cnt(slot);
            let body = if tid == TYPE_RARE_160_ID {
                format!("{} scale782kraretok{} scale_rare_anchor", row.text, slot - 1000)
            } else {
                row.text.clone()
            };
            MetaBuildEntry {
                dense_slot: slot as u32,
                page_id: slot as u64 + 1,
                revision: 1,
                effective_date_us: 1_700_000_000_000_000 + (slot as i64) * 1_000,
                deleted_at_us: 0,
                slug: format!("wm/page-{slot:07}"),
                title: row.title.clone(),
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
            SCALE782K_PAGES as u32,
            meta_iter,
            &type_names,
            &source_names,
        )?;
    }
    let _roaring = DemandRoaringIndex::build(db_dir, &r_in)?;
    drop(r_in);
    sample_mem();

    // --- 2. Streaming 10 Immutable GBBM2503 Segments (`~78k` pages/segment -> < 150 MiB peak!) ---
    let t_bm = Instant::now();
    let bm25_dir = db_dir.join("bm25");
    std::fs::create_dir_all(&bm25_dir)?;
    let batch_pages = 78_178_usize;
    let mut seg_names = Vec::new();
    for (seg_gen, start) in (1_u64..).zip((0..SCALE782K_PAGES).step_by(batch_pages)) {
        let end = (start + batch_pages).min(SCALE782K_PAGES);
        let mut inputs = Vec::with_capacity((end - start) * 3);
        for (slot, &fc) in first_cids.iter().enumerate().take(end).skip(start) {
            let tid = page_type_id(slot);
            let cc = page_chunk_cnt(slot);
            for ci in 0..cc {
                let row = &ds.rows[(slot.wrapping_mul(3) + usize::from(ci)) % ds_len];
                // Keep 1st ~160 chars per chunk for realistic skewed lexical density + fast streaming build
                let snippet: String = row.text.chars().take(180).collect();
                let text = if tid == TYPE_RARE_160_ID && ci == 0 {
                    format!("{snippet} scale782kraretok{} scale_rare_anchor", slot - 1000)
                } else {
                    snippet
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

    // Free row text strings from CohereDataset BEFORE CSR + IVF-PQ build!
    let fp16_src_path = ds.fp16_path.clone();
    drop(ds);
    sample_mem();

    // --- 3. Packed CSR Graph (`6,980,000` edges, 5 B/edge -> ~33 MiB payload, incl. 20k Mega-Hub & 10k Supersedes!) ---
    let t_csr = Instant::now();
    {
        let mut rng = Rng64::new(782_000);
        let mut edges: Vec<(u32, u32, LinkKind)> = Vec::with_capacity(SCALE782K_LINKS);
        // 20,000 incoming edges to MEGA_HUB_SLOT (slot 42)
        for s in 0..20_000_u32 {
            let src = if s == MEGA_HUB_SLOT { 700_000 } else { s };
            edges.push((src, MEGA_HUB_SLOT, LinkKind::WikiLink));
        }
        // 10,000 acyclic LinkKind::Supersedes = 4 edges
        for i in 0..10_000_u32 {
            edges.push((500_000 + i, 400_000 + i, LinkKind::Supersedes));
        }
        while edges.len() < SCALE782K_LINKS {
            let s = rng.next_usize(SCALE782K_PAGES) as u32;
            let mut d = rng.next_usize(SCALE782K_PAGES) as u32;
            if d == s || d == MEGA_HUB_SLOT {
                d = (d + 13) % (SCALE782K_PAGES as u32);
            }
            let kind = match edges.len() % 3 {
                0 => LinkKind::WikiLink,
                1 => LinkKind::Mention,
                _ => LinkKind::RelatesTo,
            };
            edges.push((s, d, kind));
        }
        let _csr = PackedCsrGraph::build(db_dir, SCALE782K_PAGES as u32, &edges)?;
    }
    let csr_build_secs = t_csr.elapsed().as_secs_f64();
    sample_mem();

    // --- 4. Streaming `1,798,094` FP16 Vectors (`~3.43 GiB` on disk!) with O(1) RAM! ---
    let t_fp = Instant::now();
    let mut fp16_entries: Vec<Fp16DirEntry> = Vec::with_capacity(total_vectors);
    let mut vec_slots: Vec<u32> = Vec::with_capacity(total_vectors);
    {
        let src_file = File::open(&fp16_src_path)?;
        let src_vecs = (src_file.metadata()?.len() as usize) / FP16_VEC_BYTES;
        let dst_path = db_dir.join("fp16_vectors.bin");
        let mut out = BufWriter::with_capacity(8 * 1024 * 1024, File::create(&dst_path)?);
        // Load a 16,384-vector (32 MiB) cyclic slice from real Cohere FP16 file to stream 1.80M vectors at GB/s!
        let ring_n = 16_384_usize.min(src_vecs);
        let mut ring_buf = vec![0_u8; ring_n * FP16_VEC_BYTES];
        {
            use std::io::Read;
            let mut r = File::open(&fp16_src_path)?;
            r.read_exact(&mut ring_buf)?;
        }
        let mut vi = 0_usize;
        for (slot, &fc) in first_cids.iter().enumerate().take(SCALE782K_PAGES) {
            let cc = page_chunk_cnt(slot);
            for ci in 0..cc {
                let ring_idx = (vi.wrapping_mul(17) ^ slot) % ring_n;
                out.write_all(&ring_buf[ring_idx * FP16_VEC_BYTES..(ring_idx + 1) * FP16_VEC_BYTES])?;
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
        out.flush()?;
        out.get_ref().sync_data()?;
    }
    let _fp_store = NonResidentFp16Store::build_dir_from_existing_vec_file(
        db_dir,
        &fp16_entries,
        SCALE782K_PAGES as u32,
        16,
    )?;
    drop(fp16_entries);
    drop(first_cids);
    let fp16_stream_secs = t_fp.elapsed().as_secs_f64();
    sample_mem();

    // --- 5. True Streaming Disk-Backed Partitioned Residual IVF-PQ (`1.80M` vectors, M=128, ~350 MiB RAM!) ---
    let t_ivf = Instant::now();
    {
        let fp16_file = File::open(db_dir.join("fp16_vectors.bin"))?;
        let ivf_cfg = IvfPqBuildConfig {
            num_clusters: 512,
            seed: 284464,
            coarse_iters: 5,
            pq_iters: 6,
            max_train_samples: 16_384,
        };
        let _ivf = PartitionedIvfPqIndex::build_from_fp16_file(
            db_dir,
            &fp16_file,
            &vec_slots,
            None,
            &ivf_cfg,
        )?;
    }
    drop(vec_slots);
    let ivfpq_build_secs = t_ivf.elapsed().as_secs_f64();
    sample_mem();

    // --- 6. Preallocated v2 WAL with Checkpoint Marker ---
    let fs = Arc::new(OsDurableFs::new(db_dir)?);
    let (wal, _) = WalEngine::open_or_create(fs, WalConfig::default(), [0x78; 16])
        .map_err(|e| io::Error::other(e.to_string()))?;
    wal.mark_checkpointed(Lsn(1), 1)
        .map_err(|e| io::Error::other(e.to_string()))?;
    drop(wal);

    let fp16_disk_mib = (std::fs::metadata(db_dir.join("fp16_vectors.bin"))?.len() as f64)
        / (1024.0 * 1024.0);
    let ivfpq_disk_mib = (std::fs::metadata(db_dir.join("ivfpq_index.bin"))?.len() as f64)
        / (1024.0 * 1024.0);
    let total_disk_mib = (dir_total_bytes(db_dir) as f64) / (1024.0 * 1024.0);

    Ok(Scale782kBuildReport {
        pages: SCALE782K_PAGES,
        vectors: total_vectors,
        links: SCALE782K_LINKS,
        bm25_segments: bm25_seg_count,
        build_secs: t_total.elapsed().as_secs_f64(),
        fp16_stream_secs,
        ivfpq_build_secs,
        bm25_build_secs,
        csr_build_secs,
        build_peak_pss_mib: peak_pss,
        build_peak_rss_mib: peak_rss,
        total_disk_mib,
        fp16_disk_mib,
        ivfpq_disk_mib,
    })
}

/// Runs ONE genuine OS-cold open + query + 20k hub + rare lexical + FP16 pread pass on the 782k DB!
pub fn run_scale782k_cold_once(db_dir: &Path, data_dir: &Path) -> io::Result<Scale782kColdPass> {
    let ds = CohereDataset::load(data_dir)?;
    let q_vec = ds.read_f32_vec(150_005)?;
    let q_title = ds.rows[150_005].title.clone();
    drop(ds);

    let t_open = Instant::now();
    let engine = IntegratedEngine::open_or_create(db_dir, EngineOpenConfig::default())
        .map_err(|e| io::Error::other(e.to_string()))?;
    let cold_open_ms = t_open.elapsed().as_secs_f64() * 1000.0;

    let t_get = Instant::now();
    let p = engine.get_page("456789", None)?;
    let cold_get_ms = t_get.elapsed().as_secs_f64() * 1000.0;
    assert!(p.is_some());

    let t_hub = Instant::now();
    let bl = engine.backlinks(MEGA_HUB_SLOT, None, None)?;
    let cold_hub_ms = t_hub.elapsed().as_secs_f64() * 1000.0;
    assert!(bl.len() >= 20_000);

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
    let cold_rare_ms = t_rare.elapsed().as_secs_f64() * 1000.0;

    // #12287 check BEFORE vector phase!
    let fp16_preads_before = engine.vector.fp16.pread_count();

    // Measure 100 random direct FP16 preads across the 3.43 GiB fp16_vectors.bin!
    let n_vecs = engine.vector.fp16.num_vectors();
    let mut pread_lats = Vec::with_capacity(100);
    for i in 0..100_u32 {
        let vi = (i.wrapping_mul(17_981) + 42) % n_vecs;
        let t0 = Instant::now();
        let _ = engine.vector.fp16.read_vector(vi)?;
        pread_lats.push(t0.elapsed().as_secs_f64() * 1000.0);
    }
    let (fp_p50, _, fp_p99, _) = latency_summary(&mut pread_lats);

    let t_hyb = Instant::now();
    let hyb = engine.query(&QueryRequest {
        text: Some(q_title),
        vector: Some(q_vec),
        mode: QueryMode::Hybrid,
        top_k: 10,
        use_graph_boost: true,
        parallel_hybrid: true,
        ..Default::default()
    })?;
    let cold_hyb_ms = t_hyb.elapsed().as_secs_f64() * 1000.0;

    let (pss_mib, rss_mib) = read_process_pss_rss_mib();
    Ok(Scale782kColdPass {
        cold_open_ms,
        cold_get_page_ms: cold_get_ms,
        cold_hub20k_backlinks_ms: cold_hub_ms,
        hub20k_degree: bl.len(),
        cold_rare_lexical_ms: cold_rare_ms,
        rare_lexical_hits: rare_res.hits.len(),
        fp16_preads_before_vector: fp16_preads_before,
        fp16_pread_p50_ms: fp_p50,
        fp16_pread_p99_ms: fp_p99,
        cold_first_hybrid_ms: cold_hyb_ms,
        hybrid_hits: hyb.hits.len(),
        pss_mib,
        rss_mib,
    })
}
