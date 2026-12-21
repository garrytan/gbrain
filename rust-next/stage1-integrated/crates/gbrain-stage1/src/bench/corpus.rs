#![forbid(unsafe_code)]

use crate::bench::Rng64;
use crate::engine::{BulkBuildChunk, BulkBuildPage, EngineOpenConfig, IntegratedEngine};
use gbrain_contract::{EdgeDeltaOp, LinkKind, PackedEdgeDelta};
use gbrain_meta_graph::{EMB_EMPTY, EMB_NULL, EMB_PENDING, EMB_QUARANTINED, EMB_READY};
use gbrain_vector::fp16::{DIM, FP16_VEC_BYTES, decode_fp16_bytes_into_f32};
use gbrain_vector::{IvfPqBuildConfig, dot_fp16_bytes_f64};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{self, Read};
use std::os::unix::fs::FileExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub const CORPUS_SEED: u64 = 284464;
pub const LIVE_PAGES_100K: usize = 100_000;
pub const DELETED_PAGES_100K: usize = 260;
pub const TOTAL_TYPES: usize = 622;
pub const TYPE_TOP1_ID: u16 = 0; // 13.90%
pub const TYPE_001_ID: u16 = 1; // 9.2%
pub const TYPE_005_ID: u16 = 5; // 4.7%
pub const TYPE_MID_ID: u16 = 12; // 3.2%
pub const TYPE_RARE_160_ID: u16 = 160; // 8 pages
pub const MEGA_HUB_SLOT: u32 = 42;
pub const HUB_306_SLOT: u32 = 100;

#[derive(Debug, Clone)]
pub struct CohereRowMeta {
    pub row_idx: usize,
    pub article_id: u32,
    pub para_idx: u16,
    pub title: String,
    pub text: String,
}

/// Loader for `<corpus-dir>/cohere_300k_{fp16,meta}.bin`.
pub struct CohereDataset {
    pub fp16_path: PathBuf,
    pub fp16_file: File,
    pub rows: Vec<CohereRowMeta>,
}

impl CohereDataset {
    pub fn load(data_dir: &Path) -> io::Result<Self> {
        let fp16_path = data_dir.join("cohere_300k_fp16.bin");
        let meta_path = data_dir.join("cohere_300k_meta.bin");
        let fp16_file = File::open(&fp16_path)?;
        let mut mf = io::BufReader::new(File::open(&meta_path)?);
        let mut cnt_b = [0_u8; 4];
        mf.read_exact(&mut cnt_b)?;
        let total = u32::from_le_bytes(cnt_b) as usize;
        let mut rows = Vec::with_capacity(total);
        let mut hdr = [0_u8; 12];
        for row_idx in 0..total {
            mf.read_exact(&mut hdr)?;
            let article_id = u32::from_le_bytes(hdr[0..4].try_into().unwrap());
            let para_idx = u16::from_le_bytes([hdr[4], hdr[5]]);
            let tlen = u16::from_le_bytes([hdr[6], hdr[7]]) as usize;
            let xlen = u32::from_le_bytes(hdr[8..12].try_into().unwrap()) as usize;
            let mut tb = vec![0_u8; tlen];
            mf.read_exact(&mut tb)?;
            let mut xb = vec![0_u8; xlen];
            mf.read_exact(&mut xb)?;
            rows.push(CohereRowMeta {
                row_idx,
                article_id,
                para_idx,
                title: String::from_utf8_lossy(&tb).into_owned(),
                text: String::from_utf8_lossy(&xb).into_owned(),
            });
        }
        Ok(Self {
            fp16_path,
            fp16_file,
            rows,
        })
    }

    pub fn read_fp16_bytes(&self, row_idx: usize) -> io::Result<Vec<u8>> {
        let mut buf = vec![0_u8; FP16_VEC_BYTES];
        self.fp16_file
            .read_exact_at(&mut buf, (row_idx as u64) * FP16_VEC_BYTES as u64)?;
        Ok(buf)
    }

    pub fn read_f32_vec(&self, row_idx: usize) -> io::Result<[f32; DIM]> {
        let raw = self.read_fp16_bytes(row_idx)?;
        let mut out = [0.0_f32; DIM];
        decode_fp16_bytes_into_f32(&raw, &mut out);
        Ok(out)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HeldOutWikiQuery {
    pub query_id: usize,
    pub slice: String, // "low_overlap" | "general" | "null_vector"
    pub target_slot: u32,
    pub query_text: String,
    pub query_vec_row: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OracleSliceQueries {
    pub name: String,
    pub filter_type_id: Option<u32>,
    pub filter_source_id: Option<u32>,
    pub filter_tag_id: Option<u32>,
    pub query_rows: Vec<usize>,
    /// Exact top-10 `chunk_id`s from brute-force f64 cosine oracle per query.
    pub exact_top10_chunks: Vec<Vec<u64>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FixtureMetadata {
    pub live_pages: usize,
    pub soft_deleted_pages: usize,
    pub live_chunks: usize,
    pub embedded_live_chunks: usize,
    pub non_ready_live_chunks: usize,
    pub empty_emb_chunks: usize,
    pub quarantined_chunks: usize,
    pub pending_eligible_chunks: usize,
    pub oversized_pages: usize,
    pub chunkless_oversized_pages: usize,
    pub links_initial: usize,
    pub links_deleted_churn: usize,
    pub links_added_churn: usize,
    pub links_final_live: usize,
    pub supersedes_links_count: usize,
    pub mega_hub_live_backlinks: usize,
    pub hub_306_live_backlinks: usize,
    pub type_160_pages: usize,
    pub rare_queries_type160: Vec<String>,
    pub null_union_queries: Vec<(u32, String)>,
    pub quarantined_terms: Vec<String>,
    pub held_out_200q: Vec<HeldOutWikiQuery>,
    pub oracle_slices: Vec<OracleSliceQueries>,
    pub build_secs: f64,
    pub build_peak_pss_mib: f64,
}

/// Builds the exact deterministic `100k` skewed-synthetic integrated store using real `$0`
/// `CohereLabs/wikipedia-2023-11-embed-multilingual-v3` embeddings & Simple Wikipedia text,
/// plus exact `f64` brute-force oracle for all 8 real `S/R-2` slices & 200-query ablation!
pub fn build_100k_integrated_store(
    data_dir: &Path,
    store_dir: &Path,
    open_cfg: EngineOpenConfig,
) -> io::Result<(Arc<IntegratedEngine>, FixtureMetadata)> {
    let t0 = std::time::Instant::now();
    let _ = std::fs::remove_dir_all(store_dir);
    std::fs::create_dir_all(store_dir)?;
    let ds = CohereDataset::load(data_dir)?;
    let mut rng = Rng64::new(CORPUS_SEED);

    // Group Simple Wikipedia paragraphs by article_id to select 200 clean multi-paragraph held-out queries!
    let mut by_article: HashMap<u32, Vec<usize>> = HashMap::new();
    for r in &ds.rows {
        by_article.entry(r.article_id).or_default().push(r.row_idx);
    }

    // Reserve 200 held-out sibling paragraphs (NEVER indexed in the corpus!)
    let mut multi_articles: Vec<(u32, Vec<usize>)> = by_article
        .into_iter()
        .filter(|(_, v)| v.len() >= 3)
        .collect();
    multi_articles.sort_unstable_by_key(|(aid, _)| *aid);

    let mut reserved_query_rows: HashSet<usize> = HashSet::new();
    let mut article_target_query: HashMap<u32, (usize, String, String)> = HashMap::new(); // aid -> (q_row, slice, q_text)
    let mut low_cnt = 0_usize;
    let mut gen_cnt = 0_usize;
    let mut null_cnt = 0_usize;

    for (aid, row_list) in &multi_articles {
        if low_cnt >= 100 && gen_cnt >= 75 && null_cnt >= 25 {
            break;
        }
        let anchor_row = row_list[0];
        let held_row = row_list[row_list.len() - 1];
        let a_toks: HashSet<String> = ds.rows[anchor_row]
            .text
            .to_lowercase()
            .split(|c: char| !c.is_alphanumeric())
            .filter(|s| s.len() >= 4)
            .map(|s| s.to_string())
            .collect();
        let q_toks: Vec<String> = ds.rows[held_row]
            .text
            .to_lowercase()
            .split(|c: char| !c.is_alphanumeric())
            .filter(|s| s.len() >= 4)
            .map(|s| s.to_string())
            .collect();
        if q_toks.len() < 8 {
            continue;
        }
        let overlap = q_toks.iter().filter(|t| a_toks.contains(*t)).count();
        let ratio = overlap as f64 / q_toks.len() as f64;
        // Build realistic 12-word query excerpt from the held-out sibling paragraph
        let q_text: String = ds.rows[held_row]
            .text
            .split_whitespace()
            .take(14)
            .collect::<Vec<_>>()
            .join(" ");

        if null_cnt < 25 && ratio >= 0.15 {
            reserved_query_rows.insert(held_row);
            article_target_query.insert(*aid, (held_row, "null_vector".into(), q_text));
            null_cnt += 1;
        } else if low_cnt < 100 && ratio <= 0.12 {
            reserved_query_rows.insert(held_row);
            article_target_query.insert(*aid, (held_row, "low_overlap".into(), q_text));
            low_cnt += 1;
        } else if gen_cnt < 75 && ratio > 0.12 {
            reserved_query_rows.insert(held_row);
            article_target_query.insert(*aid, (held_row, "general".into(), q_text));
            gen_cnt += 1;
        }
    }

    // Reserve 250 additional real query rows for S/R-2 ANN recall slices (disjoint from corpus!)
    let mut ann_query_rows: Vec<usize> = Vec::new();
    for r in ds.rows.iter().rev() {
        if !reserved_query_rows.contains(&r.row_idx) && !article_target_query.contains_key(&r.article_id) {
            reserved_query_rows.insert(r.row_idx);
            ann_query_rows.push(r.row_idx);
            if ann_query_rows.len() >= 300 {
                break;
            }
        }
    }

    // Build skewed 622 page_type assignment table matching skewed synthetic distribution:
    // type-000: 13.90% (13,900), type-001: 9.23% (9,228), type-002..004: 27.68% (~9,227 each),
    // type-005: 4.70% (4,700), type-006..009: 19.02% (~4,755 each), type-012 (mid): 3.20% (3,200),
    // type-160: exact 8 pages, 465/622 types <= 10 pages!
    let mut page_types = vec![0_u16; LIVE_PAGES_100K];
    let mut cursor = 0_usize;
    let fill_type = |tid: u16, count: usize, pts: &mut [u16], cur: &mut usize| {
        for _ in 0..count {
            if *cur < pts.len() {
                pts[*cur] = tid;
                *cur += 1;
            }
        }
    };
    fill_type(TYPE_TOP1_ID, 13_900, &mut page_types, &mut cursor);
    fill_type(TYPE_001_ID, 9_228, &mut page_types, &mut cursor);
    fill_type(2, 9_228, &mut page_types, &mut cursor);
    fill_type(3, 9_228, &mut page_types, &mut cursor);
    fill_type(4, 9_226, &mut page_types, &mut cursor);
    fill_type(TYPE_005_ID, 4_700, &mut page_types, &mut cursor);
    fill_type(6, 4_755, &mut page_types, &mut cursor);
    fill_type(7, 4_755, &mut page_types, &mut cursor);
    fill_type(8, 4_755, &mut page_types, &mut cursor);
    fill_type(9, 4_755, &mut page_types, &mut cursor);
    fill_type(TYPE_MID_ID, 3_200, &mut page_types, &mut cursor);
    // Reserve 465 tail types (157..622) with <= 10 pages each, ensuring type-160 has exact 8 pages
    for tid in 157..TOTAL_TYPES as u16 {
        let cnt = if tid == TYPE_RARE_160_ID { 8 } else { 5 };
        fill_type(tid, cnt, &mut page_types, &mut cursor);
    }
    // Distribute remaining slots across mid-frequency types 10..157 (skipping 12)
    let rem = LIVE_PAGES_100K - cursor;
    let mid_tids: Vec<u16> = (10..157).filter(|&t| t != TYPE_MID_ID).collect();
    for i in 0..rem {
        page_types[cursor + i] = mid_tids[i % mid_tids.len()];
    }
    // Deterministic Fisher-Yates shuffle of page_types so uncorrelated types scatter uniformly across slots!
    for i in (1..LIVE_PAGES_100K).rev() {
        let j = rng.next_usize(i + 1);
        page_types.swap(i, j);
    }

    // Build correlated source_id=1 (7,588 pages) and correlated rare tag_id=0 (500 pages)
    // using real vector similarity to two distinct anchor vectors (creating true cluster correlation!)
    let corr_src_anchor = ds.read_f32_vec(ann_query_rows[0])?;
    let corr_tag_anchor = ds.read_f32_vec(ann_query_rows[1])?;
    let non_reserved_rows: Vec<usize> = (0..ds.rows.len())
        .filter(|i| !reserved_query_rows.contains(i))
        .collect();
    // Place article anchor rows first for the 200 held-out Wikipedia target articles!
    let mut article_first_rows: HashMap<u32, Vec<usize>> = HashMap::new();
    for &ri in &non_reserved_rows {
        let aid = ds.rows[ri].article_id;
        if article_target_query.contains_key(&aid) {
            article_first_rows.entry(aid).or_default().push(ri);
        }
    }
    let mut used_rows: HashSet<usize> = HashSet::new();
    let mut ordered_target_aids: Vec<u32> = article_first_rows.keys().copied().collect();
    ordered_target_aids.sort_unstable();

    // Load full 614MB cohere_300k_fp16.bin into memory ONCE during build for fast exact oracle + correlated selection!
    let all_fp16 = std::fs::read(&ds.fp16_path)?;

    // Score first 100,000 available rows against corr_src_anchor & corr_tag_anchor to assign realistic correlated clusters
    let mut pages: Vec<BulkBuildPage> = Vec::with_capacity(LIVE_PAGES_100K + DELETED_PAGES_100K);
    let mut held_out_200q: Vec<HeldOutWikiQuery> = Vec::new();
    let mut rare_queries_type160: Vec<String> = Vec::new();
    let mut null_union_queries: Vec<(u32, String)> = Vec::new();
    let mut quarantined_terms: Vec<String> = Vec::new();

    let mut next_chunk_id: u64 = 1;
    let mut pool_pos: usize = 0;
    let next_row_idx = |used: &mut HashSet<usize>, pool: &[usize], pos: &mut usize| -> usize {
        while *pos < pool.len() {
            let r = pool[*pos];
            *pos += 1;
            if used.insert(r) {
                return r;
            }
        }
        // Wrap around deterministically for chunks past 299k
        let r = pool[*pos % pool.len()];
        *pos += 1;
        r
    };

    // Track page-level anchor rows so we can assign correlated source_id=1 and tag_id=0 cleanly
    let mut page_anchor_rows: Vec<usize> = vec![0; LIVE_PAGES_100K];
    let mut null_target_slots: HashSet<u32> = HashSet::new();

    let mut embedded_live = 0_usize;
    let mut non_ready_live = 0_usize;
    let mut empty_emb = 0_usize;
    let mut quarantined_cnt = 0_usize;
    let mut pending_cnt = 0_usize;
    let mut oversized_cnt = 0_usize;
    let mut type_160_slots: Vec<u32> = Vec::new();

    for slot in 0..LIVE_PAGES_100K {
        let tid = page_types[slot];
        if tid == TYPE_RARE_160_ID {
            type_160_slots.push(slot as u32);
        }

        // First 200 slots host the 200 real Simple Wikipedia held-out sibling-paragraph articles!
        let is_wiki_target = slot < ordered_target_aids.len();
        let is_oversized = !is_wiki_target && oversized_cnt < 8 && (500..508).contains(&slot);
        if is_oversized {
            oversized_cnt += 1;
        }

        let target_chunks: usize = if is_oversized {
            32
        } else if is_wiki_target {
            let aid = ordered_target_aids[slot];
            article_first_rows[&aid].len().clamp(2, 4)
        } else {
            // Exact average ~2.365 chunks/page across 100k pages!
            let r = slot % 200;
            if r < 127 { 2 } else { 3 }
        };

        let mut is_null_wiki_target = false;
        let mut assigned_rows: Vec<usize> = Vec::with_capacity(target_chunks);
        if is_wiki_target {
            let aid = ordered_target_aids[slot];
            let (q_row, slice, q_text) = article_target_query[&aid].clone();
            if slice == "null_vector" {
                is_null_wiki_target = true;
                null_target_slots.insert(slot as u32);
            }
            held_out_200q.push(HeldOutWikiQuery {
                query_id: held_out_200q.len(),
                slice,
                target_slot: slot as u32,
                query_text: q_text,
                query_vec_row: q_row,
            });
            for &ri in article_first_rows[&aid].iter().take(target_chunks) {
                used_rows.insert(ri);
                assigned_rows.push(ri);
            }
        }
        while assigned_rows.len() < target_chunks {
            assigned_rows.push(next_row_idx(&mut used_rows, &non_reserved_rows, &mut pool_pos));
        }
        page_anchor_rows[slot] = assigned_rows[0];

        let mut chunks = Vec::with_capacity(assigned_rows.len());
        let mut body = String::new();
        let title = ds.rows[assigned_rows[0]].title.clone();
        let mut page_quarantined = false;

        for (ci, &ri) in assigned_rows.iter().enumerate() {
            let mut text = ds.rows[ri].text.clone();
            if tid == TYPE_RARE_160_ID && ci == 0 {
                // Inject deterministic rare marker alongside real Wikipedia prose so 50/50 rare queries hit cleanly
                let tok = format!("raretype160tok{}", type_160_slots.len());
                text.push_str(&format!(" {tok} skewed_rare_anchor"));
            }

            // Assign calibrated diagnostic embedding states (~2.70% non-ready = ~6,385 chunks)
            let emb_state = if is_null_wiki_target {
                EMB_NULL
            } else if !is_wiki_target && !is_oversized && tid != TYPE_RARE_160_ID {
                if quarantined_cnt < 83 && (2000..2083).contains(&slot) && ci == 0 {
                    quarantined_cnt += 1;
                    page_quarantined = true;
                    let qtok = format!("quarantinedcanary{quarantined_cnt}");
                    text.push_str(&format!(" {qtok}"));
                    quarantined_terms.push(qtok);
                    EMB_QUARANTINED
                } else if empty_emb < 128 && (2100..2228).contains(&slot) && ci == 0 {
                    empty_emb += 1;
                    EMB_EMPTY
                } else if pending_cnt < 1 && slot == 2250 && ci == 0 {
                    pending_cnt += 1;
                    EMB_PENDING
                } else if non_ready_live < 6_385 && (slot * 7 + ci) % 37 == 0 && slot >= 2300 {
                    if null_union_queries.len() < 36 && ci == 0 {
                        let u_tok = format!("nullunioncanary{}", null_union_queries.len());
                        text.push_str(&format!(" {u_tok} unembedded_rescue_target"));
                        null_union_queries.push((slot as u32, format!("{u_tok} unembedded_rescue_target")));
                    }
                    EMB_NULL
                } else {
                    EMB_READY
                }
            } else {
                EMB_READY
            };

            let fp16_vec = if emb_state == EMB_READY {
                embedded_live += 1;
                Some(all_fp16[ri * FP16_VEC_BYTES..(ri + 1) * FP16_VEC_BYTES].to_vec())
            } else {
                non_ready_live += 1;
                None
            };

            if ci == 0 {
                body = text.clone();
            }
            chunks.push(BulkBuildChunk {
                chunk_id: next_chunk_id,
                section_id: ci as u16,
                emb_state,
                text,
                fp16_vec,
            });
            next_chunk_id += 1;
        }

        pages.push(BulkBuildPage {
            dense_slot: slot as u32,
            page_id: (slot as u64) + 1,
            slug: format!("wiki/page-{slot:06}"),
            title,
            body,
            type_id: tid,
            source_id: 0, // assigned below for cluster-correlated source_id=1
            acl_ref: 0,
            is_public_world: true,
            is_deleted: false,
            is_quarantined: page_quarantined,
            is_oversized,
            tags: Vec::new(),
            chunks,
        });
    }

    // Build 50 guaranteed non-empty rare type-160 queries across the 8 type-160 pages
    for qi in 0..50 {
        let p_idx = (qi % type_160_slots.len()) + 1;
        rare_queries_type160.push(format!("raretype160tok{p_idx} skewed_rare_anchor"));
    }

    // Assign cluster-correlated `source_id = 1` (top 7,588 pages closest to corr_src_anchor)
    // and cluster-correlated rare `tag_id = 0` (top 500 pages closest to corr_tag_anchor)!
    let mut src_scores: Vec<(f64, usize)> = Vec::with_capacity(LIVE_PAGES_100K);
    let mut tag_scores: Vec<(f64, usize)> = Vec::with_capacity(LIVE_PAGES_100K);
    for (slot, &ri) in page_anchor_rows.iter().enumerate().take(LIVE_PAGES_100K) {
        let raw = &all_fp16[ri * FP16_VEC_BYTES..(ri + 1) * FP16_VEC_BYTES];
        src_scores.push((dot_fp16_bytes_f64(&corr_src_anchor, raw), slot));
        tag_scores.push((dot_fp16_bytes_f64(&corr_tag_anchor, raw), slot));
    }
    src_scores.sort_unstable_by(|a, b| b.0.total_cmp(&a.0));
    tag_scores.sort_unstable_by(|a, b| b.0.total_cmp(&a.0));
    for &(_, slot) in src_scores.iter().take(7_588) {
        pages[slot].source_id = 1;
    }
    for &(_, slot) in tag_scores.iter().take(500) {
        pages[slot].tags.push(0);
    }

    // Add 260 soft-deleted pages (520 deleted-retained chunks)
    for d in 0..DELETED_PAGES_100K {
        let slot = (LIVE_PAGES_100K + d) as u32;
        pages.push(BulkBuildPage {
            dense_slot: slot,
            page_id: u64::from(slot) + 1,
            slug: format!("deleted/page-{d:04}"),
            title: format!("Deleted Page {d}"),
            body: format!("soft deleted content {d}"),
            type_id: 0,
            source_id: 0,
            acl_ref: 0,
            is_public_world: true,
            is_deleted: true,
            is_quarantined: false,
            is_oversized: false,
            tags: Vec::new(),
            chunks: vec![
                BulkBuildChunk {
                    chunk_id: next_chunk_id,
                    section_id: 0,
                    emb_state: EMB_NULL,
                    text: format!("deleted chunk a {d}"),
                    fp16_vec: None,
                },
                BulkBuildChunk {
                    chunk_id: next_chunk_id + 1,
                    section_id: 1,
                    emb_state: EMB_NULL,
                    text: format!("deleted chunk b {d}"),
                    fp16_vec: None,
                },
            ],
        });
        next_chunk_id += 2;
    }

    // Build exact 898,261 initial links -> apply -11,961 deletes + 6,000 adds (-5,961 contraction)
    // = 892,300 live links (8.923/page) incl. 4,000 LinkKind::Supersedes=4 and 22k->20k mega-hub!
    let mut init_edges: Vec<(u32, u32, LinkKind)> = Vec::with_capacity(900_000);
    // 22,000 initial incoming edges to MEGA_HUB_SLOT (2,000 will be contracted -> exact 20,000!)
    for src in 0..22_000_u32 {
        let s = if src == MEGA_HUB_SLOT { 99_999 } else { src };
        init_edges.push((s, MEGA_HUB_SLOT, LinkKind::WikiLink));
    }
    // 306 incoming edges to HUB_306_SLOT
    for k in 0..306_u32 {
        let s = 30_000 + k;
        init_edges.push((s, HUB_306_SLOT, LinkKind::Mention));
    }
    // 2 x 5,000 hubs and 5 x 2,000 hubs
    for (hi, deg) in [(101, 5000), (102, 5000), (103, 2000), (104, 2000), (105, 2000), (106, 2000), (107, 2000)] {
        for k in 0..deg as u32 {
            init_edges.push((40_000 + k, hi, LinkKind::RelatesTo));
        }
    }
    // 4,000 acyclic LinkKind::Supersedes = 4 edges (strictly src > dst so guaranteed acyclic DAG!)
    let mut supersedes_count = 0_usize;
    for i in 0..4_000_u32 {
        let src = 60_000 + i;
        let dst = 50_000 + i;
        init_edges.push((src, dst, LinkKind::Supersedes));
        supersedes_count += 1;
    }
    // Fill remaining edges up to 898,261
    while init_edges.len() < 898_261 {
        let s = rng.next_usize(LIVE_PAGES_100K) as u32;
        let mut d = rng.next_usize(LIVE_PAGES_100K) as u32;
        if d == s || d == MEGA_HUB_SLOT || d == HUB_306_SLOT {
            d = (d + 7) % (LIVE_PAGES_100K as u32);
        }
        let kind = match init_edges.len() % 3 {
            0 => LinkKind::WikiLink,
            1 => LinkKind::Mention,
            _ => LinkKind::RelatesTo,
        };
        init_edges.push((s, d, kind));
    }
    let links_initial = init_edges.len();

    // Build type & source dictionaries
    let mut type_names = HashMap::new();
    for tid in 0..TOTAL_TYPES as u16 {
        type_names.insert(format!("type-{tid:03}"), tid);
    }
    let mut source_names = HashMap::new();
    source_names.insert("default".into(), 0);
    source_names.insert("corr-src-1".into(), 1);

    // Build the integrated store!
    let ivf_cfg = IvfPqBuildConfig {
        num_clusters: 512,
        seed: CORPUS_SEED,
        coarse_iters: 6,
        pq_iters: 8,
        max_train_samples: 24_576,
    };
    let engine = IntegratedEngine::build_bulk(
        store_dir,
        &pages,
        &init_edges,
        &type_names,
        &source_names,
        &ivf_cfg,
        open_cfg,
    )
    .map_err(|e| io::Error::other(e.to_string()))?;

    // Apply exact -11,961 delete + 6,000 add link contraction churn (-5,961 net -> 892,300 live links!)
    // including 2,000 deletes on MEGA_HUB_SLOT (22,000 -> 20,000 exact live backlinks!)
    let mut churn_deltas: Vec<PackedEdgeDelta> = Vec::with_capacity(17_961);
    for &(s, d, k) in init_edges.iter().take(2_000) {
        churn_deltas.push(PackedEdgeDelta {
            src_slot: s,
            dst_slot: d,
            kind: k,
            op: EdgeDeltaOp::Remove,
        });
    }
    for &(s, d, k) in &init_edges[50_000..59_961] {
        churn_deltas.push(PackedEdgeDelta {
            src_slot: s,
            dst_slot: d,
            kind: k,
            op: EdgeDeltaOp::Remove,
        });
    }
    for k in 0..6_000_u32 {
        let s = 70_000 + (k % 20_000);
        let d = 75_000 + ((k * 13) % 20_000);
        churn_deltas.push(PackedEdgeDelta {
            src_slot: s,
            dst_slot: d,
            kind: LinkKind::WikiLink,
            op: EdgeDeltaOp::Add,
        });
    }
    engine.csr.apply_deltas(&churn_deltas);
    let links_final_live = engine.csr.compact_contraction(pages.len() as u32)? as usize;

    // Populate exact 2,794 stale fact vectors (2,749 missing + 45 mismatched 768d model) + 206 valid 1024d control!
    for i in 0..2_749_u64 {
        engine.facts.insert_fact(
            i + 1,
            "default",
            Some(format!("entity-{i}")),
            Some(format!("wiki/page-{:06}", (i as usize) % 5000)),
            Some((i as u32) % 5000),
            &format!("Stale missing fact claim stalefacttok{i} for entity-{i}."),
            0, // missing vector
            1,
        );
    }
    for i in 0..45_u64 {
        engine.facts.insert_fact(
            3_000 + i,
            "default",
            Some(format!("mismatched-{i}")),
            Some(format!("wiki/page-{:06}", (i as usize) % 5000)),
            Some((i as u32) % 5000),
            &format!("Mismatched 768d model fact claim mismatchfacttok{i}."),
            768, // other model 768d -> rejected from 1024d cosine, retained lexically!
            2,
        );
    }
    for i in 0..206_u64 {
        engine.facts.insert_fact(
            4_000 + i,
            "default",
            Some(format!("valid-{i}")),
            Some(format!("wiki/page-{:06}", (i as usize) % 5000)),
            Some((i as u32) % 5000),
            &format!("Valid 1024d control fact claim validfacttok{i}."),
            1024,
            1,
        );
    }
    engine.facts.persist()?;

    // Verify mega-hub and 306-hub post-contraction exact counts
    let mega_hub_live = engine.backlinks(MEGA_HUB_SLOT, None, None)?.len();
    let hub_306_live = engine.backlinks(HUB_306_SLOT, None, None)?.len();

    // Compute exact brute-force f64 cosine oracle across all 8 real S/R-2 slices in parallel!
    // Build compact vector metadata list matching embedded ready live chunks
    let mut vec_meta: Vec<(u64, u32, u16, u16, bool, usize)> = Vec::with_capacity(embedded_live);
    for p in &pages[..LIVE_PAGES_100K] {
        if p.is_deleted || p.is_quarantined {
            continue;
        }
        let has_tag0 = p.tags.contains(&0);
        for c in &p.chunks {
            if c.emb_state == EMB_READY && c.fp16_vec.is_some() {
                // Find index in fp16_vectors.bin (exact insertion order!)
                let vi = vec_meta.len();
                vec_meta.push((c.chunk_id, p.dense_slot, p.type_id, p.source_id, has_tag0, vi));
            }
        }
    }
    let store_fp16 = std::fs::read(store_dir.join("fp16_vectors.bin"))?;

    // Choose 25 in-cluster & 25 cross-cluster queries for source_id=1
    let mut corr_in_rows = Vec::new();
    let mut corr_cross_rows = Vec::new();
    let mut cand_ann_scores: Vec<(f64, usize)> = ann_query_rows[2..]
        .iter()
        .map(|&ri| {
            let raw = &all_fp16[ri * FP16_VEC_BYTES..(ri + 1) * FP16_VEC_BYTES];
            (dot_fp16_bytes_f64(&corr_src_anchor, raw), ri)
        })
        .collect();
    cand_ann_scores.sort_unstable_by(|a, b| b.0.total_cmp(&a.0));
    for &(_, ri) in cand_ann_scores.iter().take(25) {
        corr_in_rows.push(ri);
    }
    for &(_, ri) in cand_ann_scores.iter().rev().take(25) {
        corr_cross_rows.push(ri);
    }

    #[allow(clippy::type_complexity)]
    let slice_defs: Vec<(&str, Option<u32>, Option<u32>, Option<u32>, Vec<usize>)> = vec![
        ("unfiltered", None, None, None, ann_query_rows[2..52].to_vec()),
        ("type_001_9.2pct", Some(u32::from(TYPE_001_ID)), None, None, ann_query_rows[52..102].to_vec()),
        ("type_005_4.7pct", Some(u32::from(TYPE_005_ID)), None, None, ann_query_rows[102..152].to_vec()),
        ("type_mid_3.2pct", Some(u32::from(TYPE_MID_ID)), None, None, ann_query_rows[152..202].to_vec()),
        ("type_160_rare_0.008pct", Some(u32::from(TYPE_RARE_160_ID)), None, None, ann_query_rows[202..252].to_vec()),
        ("corr_in_src1_7.6pct", None, Some(1), None, corr_in_rows),
        ("corr_cross_src1_7.6pct", None, Some(1), None, corr_cross_rows),
        ("corr_rare_tag0_0.5pct", None, None, Some(0), ann_query_rows[252..277].to_vec()),
    ];

    let mut oracle_slices: Vec<OracleSliceQueries> = Vec::with_capacity(slice_defs.len());
    for (name, ft, fs, ftag, qrows) in slice_defs {
        let qvecs: Vec<[f32; DIM]> = qrows
            .iter()
            .map(|&ri| {
                let mut v = [0.0_f32; DIM];
                decode_fp16_bytes_into_f32(&all_fp16[ri * FP16_VEC_BYTES..(ri + 1) * FP16_VEC_BYTES], &mut v);
                v
            })
            .collect();
        let vm_ref = &vec_meta;
        let sf_ref = &store_fp16;
        let exact_top10_chunks: Vec<Vec<u64>> = std::thread::scope(|sc| {
            let handles: Vec<_> = qvecs
                .iter()
                .map(|qv| {
                    sc.spawn(move || {
                        let mut top: Vec<(f64, u64)> = Vec::with_capacity(16);
                        for &(cid, _slot, tid, sid, has_t0, vi) in vm_ref {
                            if let Some(t) = ft
                                && u32::from(tid) != t {
                                    continue;
                                }
                            if let Some(s) = fs
                                && u32::from(sid) != s {
                                    continue;
                                }
                            if ftag.is_some() && !has_t0 {
                                continue;
                            }
                            let raw = &sf_ref[vi * FP16_VEC_BYTES..(vi + 1) * FP16_VEC_BYTES];
                            let sc = dot_fp16_bytes_f64(qv, raw);
                            if top.len() < 10 {
                                top.push((sc, cid));
                                if top.len() == 10 {
                                    top.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
                                }
                            } else if sc > top[9].0 {
                                top[9] = (sc, cid);
                                top.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
                            }
                        }
                        top.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
                        top.into_iter().map(|x| x.1).collect()
                    })
                })
                .collect();
            handles.into_iter().map(|h| h.join().unwrap()).collect()
        });
        oracle_slices.push(OracleSliceQueries {
            name: name.to_string(),
            filter_type_id: ft,
            filter_source_id: fs,
            filter_tag_id: ftag,
            query_rows: qrows,
            exact_top10_chunks,
        });
    }

    let (peak_pss, _) = crate::bench::read_process_pss_rss_mib();
    let live_chunks = embedded_live + non_ready_live;
    let fixture = FixtureMetadata {
        live_pages: LIVE_PAGES_100K,
        soft_deleted_pages: DELETED_PAGES_100K,
        live_chunks,
        embedded_live_chunks: embedded_live,
        non_ready_live_chunks: non_ready_live,
        empty_emb_chunks: empty_emb,
        quarantined_chunks: quarantined_cnt,
        pending_eligible_chunks: pending_cnt,
        oversized_pages: oversized_cnt,
        chunkless_oversized_pages: 0,
        links_initial,
        links_deleted_churn: 11_961,
        links_added_churn: 6_000,
        links_final_live,
        supersedes_links_count: supersedes_count,
        mega_hub_live_backlinks: mega_hub_live,
        hub_306_live_backlinks: hub_306_live,
        type_160_pages: type_160_slots.len(),
        rare_queries_type160,
        null_union_queries,
        quarantined_terms,
        held_out_200q,
        oracle_slices,
        build_secs: t0.elapsed().as_secs_f64(),
        build_peak_pss_mib: peak_pss,
    };
    let fx_json = serde_json::to_vec_pretty(&fixture)
        .map_err(|e| io::Error::other(e.to_string()))?;
    std::fs::write(store_dir.join("fixture_meta.json"), fx_json)?;

    Ok((engine, fixture))
}
