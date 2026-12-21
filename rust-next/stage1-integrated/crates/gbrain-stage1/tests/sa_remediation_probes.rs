#![forbid(unsafe_code)]

use gbrain_contract::{EdgeDeltaOp, LinkKind, PackedEdgeDelta};
use gbrain_meta_graph::{AclPolicyRule, EMB_NULL, EMB_READY};
use gbrain_stage1::engine::{
    BulkBuildChunk, BulkBuildPage, EngineOpenConfig, IntegratedEngine, PutPageInput, QueryMode,
    QueryRequest, make_unit_fp16_vector,
};
use gbrain_stage1::http::{FairHttpServer, HttpServerConfig};
use gbrain_vector::IvfPqBuildConfig;
use std::collections::{BTreeSet, HashMap};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

fn temp_test_dir(tag: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let p = std::env::temp_dir().join(format!("gbrain_sa_{tag}_{}_{}", std::process::id(), nanos));
    let _ = std::fs::remove_dir_all(&p);
    std::fs::create_dir_all(&p).unwrap();
    p
}

fn scan_dir_for_needle(dir: &Path, needle: &[u8]) -> usize {
    if !dir.exists() {
        return 0;
    }
    let mut hits = 0_usize;
    for ent in std::fs::read_dir(dir).unwrap() {
        let ent = ent.unwrap();
        let p = ent.path();
        if p.is_dir() {
            hits += scan_dir_for_needle(&p, needle);
        } else if let Ok(data) = std::fs::read(&p)
            && data.windows(needle.len()).any(|w| w == needle) {
                hits += 1;
            }
    }
    hits
}

fn send_raw_http(addr: &str, raw_req: &str) -> (u16, String) {
    let mut stream = TcpStream::connect(addr).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    stream.write_all(raw_req.as_bytes()).unwrap();
    stream.flush().unwrap();
    let mut buf = Vec::new();
    let mut tmp = [0_u8; 4096];
    loop {
        let n = stream.read(&mut tmp).unwrap();
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            let hdr = String::from_utf8_lossy(&buf[..pos]).to_string();
            let cl: usize = hdr
                .lines()
                .skip(1)
                .find_map(|l| {
                    let (k, v) = l.split_once(':')?;
                    if k.trim().eq_ignore_ascii_case("content-length") {
                        v.trim().parse().ok()
                    } else {
                        None
                    }
                })
                .unwrap_or(0);
            if buf.len() >= pos + 4 + cl {
                let status = hdr
                    .lines()
                    .next()
                    .and_then(|l| l.split_whitespace().nth(1))
                    .and_then(|s| s.parse::<u16>().ok())
                    .unwrap_or(0);
                let body = String::from_utf8_lossy(&buf[pos + 4..pos + 4 + cl]).to_string();
                return (status, body);
            }
        }
    }
    (0, String::new())
}

#[test]
fn probe1_sa01a_revoked_principal_zero_leaks_after_checkpoint_and_reopen() {
    let dir = temp_test_dir("sa01a");
    let engine = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();

    let mut allowed = BTreeSet::new();
    allowed.insert("bob".to_string());
    allowed.insert("carol".to_string());
    engine
        .update_policy(
            7,
            AclPolicyRule {
                acl_ref: 7,
                is_public_world: false,
                allowed_principals: allowed,
            },
            Vec::new(),
        )
        .unwrap();

    for i in 0..8_u32 {
        engine
            .put_page(PutPageInput {
                dense_slot: Some(i),
                page_id: Some(u64::from(i) + 1),
                source_id: "default".into(),
                slug: format!("secret/doc-{i}"),
                title: format!("Secret {i}"),
                page_type: "type-000".into(),
                body: format!("sa01asecret confidential payload {i}"),
                acl_ref: 7,
                is_public_world: false,
                member_owner_id: None,
                chunks: vec![(
                    u64::from(i) + 1,
                    0,
                    EMB_READY,
                    format!("sa01asecret confidential payload {i}"),
                    None,
                )],
                edge_deltas: Vec::new(),
                request_id: Some(format!("sa01a-put-{i}")),
            })
            .unwrap();
    }

    let q_bob = QueryRequest {
        text: Some("sa01asecret".into()),
        mode: QueryMode::Lexical,
        top_k: 16,
        caller_id: Some("bob".into()),
        use_graph_boost: false,
        parallel_hybrid: false,
        ..Default::default()
    };

    assert_eq!(engine.query(&q_bob).unwrap().hits.len(), 8);

    let q_carol = QueryRequest {
        caller_id: Some("carol".into()),
        ..q_bob.clone()
    };
    assert_eq!(engine.query(&q_carol).unwrap().hits.len(), 8);

    engine.revoke_grant("bob", None).unwrap();
    engine.revoke_grant("carol", None).unwrap();
    // Check bob before checkpoint, but leave carol uncached after revoke so in-process post-checkpoint lookup MUST miss cache!
    assert_eq!(
        engine.query(&q_bob).unwrap().hits.len(),
        0,
        "bob must see 0/8 before checkpoint"
    );

    engine.compact_and_checkpoint(false).unwrap();
    assert_eq!(
        engine.query(&q_bob).unwrap().hits.len(),
        0,
        "SA-01a: bob MUST see 0/8 in-process after compact_and_checkpoint(false)"
    );
    assert_eq!(
        engine.query(&q_carol).unwrap().hits.len(),
        0,
        "SA-01a: uncached carol MUST see 0/8 in-process after compact_and_checkpoint(false)"
    );

    drop(engine);
    let reopened = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
    assert_eq!(
        reopened.query(&q_bob).unwrap().hits.len(),
        0,
        "SA-01a: bob MUST see 0/8 after clean reopen"
    );
    assert_eq!(
        reopened.query(&q_carol).unwrap().hits.len(),
        0,
        "SA-01a: carol MUST see 0/8 after clean reopen"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn probe2_sa01b_acl_policy_and_grants_survive_physical_scrub_wal_and_reopen() {
    let dir = temp_test_dir("sa01b");
    let engine = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();

    let mut allowed = BTreeSet::new();
    allowed.insert("bob".to_string());
    engine
        .update_policy(
            7,
            AclPolicyRule {
                acl_ref: 7,
                is_public_world: false,
                allowed_principals: allowed,
            },
            Vec::new(),
        )
        .unwrap();
    engine.acl.grant_principal("alice", 7);

    engine
        .put_page(PutPageInput {
            dense_slot: Some(0),
            page_id: Some(1),
            source_id: "default".into(),
            slug: "restricted/item-0".into(),
            title: "Restricted Item".into(),
            page_type: "type-000".into(),
            body: "sa01brestricted vault secret".into(),
            acl_ref: 7,
            is_public_world: false,
            member_owner_id: None,
            chunks: vec![(1, 0, EMB_READY, "sa01brestricted vault secret".into(), None)],
            edge_deltas: Vec::new(),
            request_id: Some("sa01b-0".into()),
        })
        .unwrap();
    engine
        .put_page(PutPageInput {
            dense_slot: Some(1),
            page_id: Some(2),
            source_id: "default".into(),
            slug: "public/victim-1".into(),
            title: "Victim".into(),
            page_type: "type-000".into(),
            body: "sa01bvictim unrelated page".into(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![(2, 0, EMB_READY, "sa01bvictim unrelated page".into(), None)],
            edge_deltas: Vec::new(),
            request_id: Some("sa01b-1".into()),
        })
        .unwrap();

    engine.revoke_grant("bob", None).unwrap();

    let q_alice = QueryRequest {
        text: Some("sa01brestricted".into()),
        mode: QueryMode::Lexical,
        top_k: 10,
        caller_id: Some("alice".into()),
        use_graph_boost: false,
        parallel_hybrid: false,
        ..Default::default()
    };
    let q_bob = QueryRequest {
        caller_id: Some("bob".into()),
        ..q_alice.clone()
    };
    assert_eq!(engine.query(&q_alice).unwrap().hits.len(), 1);
    assert_eq!(engine.query(&q_bob).unwrap().hits.len(), 0);

    // Unrelated purge triggers physical_scrub_wal
    engine.purge_page(1, Some("sa01b-purge".into())).unwrap();

    drop(engine);
    let reopened = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
    assert_eq!(
        reopened.query(&q_alice).unwrap().hits.len(),
        1,
        "SA-01b: alice MUST still see 1/1 restricted page after unrelated purge_page + reopen"
    );
    assert_eq!(
        reopened.query(&q_bob).unwrap().hits.len(),
        0,
        "SA-01b: revoked bob MUST still see 0/1 after reopen"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn probe3_sa02a_retract_fact_physical_purge_preserves_uncheckpointed_pages() {
    let dir = temp_test_dir("sa02a");
    let engine = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();

    let mut qvecs = Vec::new();
    for i in 0..10_u32 {
        let (qv, fp16) = make_unit_fp16_vector(9100 + u64::from(i));
        qvecs.push(qv);
        engine
            .put_page(PutPageInput {
                dense_slot: Some(i),
                page_id: Some(u64::from(i) + 1),
                source_id: "default".into(),
                slug: format!("sa02a/page-{i}"),
                title: format!("SA02a Page {i}"),
                page_type: "type-000".into(),
                body: format!("sa02atok{i} durable uncheckpointed body"),
                acl_ref: 0,
                is_public_world: true,
                member_owner_id: None,
                chunks: vec![(
                    u64::from(i) + 1,
                    0,
                    EMB_READY,
                    format!("sa02atok{i} durable uncheckpointed body"),
                    Some(fp16),
                )],
                edge_deltas: vec![PackedEdgeDelta {
                    src_slot: i,
                    dst_slot: (i + 1) % 10,
                    kind: LinkKind::WikiLink,
                    op: EdgeDeltaOp::Add,
                }],
                request_id: Some(format!("sa02a-put-{i}")),
            })
            .unwrap();
    }

    let canary_fact = "CANARYSA02APURGEFACT777XYZ";
    engine.facts.insert_fact(
        42,
        "default",
        Some("alice".into()),
        Some("sa02a/page-0".into()),
        None,
        canary_fact,
        1024,
        1,
    );
    engine.facts.persist().unwrap();
    assert!(scan_dir_for_needle(&dir, canary_fact.as_bytes()) > 0);

    // Call retract_fact(..., physical_purge=true) while all 10 pages are uncheckpointed!
    engine
        .retract_fact(
            "default",
            Some("alice".into()),
            canary_fact,
            true,
            Some("sa02a-purge-fact".into()),
        )
        .unwrap();

    drop(engine);
    let reopened = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
    let snap = reopened.snapshot();
    let live = reopened.roaring.live_pages(&snap).unwrap();

    for i in 0..10_u32 {
        assert!(
            reopened.get_page(&i.to_string(), None).unwrap().is_some(),
            "SA-02a: meta missing slot {i} after retract_fact(physical_purge=true) + reopen"
        );
        assert!(
            reopened
                .get_page(&format!("sa02a/page-{i}"), None)
                .unwrap()
                .is_some(),
            "SA-02a: meta slug lookup missing sa02a/page-{i} after reopen"
        );
        assert!(
            live.contains(i),
            "SA-02a: roaring.live_pages missing slot {i} after reopen"
        );
        let bm = reopened
            .query(&QueryRequest {
                text: Some(format!("sa02atok{i}")),
                mode: QueryMode::Lexical,
                top_k: 5,
                use_graph_boost: false,
                parallel_hybrid: false,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(
            bm.hits.len(),
            1,
            "SA-02a: bm25 missing slot {i} after reopen"
        );
        let bl = reopened.backlinks((i + 1) % 10, None, None).unwrap();
        assert!(
            bl.iter().any(|e| e.neighbor == i),
            "SA-02a: csr backlink {i}->{} missing after reopen",
            (i + 1) % 10
        );
        let vr = reopened
            .query(&QueryRequest {
                vector: Some(qvecs[i as usize]),
                mode: QueryMode::Vector,
                top_k: 3,
                use_graph_boost: false,
                parallel_hybrid: false,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(
            vr.hits.first().map(|h| h.dense_slot),
            Some(i),
            "SA-02a: vector L0 missing slot {i} after reopen"
        );
    }

    assert_eq!(
        scan_dir_for_needle(&dir, canary_fact.as_bytes()),
        0,
        "SA-02a: purged fact canary bytes MUST be 0 on disk"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn probe4_sa02b_purge_page_preserves_uncheckpointed_roaring_live_pages() {
    let dir = temp_test_dir("sa02b");
    let engine = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();

    for i in 0..5_u32 {
        engine
            .put_page(PutPageInput {
                dense_slot: Some(i),
                page_id: Some(u64::from(i) + 1),
                source_id: "default".into(),
                slug: format!("sa02b/live-{i}"),
                title: format!("Live {i}"),
                page_type: "type-000".into(),
                body: format!("sa02blivetok{i} survivor page"),
                acl_ref: 0,
                is_public_world: true,
                member_owner_id: None,
                chunks: vec![(
                    u64::from(i) + 1,
                    0,
                    EMB_READY,
                    format!("sa02blivetok{i} survivor page"),
                    None,
                )],
                edge_deltas: Vec::new(),
                request_id: Some(format!("sa02b-live-{i}")),
            })
            .unwrap();
    }

    let canary_page = "CANARYSA02BPURGEPAGE888XYZ";
    engine
        .put_page(PutPageInput {
            dense_slot: Some(5),
            page_id: Some(6),
            source_id: "default".into(),
            slug: format!("sa02b/{canary_page}"),
            title: canary_page.into(),
            page_type: "type-000".into(),
            body: format!("secret payload {canary_page} erase me"),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![(
                6,
                0,
                EMB_READY,
                format!("secret payload {canary_page} erase me"),
                None,
            )],
            edge_deltas: Vec::new(),
            request_id: Some("sa02b-victim".into()),
        })
        .unwrap();

    assert!(scan_dir_for_needle(&dir, canary_page.as_bytes()) > 0);
    engine.purge_page(5, Some("sa02b-purge-5".into())).unwrap();

    drop(engine);
    let reopened = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
    let snap = reopened.snapshot();
    let live = reopened.roaring.live_pages(&snap).unwrap();

    for i in 0..5_u32 {
        assert!(
            live.contains(i),
            "SA-02b: uncheckpointed live page slot {i} MUST survive in roaring.live_pages after unrelated purge_page + reopen"
        );
        let q = reopened
            .query(&QueryRequest {
                text: Some(format!("sa02blivetok{i}")),
                mode: QueryMode::Lexical,
                top_k: 5,
                caller_id: Some("reader-1".into()),
                use_graph_boost: false,
                parallel_hybrid: false,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(
            q.hits.len(),
            1,
            "SA-02b: live page slot {i} MUST remain searchable with caller_id after reopen"
        );
    }
    assert!(!live.contains(5));
    assert_eq!(
        scan_dir_for_needle(&dir, canary_page.as_bytes()),
        0,
        "SA-02b: purged page canary bytes MUST be 0 on disk"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn probe5_sa03_emb_null_survives_wal_replay_and_checkpoint_reopen() {
    let dir = temp_test_dir("sa03");
    let engine = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();

    let (base_qvec, base_fp16) = make_unit_fp16_vector(7001);
    for i in 0..15_u32 {
        engine
            .put_page(PutPageInput {
                dense_slot: Some(i),
                page_id: Some(u64::from(i) + 1),
                source_id: "default".into(),
                slug: format!("sa03/emb-{i}"),
                title: format!("Embedded {i}"),
                page_type: "type-000".into(),
                body: format!("ordinary embedded distractor article {i}"),
                acl_ref: 0,
                is_public_world: true,
                member_owner_id: None,
                chunks: vec![(
                    u64::from(i) + 1,
                    0,
                    EMB_READY,
                    format!("ordinary embedded distractor article {i}"),
                    Some(base_fp16.clone()),
                )],
                edge_deltas: Vec::new(),
                request_id: None,
            })
            .unwrap();
    }

    // Write unembedded EMB_NULL target page (NO vector!)
    engine
        .put_page(PutPageInput {
            dense_slot: Some(15),
            page_id: Some(16),
            source_id: "default".into(),
            slug: "sa03/null-target".into(),
            title: "Null Target".into(),
            page_type: "type-000".into(),
            body: "sa03nullunique astrophysical interferometry telescope".into(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![(
                16,
                0,
                EMB_NULL,
                "sa03nullunique astrophysical interferometry telescope".into(),
                None,
            )],
            edge_deltas: Vec::new(),
            request_id: None,
        })
        .unwrap();

    let q_hybrid = QueryRequest {
        text: Some("sa03nullunique astrophysical interferometry telescope".into()),
        vector: Some(base_qvec),
        mode: QueryMode::Hybrid,
        top_k: 10,
        use_graph_boost: false,
        parallel_hybrid: false,
        ..Default::default()
    };

    let pre = engine.query(&q_hybrid).unwrap();
    assert!(
        pre.hits
            .iter()
            .any(|h| h.dense_slot == 15 && h.from_null_vector_rescue),
        "baseline before restart must rescue EMB_NULL slot 15"
    );

    // 1. Clean reopen WITHOUT checkpoint (pure WAL replay!)
    drop(engine);
    let replayed = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
    let post_replay = replayed.query(&q_hybrid).unwrap();
    assert!(
        post_replay
            .hits
            .iter()
            .any(|h| h.dense_slot == 15 && h.from_null_vector_rescue),
        "SA-03: EMB_NULL must survive WAL replay without checkpoint and trigger NULL-vector rescue!"
    );

    // 2. Checkpoint + clean reopen (on-disk segment!)
    replayed.compact_and_checkpoint(false).unwrap();
    drop(replayed);
    let post_cp = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
    let post_cp_res = post_cp.query(&q_hybrid).unwrap();
    assert!(
        post_cp_res
            .hits
            .iter()
            .any(|h| h.dense_slot == 15 && h.from_null_vector_rescue),
        "SA-03: EMB_NULL must survive checkpoint + clean reopen and trigger NULL-vector rescue!"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn probe6_sa04_http_unknown_routes_return_404() {
    let dir = temp_test_dir("sa04");
    let engine = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
    let srv = FairHttpServer::start(engine, HttpServerConfig::default_at("127.0.0.1:0")).unwrap();
    let addr = srv.bound_addr.clone();

    let (st_health, _) = send_raw_http(
        &addr,
        "GET /health HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\n\r\n",
    );
    assert_eq!(st_health, 200, "GET /health must return 200");

    let (st_op, _) = send_raw_http(
        &addr,
        "GET /op?rw=r&c=0 HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\n\r\n",
    );
    assert_eq!(st_op, 200, "GET /op?rw=r must return 200");

    let (st_compact, _) = send_raw_http(
        &addr,
        &format!(
            "POST /admin/compact HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {}\r\nContent-Length: 0\r\n\r\n",
            srv.auth_token
        ),
    );
    assert_eq!(st_compact, 200, "authenticated POST /admin/compact must return 200");

    let (st_404_a, _) = send_raw_http(
        &addr,
        "POST /v1/nonexistent HTTP/1.1\r\nHost: localhost\r\nContent-Length: 2\r\n\r\n{}",
    );
    assert_eq!(
        st_404_a, 404,
        "SA-04: POST /v1/nonexistent MUST return 404 Not Found"
    );

    let (st_404_b, _) = send_raw_http(
        &addr,
        "POST /v1/query HTTP/1.1\r\nHost: localhost\r\nContent-Length: 2\r\n\r\n{}",
    );
    assert_eq!(
        st_404_b, 404,
        "SA-04: POST /v1/query (unimplemented on HTTP; RPC lives on --uds) MUST return 404 Not Found"
    );

    srv.stop();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn probe7_sa05_http_op_runs_vector_and_multilink_workload_when_vectors_present() {
    let dir = temp_test_dir("sa05");
    let mut pages = Vec::new();
    for i in 0..32_u32 {
        let (_, fp16) = make_unit_fp16_vector(12_000 + u64::from(i));
        pages.push(BulkBuildPage {
            dense_slot: i,
            page_id: u64::from(i) + 1,
            slug: format!("sa05/doc-{i}"),
            title: format!("Doc {i}"),
            body: format!("wiki page history science document {i}"),
            type_id: 0,
            source_id: 0,
            acl_ref: 0,
            is_public_world: true,
            is_deleted: false,
            is_quarantined: false,
            is_oversized: false,
            tags: Vec::new(),
            chunks: vec![BulkBuildChunk {
                chunk_id: u64::from(i) + 1,
                section_id: 0,
                emb_state: EMB_READY,
                text: format!("wiki page history science document {i}"),
                fp16_vec: Some(fp16),
            }],
        });
    }
    let mut types = HashMap::new();
    types.insert("type-000".into(), 0);
    let mut sources = HashMap::new();
    sources.insert("default".into(), 0);
    let ivf_cfg = IvfPqBuildConfig {
        num_clusters: 4,
        seed: 284464,
        coarse_iters: 3,
        pq_iters: 3,
        max_train_samples: 32,
    };
    let engine = IntegratedEngine::build_bulk(
        &dir,
        &pages,
        &[(0, 1, LinkKind::WikiLink)],
        &types,
        &sources,
        &ivf_cfg,
        EngineOpenConfig::default(),
    )
    .unwrap();

    let srv = FairHttpServer::start(engine.clone(), HttpServerConfig::default_at("127.0.0.1:0")).unwrap();
    let addr = srv.bound_addr.clone();

    let preads_before = engine.vector.fp16.pread_count();
    for i in 0..20 {
        let (st, _) = send_raw_http(
            &addr,
            &format!("GET /op?rw=r&c={i} HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\n\r\n"),
        );
        assert_eq!(st, 200);
    }
    let preads_after = engine.vector.fp16.pread_count();
    assert!(
        preads_after > preads_before,
        "SA-05: GET /op?rw=r on a vector-populated store MUST execute 1024d vector/hybrid queries (preads {preads_before} -> {preads_after})"
    );

    let edges_before = engine.csr.live_edge_count_approx();
    let l0_before = engine.vector.l0_vector_count();
    for i in 0..2 {
        let (st, _) = send_raw_http(
            &addr,
            &format!(
                "POST /op?rw=w&c={i} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {}\r\nContent-Length: 0\r\n\r\n",
                srv.auth_token
            ),
        );
        assert_eq!(st, 200);
    }
    let edges_after = engine.csr.live_edge_count_approx();
    let l0_after = engine.vector.l0_vector_count();
    assert!(
        edges_after >= edges_before + 18,
        "SA-05: GET /op?rw=w MUST write multi-link edges (9/write, edges {edges_before} -> {edges_after})"
    );
    assert!(
        l0_after >= l0_before + 2,
        "SA-05: GET /op?rw=w on vector store MUST write 1024d FP16 vectors (l0 {l0_before} -> {l0_after})"
    );

    srv.stop();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn probe8_sa07_public_world_idf_updates_dynamically_after_on_disk_private_flip() {
    let dir = temp_test_dir("sa07");
    let engine = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();

    for i in 0..30_u32 {
        let txt = if i == 0 {
            "sa07anchor sharedtopic uniquealpha".to_string()
        } else {
            format!("sharedtopic background document {i}")
        };
        engine
            .put_page(PutPageInput {
                dense_slot: Some(i),
                page_id: Some(u64::from(i) + 1),
                source_id: "default".into(),
                slug: format!("sa07/pub-{i}"),
                title: format!("Pub {i}"),
                page_type: "type-000".into(),
                body: txt.clone(),
                acl_ref: 0,
                is_public_world: true,
                member_owner_id: None,
                chunks: vec![(u64::from(i) + 1, 0, EMB_READY, txt, None)],
                edge_deltas: Vec::new(),
                request_id: None,
            })
            .unwrap();
    }

    // Flush all 30 public pages into an immutable on-disk GBBM2503 segment!
    engine.compact_and_checkpoint(true).unwrap();

    let q_pub = QueryRequest {
        text: Some("sa07anchor sharedtopic".into()),
        mode: QueryMode::Lexical,
        top_k: 5,
        public_world_idf: true,
        use_graph_boost: false,
        parallel_hybrid: false,
        ..Default::default()
    };
    let score_before = engine.query(&q_pub).unwrap().hits[0].score;

    // Flip 20/30 on-disk public pages (slots 10..30) to private via UpdatePolicy!
    engine
        .update_policy(
            7,
            AclPolicyRule {
                acl_ref: 7,
                is_public_world: false,
                allowed_principals: BTreeSet::new(),
            },
            (10..30_u32).collect(),
        )
        .unwrap();

    let score_after = engine.query(&q_pub).unwrap().hits[0].score;
    assert!(
        (score_after - score_before).abs() > 1e-6,
        "SA-07: flipping 20/30 on-disk public pages to private MUST change public_world_idf score (before={score_before}, after={score_after})"
    );

    // Must remain dynamically reflected even after Tier-1 checkpoint + clean reopen!
    engine.compact_and_checkpoint(false).unwrap();
    drop(engine);
    let reopened = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
    let score_after_reopen = reopened.query(&q_pub).unwrap().hits[0].score;
    assert!(
        (score_after_reopen - score_after).abs() < 1e-9,
        "SA-07: post-flip public_world_idf MUST persist across checkpoint + reopen (after={score_after}, reopen={score_after_reopen})"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn probe9_sa07_zero_raw_nul_bytes_in_workspace_rs_sources() {
    let ws_root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap();
    let mut offenders = Vec::new();
    fn visit(dir: &Path, out: &mut Vec<String>) {
        for ent in std::fs::read_dir(dir).unwrap() {
            let ent = ent.unwrap();
            let p = ent.path();
            if p.is_dir() {
                if p.file_name().and_then(|s| s.to_str()) == Some("target") {
                    continue;
                }
                visit(&p, out);
            } else if p.extension().and_then(|s| s.to_str()) == Some("rs") {
                let bytes = std::fs::read(&p).unwrap();
                if let Some(pos) = bytes.iter().position(|&b| b == 0) {
                    out.push(format!("{}: offset {pos}", p.display()));
                }
            }
        }
    }
    visit(ws_root, &mut offenders);
    assert!(
        offenders.is_empty(),
        "SA-07: raw 0x00 NUL byte(s) found in .rs sources: {offenders:?}"
    );
}

#[test]
fn probe2b_sa01b_wal_logged_grant_principal_survives_uncheckpointed_reopen_and_scrub() {
    let dir = temp_test_dir("sa01b_wal");
    let engine = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();

    engine
        .update_policy(
            7,
            AclPolicyRule {
                acl_ref: 7,
                is_public_world: false,
                allowed_principals: BTreeSet::new(),
            },
            Vec::new(),
        )
        .unwrap();
    engine.grant_principal("dave", 7).unwrap();
    engine.grant_principal("eve", 7).unwrap();
    engine.revoke_grant("eve", None).unwrap();

    engine
        .put_page(PutPageInput {
            dense_slot: Some(0),
            page_id: Some(1),
            source_id: "default".into(),
            slug: "restricted/wal-grant".into(),
            title: "Restricted WAL Grant".into(),
            page_type: "type-000".into(),
            body: "sa01bwalgranttoken secret".into(),
            acl_ref: 7,
            is_public_world: false,
            member_owner_id: None,
            chunks: vec![(1, 0, EMB_READY, "sa01bwalgranttoken secret".into(), None)],
            edge_deltas: Vec::new(),
            request_id: Some("sa01b-wal-0".into()),
        })
        .unwrap();
    engine
        .put_page(PutPageInput {
            dense_slot: Some(1),
            page_id: Some(2),
            source_id: "default".into(),
            slug: "public/scrub-victim".into(),
            title: "Victim".into(),
            page_type: "type-000".into(),
            body: "victim scrub body".into(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![(2, 0, EMB_READY, "victim scrub body".into(), None)],
            edge_deltas: Vec::new(),
            request_id: Some("sa01b-wal-1".into()),
        })
        .unwrap();

    let (pe_before, ge_before) = engine.wal.epochs();
    assert!(pe_before >= 1 && ge_before >= 3);

    // 1. Clean reopen WITHOUT checkpoint (pure WAL replay of WalOp::GrantPrincipal!)
    drop(engine);
    let replayed = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
    let q_dave = QueryRequest {
        text: Some("sa01bwalgranttoken".into()),
        mode: QueryMode::Lexical,
        top_k: 10,
        caller_id: Some("dave".into()),
        use_graph_boost: false,
        parallel_hybrid: false,
        ..Default::default()
    };
    let q_eve = QueryRequest {
        caller_id: Some("eve".into()),
        ..q_dave.clone()
    };
    assert_eq!(replayed.query(&q_dave).unwrap().hits.len(), 1);
    assert_eq!(replayed.query(&q_eve).unwrap().hits.len(), 0);

    // 2. Unrelated purge_page -> physical_scrub_wal -> clean reopen; verify grants AND epochs preserved!
    replayed.purge_page(1, Some("sa01b-wal-purge".into())).unwrap();
    drop(replayed);
    let scrubbed = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
    let (pe_after, ge_after) = scrubbed.wal.epochs();
    assert!(
        pe_after >= pe_before && ge_after >= ge_before,
        "ACL epochs must not regress across physical_scrub_wal ({pe_before},{ge_before}) -> ({pe_after},{ge_after})"
    );
    assert_eq!(scrubbed.query(&q_dave).unwrap().hits.len(), 1);
    assert_eq!(scrubbed.query(&q_eve).unwrap().hits.len(), 0);

    // 3. Re-granting a previously revoked principal BEFORE checkpoint must work immediately!
    scrubbed.grant_principal("eve", 7).unwrap();
    assert_eq!(scrubbed.query(&q_eve).unwrap().hits.len(), 1);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn probe4b_sa02_mid_purge_sigkill_preserves_unrelated_acked_writes() {
    use std::io::{BufRead, BufReader};
    use std::process::{Command, Stdio};

    let bin = env!("CARGO_BIN_EXE_gbrain-stage1");
    for fp in ["pre_segment_fsync", "pre_current_rename", "pre_old_segment_unlink"] {
        let dir = temp_test_dir(&format!("sa02_sigkill_{fp}"));
        let engine = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
        for i in 0..5_u32 {
            let (_, fp16) = make_unit_fp16_vector(4100 + u64::from(i));
            engine
                .put_page(PutPageInput {
                    dense_slot: Some(i),
                    page_id: Some(u64::from(i) + 1),
                    source_id: "default".into(),
                    slug: format!("midpurge/keep-{i}"),
                    title: format!("Keep {i}"),
                    page_type: "type-000".into(),
                    body: format!("midpurgetok{i} unrelated acked survivor"),
                    acl_ref: 0,
                    is_public_world: true,
                    member_owner_id: None,
                    chunks: vec![(
                        u64::from(i) + 1,
                        0,
                        EMB_READY,
                        format!("midpurgetok{i} unrelated acked survivor"),
                        Some(fp16),
                    )],
                    edge_deltas: vec![PackedEdgeDelta {
                        src_slot: i,
                        dst_slot: (i + 1) % 5,
                        kind: LinkKind::WikiLink,
                        op: EdgeDeltaOp::Add,
                    }],
                    request_id: Some(format!("midpurge-keep-{i}")),
                })
                .unwrap();
        }
        engine
            .put_page(PutPageInput {
                dense_slot: Some(5),
                page_id: Some(6),
                source_id: "default".into(),
                slug: "midpurge/victim".into(),
                title: "Victim".into(),
                page_type: "type-000".into(),
                body: "midpurgevictim target".into(),
                acl_ref: 0,
                is_public_world: true,
                member_owner_id: None,
                chunks: vec![(6, 0, EMB_READY, "midpurgevictim target".into(), None)],
                edge_deltas: Vec::new(),
                request_id: Some("midpurge-victim".into()),
            })
            .unwrap();
        drop(engine);

        // Spawn purge child armed with failpoint inside BM25 full merge (BEFORE WAL scrub!) and SIGKILL it!
        let mut child = Command::new(bin)
            .args(["purge", "--db", dir.to_str().unwrap(), "--slot", "5"])
            .env("GBRAIN_CRASH_FAILPOINT", fp)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let mut ready = false;
        if let Some(stdout) = child.stdout.take() {
            let reader = BufReader::new(stdout);
            for line in reader.lines().map_while(Result::ok) {
                if line.contains("FAILPOINT_READY:") {
                    ready = true;
                    break;
                }
            }
        }
        assert!(ready, "failpoint {fp} must trigger before SIGKILL");
        child.kill().unwrap();
        let _ = child.wait();

        // Reopen after mid-purge SIGKILL: ALL 5 unrelated acked pages MUST survive intact!
        let recovered = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
        let snap = recovered.snapshot();
        let live = recovered.roaring.live_pages(&snap).unwrap();
        for i in 0..5_u32 {
            assert!(
                recovered.get_page(&i.to_string(), None).unwrap().is_some(),
                "mid-purge SIGKILL at {fp} must not lose meta slot {i}"
            );
            assert!(
                live.contains(i),
                "mid-purge SIGKILL at {fp} must not lose roaring live slot {i}"
            );
            let bm = recovered
                .query(&QueryRequest {
                    text: Some(format!("midpurgetok{i}")),
                    mode: QueryMode::Lexical,
                    top_k: 5,
                    use_graph_boost: false,
                    parallel_hybrid: false,
                    ..Default::default()
                })
                .unwrap();
            assert_eq!(
                bm.hits.len(),
                1,
                "mid-purge SIGKILL at {fp} must not lose bm25 slot {i}"
            );
            let bl = recovered.backlinks((i + 1) % 5, None, None).unwrap();
            assert!(
                bl.iter().any(|e| e.neighbor == i),
                "mid-purge SIGKILL at {fp} must not lose csr edge {i}"
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[test]
fn probe8b_disk_built_public_to_private_acl_rebind_stays_private_after_checkpoint() {
    let dir = temp_test_dir("sa01_rebind");
    let mut pages = Vec::new();
    for i in 0..8_u32 {
        pages.push(BulkBuildPage {
            dense_slot: i,
            page_id: u64::from(i) + 1,
            slug: format!("rebind/doc-{i}"),
            title: format!("Doc {i}"),
            body: format!("rebindtoken document {i}"),
            type_id: 0,
            source_id: 0,
            acl_ref: 0,
            is_public_world: true,
            is_deleted: false,
            is_quarantined: false,
            is_oversized: false,
            tags: Vec::new(),
            chunks: vec![BulkBuildChunk {
                chunk_id: u64::from(i) + 1,
                section_id: 0,
                emb_state: EMB_READY,
                text: format!("rebindtoken document {i}"),
                fp16_vec: None,
            }],
        });
    }
    let mut types = HashMap::new();
    types.insert("type-000".into(), 0);
    let mut sources = HashMap::new();
    sources.insert("default".into(), 0);
    let ivf_cfg = IvfPqBuildConfig {
        num_clusters: 4,
        seed: 284464,
        coarse_iters: 2,
        pq_iters: 2,
        max_train_samples: 8,
    };
    let engine = IntegratedEngine::build_bulk(
        &dir,
        &pages,
        &[],
        &types,
        &sources,
        &ivf_cfg,
        EngineOpenConfig::default(),
    )
    .unwrap();

    // Move disk-built public slots 4..8 to private acl_ref=7 (only alice allowed)
    let mut allowed = BTreeSet::new();
    allowed.insert("alice".to_string());
    engine
        .update_policy(
            7,
            AclPolicyRule {
                acl_ref: 7,
                is_public_world: false,
                allowed_principals: allowed,
            },
            vec![4, 5, 6, 7],
        )
        .unwrap();

    let q_stranger = QueryRequest {
        text: Some("rebindtoken".into()),
        mode: QueryMode::Lexical,
        top_k: 16,
        caller_id: Some("stranger".into()),
        use_graph_boost: false,
        parallel_hybrid: false,
        ..Default::default()
    };
    let q_alice = QueryRequest {
        caller_id: Some("alice".into()),
        ..q_stranger.clone()
    };
    assert_eq!(engine.query(&q_stranger).unwrap().hits.len(), 4);
    assert_eq!(engine.query(&q_alice).unwrap().hits.len(), 8);

    // Must NOT leak back to stranger after checkpoint OR after clean reopen!
    engine.compact_and_checkpoint(false).unwrap();
    assert_eq!(engine.query(&q_stranger).unwrap().hits.len(), 4);
    assert_eq!(engine.query(&q_alice).unwrap().hits.len(), 8);

    drop(engine);
    let reopened = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
    assert_eq!(reopened.query(&q_stranger).unwrap().hits.len(), 4);
    assert_eq!(reopened.query(&q_alice).unwrap().hits.len(), 8);

    let _ = std::fs::remove_dir_all(&dir);
}
