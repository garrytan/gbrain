#![forbid(unsafe_code)]

use crate::bench::{Rng64, read_process_pss_rss_mib};
use crate::engine::{
    BulkBuildChunk, BulkBuildPage, EngineOpenConfig, IntegratedEngine, PutPageInput, QueryMode,
    QueryRequest, make_unit_fp16_vector,
};
use gbrain_contract::{EdgeDeltaOp, LinkKind, PackedEdgeDelta};
use gbrain_meta_graph::{AclPolicyRule, EMB_NULL, EMB_READY};
use gbrain_vector::IvfPqBuildConfig;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap};
use std::io;
use std::path::Path;
use std::time::Instant;

const VOCAB: &[&str] = &[
    "cobalt", "zirconium", "obsidian", "titanium", "lattice", "quasar", "nebula", "meridian",
    "helios", "aurora", "cipher", "beacon", "foundry", "catalyst", "horizon", "prism",
    "solstice", "vertex", "monolith", "stratum", "archive", "ledger", "protocol", "consensus",
    "snapshot", "journal", "replica", "checkpoint", "tombstone", "provenance", "custody", "anchor",
    "relay", "conduit", "vector", "posting", "segment", "manifest", "budget", "schedule",
    "contract", "renewal", "amendment", "invoice", "pipeline", "telemetry", "cluster", "kernel",
    "storage", "durability", "recovery", "rollback", "isolation", "boundary", "policy", "principal",
    "revision", "canonical", "supersedes", "backlink", "graph", "entity", "memory", "recall",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Gate3CorpusManifest {
    pub live_pages_target: usize,
    pub actual_live_pages: u64,
    pub total_live_chunks: usize,
    pub embedded_chunks: usize,
    pub null_chunks: usize,
    pub total_links: usize,
    pub durable_lsn: u64,
    pub checkpoint_lsn: u64,
    pub public_canary_slugs: Vec<(u32, String, String)>,
    pub private_canary_slugs: Vec<(u32, String, String)>,
    pub demoted_canary_slugs: Vec<(u32, String, String)>,
    pub merged_canary_slugs: Vec<(u32, String, u32)>,
    pub soft_deleted_slugs: Vec<String>,
    pub purged_slugs: Vec<String>,
    pub active_fact_claims: Vec<String>,
    pub withdrawn_fact_claims: Vec<String>,
    pub cold_query_text: String,
    pub cold_query_vec_seed: u64,
    pub build_secs: f64,
    pub db_disk_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Gate3RpoVerifyReport {
    pub db_dir: String,
    pub rpo_zero_pass: bool,
    pub cold_open_ms: f64,
    pub first_cold_lexical_query_ms: f64,
    pub first_cold_hybrid_query_ms: f64,
    pub first_cold_lexical_hits: usize,
    pub first_cold_hybrid_hits: usize,
    pub durable_lsn_restored: u64,
    pub durable_lsn_expected_min: u64,
    pub live_pages_restored: u64,
    pub live_pages_expected: u64,
    pub public_canaries_ok: usize,
    pub public_canaries_total: usize,
    pub private_alice_ok: usize,
    pub private_world_leaks: usize,
    pub private_bob_revoked_leaks: usize,
    pub demoted_alice_ok: usize,
    pub demoted_world_leaks: usize,
    pub demoted_bob_leaks: usize,
    pub merged_canaries_ok: usize,
    pub merged_backlinks_ok: usize,
    pub soft_deleted_resurrected: usize,
    pub purged_pages_readable: usize,
    pub purged_canary_bytes_found: usize,
    pub active_facts_found: usize,
    pub active_facts_expected: usize,
    pub withdrawn_facts_resurrected: usize,
    pub csr_edges_approx: u64,
    pub db_disk_bytes: u64,
    pub process_pss_mib: f64,
    pub process_rss_mib: f64,
    pub failures: Vec<String>,
}

pub fn dir_size_bytes(root: &Path) -> u64 {
    let mut total = 0_u64;
    let mut stack = vec![root.to_path_buf()];
    while let Some(d) = stack.pop() {
        if let Ok(rd) = std::fs::read_dir(&d) {
            for entry in rd.flatten() {
                let p = entry.path();
                if p.is_dir() {
                    stack.push(p);
                } else if let Ok(m) = entry.metadata() {
                    total += m.len();
                }
            }
        }
    }
    total
}

fn dir_count_needle_files(root: &Path, needle: &[u8]) -> usize {
    let mut hits = 0_usize;
    let mut stack = vec![root.to_path_buf()];
    while let Some(d) = stack.pop() {
        if let Ok(rd) = std::fs::read_dir(&d) {
            for entry in rd.flatten() {
                let p = entry.path();
                if p.is_dir() {
                    stack.push(p);
                } else if let Ok(raw) = std::fs::read(&p)
                    && raw.windows(needle.len()).any(|w| w == needle)
                {
                    hits += 1;
                }
            }
        }
    }
    hits
}

pub fn build_gate3_corpus(
    db_dir: &Path,
    live_pages_target: usize,
) -> io::Result<Gate3CorpusManifest> {
    let t0 = Instant::now();
    if db_dir.exists() {
        std::fs::remove_dir_all(db_dir)?;
    }
    std::fs::create_dir_all(db_dir)?;

    let mut rng = Rng64::new(284_464_003 ^ (live_pages_target as u64));

    let mut vec_bank: Vec<Vec<u8>> = Vec::with_capacity(256);
    for i in 0..256_u64 {
        let (_f32v, fp16) = make_unit_fp16_vector(10_000 + i);
        vec_bank.push(fp16);
    }

    let soft_del_count = 50_usize;
    let purge_count = if live_pages_target <= 10_000 { 20_usize } else { 5_usize };
    let total_bulk_pages = live_pages_target + soft_del_count;

    let mut type_names = HashMap::new();
    for t in 0..16_u16 {
        type_names.insert(format!("type-{t:02}"), t);
    }
    let mut source_names = HashMap::new();
    source_names.insert("default".to_string(), 0_u16);
    source_names.insert("private".to_string(), 1_u16);
    source_names.insert("ops".to_string(), 2_u16);

    let mut pages = Vec::with_capacity(total_bulk_pages);
    let mut next_cid = 1_u64;
    let mut total_live_chunks = 0_usize;
    let mut embedded_chunks = 0_usize;
    let mut null_chunks = 0_usize;

    let mut public_canary_slugs = Vec::new();
    let mut private_canary_slugs = Vec::new();
    let mut demoted_canary_slugs = Vec::new();
    let mut soft_deleted_slugs = Vec::new();

    for i in 0..total_bulk_pages {
        let slot = i as u32;
        let is_soft_del = i >= live_pages_target;
        let is_demoted_cand = !is_soft_del && (100..120).contains(&i);
        let is_priv = !is_soft_del && !is_demoted_cand && i.is_multiple_of(10) && i >= 200;

        let (acl_ref, is_public_world, source_id) = if is_demoted_cand {
            (20_u32, true, 0_u16)
        } else if is_priv {
            (10_u32 + (slot % 10), false, 1_u16)
        } else {
            (0_u32, true, if i.is_multiple_of(3) { 2_u16 } else { 0_u16 })
        };

        let n_chunks = if is_soft_del {
            1_usize
        } else if (i % 10) < 3 {
            3_usize
        } else {
            2_usize
        };

        let slug = if is_soft_del {
            format!("deleted/soft-{i:06}")
        } else if is_demoted_cand {
            format!("demoted/doc-{i:06}")
        } else if is_priv {
            format!("private/vault-{i:06}")
        } else {
            format!("notes/page-{i:06}")
        };
        let title = format!("Doc {i:06}");

        let unique_tok = if is_demoted_cand {
            format!("demotecanary{i:06}")
        } else if is_priv {
            format!("privcanary{i:06}")
        } else if is_soft_del {
            format!("softdelcanary{i:06}")
        } else {
            format!("pubcanary{i:06}")
        };

        let mut chunks = Vec::with_capacity(n_chunks);
        let mut body_parts = Vec::with_capacity(n_chunks);
        for ci in 0..n_chunks {
            let cid = next_cid;
            next_cid += 1;
            let w0 = VOCAB[rng.next_usize(VOCAB.len())];
            let w1 = VOCAB[rng.next_usize(VOCAB.len())];
            let w2 = VOCAB[rng.next_usize(VOCAB.len())];
            let w3 = VOCAB[rng.next_usize(VOCAB.len())];
            let w4 = VOCAB[rng.next_usize(VOCAB.len())];
            let text = if ci == 0 {
                format!("{title} {unique_tok} {w0} {w1} {w2} {w3} {w4} section zero")
            } else {
                format!("{w0} {w1} {w2} {w3} {w4} section {ci} page {i}")
            };
            body_parts.push(text.clone());

            let is_embedded = !is_soft_del && !(cid.is_multiple_of(33));
            let (emb_state, fp16_vec) = if is_embedded {
                embedded_chunks += 1;
                (EMB_READY, Some(vec_bank[(cid as usize) % vec_bank.len()].clone()))
            } else {
                if !is_soft_del {
                    null_chunks += 1;
                }
                (EMB_NULL, None)
            };
            if !is_soft_del {
                total_live_chunks += 1;
            }
            chunks.push(BulkBuildChunk {
                chunk_id: cid,
                section_id: ci as u16,
                emb_state,
                text,
                fp16_vec,
            });
        }

        if is_soft_del {
            soft_deleted_slugs.push(slug.clone());
        } else if is_demoted_cand {
            demoted_canary_slugs.push((slot, slug.clone(), unique_tok));
        } else if is_priv && private_canary_slugs.len() < 30 {
            private_canary_slugs.push((slot, slug.clone(), unique_tok));
        } else if !is_priv && public_canary_slugs.len() < 30 && i >= 300 {
            public_canary_slugs.push((slot, slug.clone(), unique_tok));
        }

        pages.push(BulkBuildPage {
            dense_slot: slot,
            page_id: u64::from(slot) + 1,
            slug,
            title,
            body: body_parts.join("\n\n"),
            type_id: (i % 16) as u16,
            source_id,
            acl_ref,
            is_public_world,
            is_deleted: is_soft_del,
            is_quarantined: false,
            is_oversized: false,
            tags: vec![(i % 32) as u32],
            chunks,
        });
    }

    let total_links_target = live_pages_target * 9;
    let mut edges = Vec::with_capacity(total_links_target);
    for i in 0..live_pages_target {
        let src = i as u32;
        for k in 0..9_usize {
            let dst = ((i + 1 + k * 7 + (i % 13)) % live_pages_target) as u32;
            let dst = if dst == src { (src + 1) % (live_pages_target as u32) } else { dst };
            let kind = match k {
                0..=4 => LinkKind::WikiLink,
                5..=6 => LinkKind::Mention,
                7 => LinkKind::RelatesTo,
                _ => {
                    if src > dst {
                        LinkKind::Supersedes
                    } else {
                        LinkKind::WikiLink
                    }
                }
            };
            edges.push((src, dst, kind));
        }
    }

    let ivf_cfg = IvfPqBuildConfig::for_corpus_size(embedded_chunks);
    let eng = IntegratedEngine::build_bulk(
        db_dir,
        &pages,
        &edges,
        &type_names,
        &source_names,
        &ivf_cfg,
        EngineOpenConfig::default(),
    )
    .map_err(|e| io::Error::other(e.to_string()))?;

    let mut alice_only = BTreeSet::new();
    alice_only.insert("alice".to_string());
    for acl_ref in 10..20_u32 {
        eng.update_policy(
            acl_ref,
            AclPolicyRule {
                acl_ref,
                is_public_world: false,
                allowed_principals: alice_only.clone(),
            },
            Vec::new(),
        )
        .map_err(|e| io::Error::other(e.to_string()))?;
        eng.grant_principal("alice", acl_ref)
            .map_err(|e| io::Error::other(e.to_string()))?;
        eng.grant_principal("bob", acl_ref)
            .map_err(|e| io::Error::other(e.to_string()))?;
        eng.revoke_grant("bob", Some(acl_ref.to_string()))
            .map_err(|e| io::Error::other(e.to_string()))?;
    }
    eng.update_policy(
        20,
        AclPolicyRule {
            acl_ref: 20,
            is_public_world: false,
            allowed_principals: alice_only.clone(),
        },
        Vec::new(),
    )
    .map_err(|e| io::Error::other(e.to_string()))?;
    eng.grant_principal("alice", 20)
        .map_err(|e| io::Error::other(e.to_string()))?;

    let mut merged_canary_slugs = Vec::new();
    for m in 0..20_u32 {
        let canonical_slot = 20 + m;
        let superseded_slot = 40 + m;
        let canonical_slug = format!("merged/canonical-{m:02}");
        let body = format!(
            "Merged Canonical {m:02} mergedcanary{m:02} cobalt protocol anchor\n\nconsolidated revision two canonical payload {m}"
        );
        eng.put_page(PutPageInput {
            dense_slot: Some(canonical_slot),
            page_id: Some(u64::from(canonical_slot) + 1),
            source_id: "default".into(),
            slug: canonical_slug.clone(),
            title: format!("Merged Canonical {m:02}"),
            page_type: "type-00".into(),
            body: body.clone(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![
                (0, 0, EMB_NULL, format!("Merged Canonical {m:02} mergedcanary{m:02} cobalt protocol anchor"), None),
                (0, 1, EMB_NULL, format!("consolidated revision two canonical payload {m}"), None),
            ],
            edge_deltas: vec![PackedEdgeDelta {
                src_slot: canonical_slot,
                dst_slot: superseded_slot,
                kind: LinkKind::Supersedes,
                op: EdgeDeltaOp::Add,
            }],
            request_id: Some(format!("merge-canon-{m}")),
        })
        .map_err(|e| io::Error::other(e.to_string()))?;
        merged_canary_slugs.push((canonical_slot, canonical_slug, superseded_slot));
    }

    let mut active_fact_claims = Vec::new();
    let mut withdrawn_fact_claims = Vec::new();
    for f in 0..50_u64 {
        let claim = format!("Gate3 durability fact assertion marker_{f:03} verified.");
        eng.assert_fact(
            50_000 + f,
            "default",
            Some(format!("merged/canonical-{:02}", f % 20)),
            None,
            &claim,
            Some(format!("g3-fact-{f}")),
        )
        .map_err(|e| io::Error::other(e.to_string()))?;
        if f < 25 {
            active_fact_claims.push(claim);
        } else {
            eng.retract_fact(
                "default",
                Some(format!("merged/canonical-{:02}", f % 20)),
                &claim,
                false,
                Some(format!("g3-withdraw-{f}")),
            )
            .map_err(|e| io::Error::other(e.to_string()))?;
            withdrawn_fact_claims.push(claim);
        }
    }

    let mut purged_slugs = Vec::new();
    for p in 0..purge_count {
        let pslug = format!("purged/canary-{p:03}");
        let pbody = format!("GATE3_PURGE_CANARY_{p:04} ephemeral secret text");
        let (pslot, _) = eng
            .put_page(PutPageInput {
                dense_slot: None,
                page_id: None,
                source_id: "default".into(),
                slug: pslug.clone(),
                title: format!("Purge Canary {p:03}"),
                page_type: "type-00".into(),
                body: pbody.clone(),
                acl_ref: 0,
                is_public_world: true,
                member_owner_id: None,
                chunks: vec![(0, 0, EMB_NULL, pbody, None)],
                edge_deltas: Vec::new(),
                request_id: Some(format!("g3-put-purge-{p}")),
            })
            .map_err(|e| io::Error::other(e.to_string()))?;
        eng.purge_page(pslot, Some(format!("g3-do-purge-{p}")))
            .map_err(|e| io::Error::other(e.to_string()))?;
        purged_slugs.push(pslug);
    }

    eng.compact_and_checkpoint(false)
        .map_err(|e| io::Error::other(e.to_string()))?;
    let snap = eng.snapshot();
    let live_actual = eng.roaring.live_pages(&snap)?.len();
    drop(eng);

    let db_disk_bytes = dir_size_bytes(db_dir);
    let cold_query_text = public_canary_slugs
        .first()
        .map(|(_, _, tok)| format!("{tok} cobalt protocol"))
        .unwrap_or_else(|| "cobalt protocol".to_string());

    Ok(Gate3CorpusManifest {
        live_pages_target,
        actual_live_pages: live_actual,
        total_live_chunks,
        embedded_chunks,
        null_chunks,
        total_links: edges.len() + 20,
        durable_lsn: snap.durable_lsn.get(),
        checkpoint_lsn: snap.checkpoint_lsn.get(),
        public_canary_slugs,
        private_canary_slugs,
        demoted_canary_slugs,
        merged_canary_slugs,
        soft_deleted_slugs,
        purged_slugs,
        active_fact_claims,
        withdrawn_fact_claims,
        cold_query_text,
        cold_query_vec_seed: 10_005,
        build_secs: t0.elapsed().as_secs_f64(),
        db_disk_bytes,
    })
}

pub fn verify_gate3_rpo(
    db_dir: &Path,
    manifest: &Gate3CorpusManifest,
) -> io::Result<Gate3RpoVerifyReport> {
    let mut failures = Vec::new();

    let t_open = Instant::now();
    let eng = IntegratedEngine::open_or_create(db_dir, EngineOpenConfig::default())
        .map_err(|e| io::Error::other(e.to_string()))?;
    let cold_open_ms = t_open.elapsed().as_secs_f64() * 1000.0;

    let t_lex = Instant::now();
    let lex_resp = eng.query(&QueryRequest {
        text: Some(manifest.cold_query_text.clone()),
        mode: QueryMode::Lexical,
        top_k: 10,
        caller_id: Some("__world__".into()),
        public_world_idf: true,
        ..Default::default()
    })?;
    let first_cold_lexical_query_ms = t_lex.elapsed().as_secs_f64() * 1000.0;

    let (qv, _) = make_unit_fp16_vector(manifest.cold_query_vec_seed);
    let t_hyb = Instant::now();
    let hyb_resp = eng.query(&QueryRequest {
        text: Some("cobalt zirconium protocol".into()),
        vector: Some(qv),
        mode: QueryMode::Hybrid,
        top_k: 10,
        caller_id: Some("__world__".into()),
        public_world_idf: true,
        ..Default::default()
    })?;
    let first_cold_hybrid_query_ms = t_hyb.elapsed().as_secs_f64() * 1000.0;

    let snap = eng.snapshot();
    let durable_lsn_restored = snap.durable_lsn.get();
    if durable_lsn_restored < manifest.durable_lsn {
        failures.push(format!(
            "durable_lsn_regression: {durable_lsn_restored} < {}",
            manifest.durable_lsn
        ));
    }

    let live_pages_restored = eng.roaring.live_pages(&snap)?.len();
    if live_pages_restored != manifest.actual_live_pages {
        failures.push(format!(
            "live_pages_mismatch: got {live_pages_restored}, expected {}",
            manifest.actual_live_pages
        ));
    }

    let mut public_canaries_ok = 0_usize;
    for (slot, slug, tok) in &manifest.public_canary_slugs {
        let p = eng.get_page(slug, Some("__world__"))?;
        let q = eng.query(&QueryRequest {
            text: Some(tok.clone()),
            mode: QueryMode::Lexical,
            top_k: 5,
            caller_id: Some("__world__".into()),
            public_world_idf: true,
            ..Default::default()
        })?;
        if p.is_some() && q.hits.iter().any(|h| h.dense_slot == *slot) {
            public_canaries_ok += 1;
        }
    }
    if public_canaries_ok != manifest.public_canary_slugs.len() {
        failures.push(format!(
            "public_canaries: {public_canaries_ok}/{}",
            manifest.public_canary_slugs.len()
        ));
    }

    let mut private_alice_ok = 0_usize;
    let mut private_world_leaks = 0_usize;
    let mut private_bob_revoked_leaks = 0_usize;
    for (slot, slug, tok) in &manifest.private_canary_slugs {
        if eng.get_page(slug, Some("alice"))?.is_some() {
            private_alice_ok += 1;
        }
        if eng.get_page(slug, Some("__world__"))?.is_some() {
            private_world_leaks += 1;
        }
        if eng.get_page(slug, Some("bob"))?.is_some() {
            private_bob_revoked_leaks += 1;
        }
        let qw = eng.query(&QueryRequest {
            text: Some(tok.clone()),
            mode: QueryMode::Lexical,
            top_k: 5,
            caller_id: Some("__world__".into()),
            public_world_idf: true,
            ..Default::default()
        })?;
        if qw.hits.iter().any(|h| h.dense_slot == *slot) {
            private_world_leaks += 1;
        }
        let qb = eng.query(&QueryRequest {
            text: Some(tok.clone()),
            mode: QueryMode::Lexical,
            top_k: 5,
            caller_id: Some("bob".into()),
            ..Default::default()
        })?;
        if qb.hits.iter().any(|h| h.dense_slot == *slot) {
            private_bob_revoked_leaks += 1;
        }
    }
    if private_alice_ok != manifest.private_canary_slugs.len()
        || private_world_leaks > 0
        || private_bob_revoked_leaks > 0
    {
        failures.push(format!(
            "private_acls: alice={private_alice_ok}/{} world_leaks={private_world_leaks} bob_leaks={private_bob_revoked_leaks}",
            manifest.private_canary_slugs.len()
        ));
    }

    let mut demoted_alice_ok = 0_usize;
    let mut demoted_world_leaks = 0_usize;
    let mut demoted_bob_leaks = 0_usize;
    for (slot, slug, tok) in &manifest.demoted_canary_slugs {
        if eng.get_page(slug, Some("alice"))?.is_some() {
            demoted_alice_ok += 1;
        }
        if eng.get_page(slug, Some("__world__"))?.is_some() {
            demoted_world_leaks += 1;
        }
        if eng.get_page(slug, Some("bob"))?.is_some() {
            demoted_bob_leaks += 1;
        }
        let qw = eng.query(&QueryRequest {
            text: Some(tok.clone()),
            mode: QueryMode::Lexical,
            top_k: 5,
            caller_id: Some("__world__".into()),
            public_world_idf: true,
            ..Default::default()
        })?;
        if qw.hits.iter().any(|h| h.dense_slot == *slot) {
            demoted_world_leaks += 1;
        }
    }
    if demoted_alice_ok != manifest.demoted_canary_slugs.len()
        || demoted_world_leaks > 0
        || demoted_bob_leaks > 0
    {
        failures.push(format!(
            "demoted_acls: alice={demoted_alice_ok}/{} world_leaks={demoted_world_leaks} bob_leaks={demoted_bob_leaks}",
            manifest.demoted_canary_slugs.len()
        ));
    }

    let mut merged_canaries_ok = 0_usize;
    let mut merged_backlinks_ok = 0_usize;
    for (canon_slot, canon_slug, sup_slot) in &manifest.merged_canary_slugs {
        if let Some(p) = eng.get_page(canon_slug, Some("__world__"))?
            && p.dense_slot == *canon_slot
            && p.body.contains("consolidated revision two")
        {
            merged_canaries_ok += 1;
        }
        let bl = eng.backlinks(*sup_slot, Some(LinkKind::Supersedes), None)?;
        if bl.iter().any(|e| e.neighbor == *canon_slot) {
            merged_backlinks_ok += 1;
        }
    }
    if merged_canaries_ok != manifest.merged_canary_slugs.len()
        || merged_backlinks_ok != manifest.merged_canary_slugs.len()
    {
        failures.push(format!(
            "merged_canaries: pages={merged_canaries_ok}/{} backlinks={merged_backlinks_ok}/{}",
            manifest.merged_canary_slugs.len(),
            manifest.merged_canary_slugs.len()
        ));
    }

    let mut soft_deleted_resurrected = 0_usize;
    for slug in &manifest.soft_deleted_slugs {
        if eng.get_page(slug, None)?.is_some() {
            soft_deleted_resurrected += 1;
        }
    }
    if soft_deleted_resurrected > 0 {
        failures.push(format!("soft_deleted_resurrected={soft_deleted_resurrected}"));
    }

    let mut purged_pages_readable = 0_usize;
    for slug in &manifest.purged_slugs {
        if eng.get_page(slug, None)?.is_some() {
            purged_pages_readable += 1;
        }
    }
    let purged_canary_bytes_found = dir_count_needle_files(db_dir, b"GATE3_PURGE_CANARY_");
    if purged_pages_readable > 0 || purged_canary_bytes_found > 0 {
        failures.push(format!(
            "purge_violation: readable={purged_pages_readable} files_with_bytes={purged_canary_bytes_found}"
        ));
    }

    let mut active_facts_found = 0_usize;
    for (idx, _claim) in manifest.active_fact_claims.iter().enumerate() {
        let marker = format!("marker_{idx:03}");
        if !eng.facts.lexical_search(&marker, &snap, None).is_empty() {
            active_facts_found += 1;
        }
    }
    let mut withdrawn_facts_resurrected = 0_usize;
    for idx in 25..(25 + manifest.withdrawn_fact_claims.len()) {
        let marker = format!("marker_{idx:03}");
        if !eng.facts.lexical_search(&marker, &snap, None).is_empty() {
            withdrawn_facts_resurrected += 1;
        }
    }
    if active_facts_found != manifest.active_fact_claims.len() || withdrawn_facts_resurrected > 0 {
        failures.push(format!(
            "facts: active={active_facts_found}/{} withdrawn_resurrected={withdrawn_facts_resurrected}",
            manifest.active_fact_claims.len()
        ));
    }

    let csr_edges_approx = eng.csr.live_edge_count_approx();
    let (process_pss_mib, process_rss_mib) = read_process_pss_rss_mib();
    drop(eng);

    let rpo_zero_pass = failures.is_empty();
    Ok(Gate3RpoVerifyReport {
        db_dir: db_dir.display().to_string(),
        rpo_zero_pass,
        cold_open_ms,
        first_cold_lexical_query_ms,
        first_cold_hybrid_query_ms,
        first_cold_lexical_hits: lex_resp.hits.len(),
        first_cold_hybrid_hits: hyb_resp.hits.len(),
        durable_lsn_restored,
        durable_lsn_expected_min: manifest.durable_lsn,
        live_pages_restored,
        live_pages_expected: manifest.actual_live_pages,
        public_canaries_ok,
        public_canaries_total: manifest.public_canary_slugs.len(),
        private_alice_ok,
        private_world_leaks,
        private_bob_revoked_leaks,
        demoted_alice_ok,
        demoted_world_leaks,
        demoted_bob_leaks,
        merged_canaries_ok,
        merged_backlinks_ok,
        soft_deleted_resurrected,
        purged_pages_readable,
        purged_canary_bytes_found,
        active_facts_found,
        active_facts_expected: manifest.active_fact_claims.len(),
        withdrawn_facts_resurrected,
        csr_edges_approx,
        db_disk_bytes: dir_size_bytes(db_dir),
        process_pss_mib,
        process_rss_mib,
        failures,
    })
}
