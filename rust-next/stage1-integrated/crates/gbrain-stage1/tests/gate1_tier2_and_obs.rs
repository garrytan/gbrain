#![forbid(unsafe_code)]

use gbrain_bm25::{Bm25ChunkInput, Bm25Segment, TieredBm25Engine};
use gbrain_contract::{LinkKind, Lsn};
use gbrain_meta_graph::{AclPolicyRule, EMB_NULL, EMB_QUARANTINED, EMB_READY};
use gbrain_stage1::engine::{
    BulkBuildChunk, BulkBuildPage, EngineOpenConfig, IntegratedEngine, PutPageInput, QueryMode,
    QueryRequest, make_unit_fp16_vector,
};
use gbrain_stage1::http::{FairHttpServer, HttpServerConfig, validate_http_bind_addr};
use gbrain_vector::fp16::{DIM, FP16_VEC_BYTES};
use gbrain_vector::ivfpq::IVFPQ_MAGIC_V2;
use gbrain_vector::{Fp16DirEntry, IvfPqBuildConfig, VectorEngine, VectorSearchOptions};
use std::collections::{BTreeSet, HashMap};
use std::io::{self, Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::process::Command;
use std::time::{Duration, Instant};

fn tmp_dir(name: &str) -> PathBuf {
    let p = std::env::temp_dir().join(format!(
        "gbrain_gate1_{name}_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let _ = std::fs::remove_dir_all(&p);
    std::fs::create_dir_all(&p).unwrap();
    p
}

fn send_http(addr: &str, raw_req: &str) -> (u16, String) {
    let mut s = TcpStream::connect(addr).expect("connect http");
    s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    s.write_all(raw_req.as_bytes()).unwrap();
    let mut buf = Vec::new();
    let mut tmp = [0_u8; 4096];
    loop {
        let n = s.read(&mut tmp).unwrap_or(0);
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(hdr_end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            let hdr_str = String::from_utf8_lossy(&buf[..hdr_end]);
            let mut clen = 0_usize;
            for line in hdr_str.lines().skip(1) {
                if let Some((k, v)) = line.split_once(':')
                    && k.trim().eq_ignore_ascii_case("content-length")
                {
                    clen = v.trim().parse().unwrap_or(0);
                }
            }
            if buf.len() >= hdr_end + 4 + clen {
                let status = hdr_str
                    .lines()
                    .next()
                    .and_then(|l| l.split_whitespace().nth(1))
                    .and_then(|c| c.parse::<u16>().ok())
                    .unwrap_or(0);
                let body = String::from_utf8_lossy(&buf[hdr_end + 4..hdr_end + 4 + clen]).to_string();
                return (status, body);
            }
        }
    }
    (0, String::new())
}

#[test]
fn gate1_obs01_loopback_fail_closed_and_explicit_override() {
    // Non-loopback IPv4 and IPv6 addresses MUST be rejected fail-closed by default
    let err_any4 = validate_http_bind_addr("0.0.0.0:0", false).unwrap_err();
    assert_eq!(err_any4.kind(), io::ErrorKind::PermissionDenied);

    let err_pub = validate_http_bind_addr("192.0.2.1:8080", false).unwrap_err();
    assert_eq!(err_pub.kind(), io::ErrorKind::PermissionDenied);

    let err_any6 = validate_http_bind_addr("[::]:0", false).unwrap_err();
    assert_eq!(err_any6.kind(), io::ErrorKind::PermissionDenied);

    // Loopback addresses pass fail-closed validation
    assert!(validate_http_bind_addr("127.0.0.1:0", false).is_ok());
    assert!(validate_http_bind_addr("[::1]:0", false).is_ok());

    // FairHttpServer::start itself refuses 0.0.0.0:0 without allow_non_loopback
    let dir = tmp_dir("obs01");
    let engine = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
    let mut bad_cfg = HttpServerConfig::default_at("0.0.0.0:0");
    bad_cfg.allow_non_loopback = false;
    let err = FairHttpServer::start(engine.clone(), bad_cfg).err().unwrap();
    assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);

    // Explicit opt-in override allows binding 0.0.0.0:0 in test harnesses
    let mut ok_cfg = HttpServerConfig::default_at("0.0.0.0:0");
    ok_cfg.allow_non_loopback = true;
    let srv = FairHttpServer::start(engine, ok_cfg).unwrap();
    srv.stop();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn gate1_obs02_startup_prewarm_and_live_tier2_http_compaction() {
    let dir = tmp_dir("obs02");
    let mut pages = Vec::with_capacity(1_024);
    for slot in 0..1_024_u32 {
        let (_, fp16) = make_unit_fp16_vector(10_000 + u64::from(slot));
        pages.push(BulkBuildPage {
            dense_slot: slot,
            page_id: u64::from(slot) + 1,
            slug: format!("p/{slot}"),
            title: format!("Page {slot}"),
            body: format!("wiki page history science quantum neural token{slot}"),
            type_id: (slot % 4) as u16,
            source_id: 0,
            acl_ref: 0,
            is_public_world: true,
            is_deleted: false,
            is_quarantined: false,
            is_oversized: false,
            tags: Vec::new(),
            chunks: vec![BulkBuildChunk {
                chunk_id: u64::from(slot) + 1,
                section_id: 0,
                emb_state: EMB_READY,
                text: format!("wiki page history science quantum neural token{slot}"),
                fp16_vec: Some(fp16),
            }],
        });
    }
    let mut types = HashMap::new();
    for t in 0..4_u16 {
        types.insert(format!("type-{t:03}"), t);
    }
    let mut sources = HashMap::new();
    sources.insert("default".into(), 0);
    let ivf_cfg = IvfPqBuildConfig {
        num_clusters: 16,
        seed: 284464,
        coarse_iters: 3,
        pq_iters: 3,
        max_train_samples: 512,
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

    // Add 1 extra BM25 segment so we have 2 segments on disk before HTTP Tier-2 compaction
    for round in 0..1_u32 {
        let slot = 2000 + round;
        let (_, fp16) = make_unit_fp16_vector(20_000 + u64::from(round));
        engine
            .put_page(PutPageInput {
                dense_slot: Some(slot),
                page_id: Some(u64::from(slot) + 1),
                source_id: "default".into(),
                slug: format!("extra/{round}"),
                title: format!("Extra {round}"),
                page_type: "type-000".into(),
                body: format!("extra wiki page history science round{round}"),
                acl_ref: 0,
                is_public_world: true,
                member_owner_id: None,
                chunks: vec![(
                    u64::from(slot) + 1,
                    0,
                    EMB_READY,
                    format!("extra wiki page history science round{round}"),
                    Some(fp16),
                )],
                edge_deltas: Vec::new(),
                request_id: Some(format!("obs02-extra-{round}")),
            })
            .unwrap();
        engine.compact_and_checkpoint(false).unwrap();
    }
    assert!(engine.bm25.segment_count() >= 2);
    assert_eq!(engine.vector.fp16.pread_count(), 0);

    let srv = FairHttpServer::start(engine.clone(), HttpServerConfig::default_at("127.0.0.1:0")).unwrap();
    let addr = srv.bound_addr.clone();

    // OBS-02 proof: startup pre-warm ALREADY populated the FP16 & IVF-PQ caches before any HTTP op!
    assert!(
        engine.vector.fp16.pread_count() > 0,
        "OBS-02: startup pre-warm must warm 16-vector HTTP pool on >=1,000-vector store"
    );

    // Trigger live non-blocking Tier-2 compaction over HTTP while serving reads!
    let (st, body) = send_http(
        &addr,
        &format!(
            "POST /admin/compact?tier=2&rate_mbps=64 HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {}\r\nContent-Length: 0\r\n\r\n",
            srv.auth_token
        ),
    );
    assert_eq!(st, 200, "body={body}");
    assert!(body.contains("\"tier\":2"), "body={body}");
    assert!(body.contains("\"blocking\":false"), "body={body}");

    let deadline = Instant::now() + Duration::from_secs(10);
    let mut compacted = false;
    while Instant::now() < deadline {
        let (rst, _) = send_http(
            &addr,
            "GET /op?rw=r&c=1&qmode=hybrid5 HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\n\r\n",
        );
        assert_eq!(rst, 200);
        let (hst, hbody) = send_http(
            &addr,
            "GET /health HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\n\r\n",
        );
        assert_eq!(hst, 200);
        if hbody.contains("\"bm25_segments\":1") && hbody.contains("\"tier2_compactions\":1") {
            compacted = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(compacted, "HTTP /admin/compact?tier=2 must collapse segments to 1 cleanly");

    srv.stop();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn gate1_obs03_sr1_adapter_classifies_supersedes_cycle_as_invalid_isolated() {
    let dir = tmp_dir("obs03");
    let exe = env!("CARGO_BIN_EXE_gbrain-stage1");
    let out = Command::new(exe)
        .args([
            "sr1-adapter",
            "--dir",
            dir.to_str().unwrap(),
            "--writers",
            "2",
            "--ops",
            "16",
            "--profile",
            "lex",
            "--inject-cycle-every",
            "4",
        ])
        .output()
        .expect("run sr1-adapter");
    assert!(
        out.status.success(),
        "sr1-adapter failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8_lossy(&out.stdout);
    let json: serde_json::Value = serde_json::from_str(stdout.trim()).expect("valid json");
    assert_eq!(json["total_writes"].as_u64(), Some(32));
    assert_eq!(json["invalid_isolated"].as_u64(), Some(8));
    assert_eq!(json["valid_persisted"].as_u64(), Some(24));
    assert_eq!(json["other_errors"].as_u64(), Some(0));
    assert_eq!(json["lost_updates"].as_u64(), Some(0));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn gate1_tier2_10_to_1_parity_public_world_idf_flips_quarantined_and_timing() {
    let dir = tmp_dir("tier2_parity");
    // Build a 10-segment BM25 store via TieredBm25Engine::publish_streaming_segments + IntegratedEngine
    let mut pages = Vec::new();
    for slot in 0..400_u32 {
        let (_, fp16) = make_unit_fp16_vector(70_000 + u64::from(slot));
        let is_q = slot % 40 == 7;
        let is_null = !is_q && (slot % 25 == 3);
        let is_pub = slot % 2 == 0;
        let body = format!(
            "quantum neural graph sparse attention transformer token{} topic{}",
            slot % 19,
            slot % 7
        );
        pages.push(BulkBuildPage {
            dense_slot: slot,
            page_id: u64::from(slot) + 1,
            slug: format!("t2/{slot}"),
            title: format!("T2 Page {slot}"),
            body: body.clone(),
            type_id: (slot % 5) as u16,
            source_id: 0,
            acl_ref: if is_pub { 0 } else { 1 },
            is_public_world: is_pub,
            is_deleted: false,
            is_quarantined: is_q,
            is_oversized: false,
            tags: Vec::new(),
            chunks: vec![BulkBuildChunk {
                chunk_id: u64::from(slot) + 1,
                section_id: 0,
                emb_state: if is_q {
                    EMB_QUARANTINED
                } else if is_null {
                    EMB_NULL
                } else {
                    EMB_READY
                },
                text: body,
                fp16_vec: if is_q || is_null { None } else { Some(fp16) },
            }],
        });
    }
    let mut types = HashMap::new();
    for t in 0..5_u16 {
        types.insert(format!("type-{t:03}"), t);
    }
    let mut sources = HashMap::new();
    sources.insert("default".into(), 0);
    let ivf_cfg = IvfPqBuildConfig {
        num_clusters: 8,
        seed: 284464,
        coarse_iters: 3,
        pq_iters: 3,
        max_train_samples: 256,
    };
    let engine = IntegratedEngine::build_bulk(
        &dir,
        &pages,
        &[(0, 2, LinkKind::WikiLink), (2, 4, LinkKind::WikiLink)],
        &types,
        &sources,
        &ivf_cfg,
        EngineOpenConfig::default(),
    )
    .unwrap();
    drop(engine);

    // Replace bm25/ with 10 separate immutable segments (simulating multi-segment 782k/1M store!)
    let bm_dir = dir.join("bm25");
    let _ = std::fs::remove_dir_all(&bm_dir);
    std::fs::create_dir_all(&bm_dir).unwrap();
    let mut seg_names = Vec::new();
    for s in 0..10_usize {
        let mut inputs = Vec::new();
        for p in &pages[s * 40..(s + 1) * 40] {
            if p.is_quarantined {
                continue;
            }
            let c = &p.chunks[0];
            inputs.push(Bm25ChunkInput {
                chunk_id: c.chunk_id,
                dense_slot: p.dense_slot,
                section_id: 0,
                emb_state: c.emb_state,
                is_public_at_build: p.is_public_world,
                text: c.text.clone(),
                pre_tokens: None,
            });
        }
        let name = format!("bm25_seg_{:010}.bin", s + 1);
        Bm25Segment::build_to_path(&bm_dir.join(&name), (s + 1) as u64, Lsn(1), Lsn(1), &inputs)
            .unwrap();
        seg_names.push(name);
    }
    TieredBm25Engine::publish_streaming_segments(&dir, Lsn(1), seg_names).unwrap();

    let engine = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
    assert_eq!(engine.bm25.segment_count(), 10);

    // Dynamically flip public slots 0, 2, 4 -> private BEFORE Tier-2 compaction!
    engine
        .update_policy(
            99,
            AclPolicyRule {
                acl_ref: 99,
                is_public_world: false,
                allowed_principals: BTreeSet::from(["alice".to_string()]),
            },
            vec![0, 2, 4],
        )
        .unwrap();

    let (qv, _) = make_unit_fp16_vector(70_010);
    let q_text = "quantum neural graph sparse token2";

    let before_all = engine
        .query(&QueryRequest {
            text: Some(q_text.into()),
            mode: QueryMode::Lexical,
            top_k: 10,
            public_world_idf: false,
            ..Default::default()
        })
        .unwrap();
    let before_pub = engine
        .query(&QueryRequest {
            text: Some(q_text.into()),
            mode: QueryMode::Lexical,
            top_k: 10,
            public_world_idf: true,
            ..Default::default()
        })
        .unwrap();
    let before_hyb = engine
        .query(&QueryRequest {
            text: Some(q_text.into()),
            vector: Some(qv),
            mode: QueryMode::Hybrid,
            top_k: 10,
            use_graph_boost: true,
            parallel_hybrid: true,
            ..Default::default()
        })
        .unwrap();
    assert!(before_hyb.timing.total_ms >= 0.0);
    assert!(before_hyb.timing.bm25_ms >= 0.0);
    assert!(before_hyb.timing.vector_total_ms >= 0.0);

    // Run rate-limited streaming Tier-2 compaction (10 -> 1)!
    let t2_info = engine.compact_tier2(32 * 1024 * 1024).unwrap();
    assert_eq!(t2_info["segments_before"].as_u64(), Some(10));
    assert_eq!(t2_info["segments_after"].as_u64(), Some(1));
    assert_eq!(engine.bm25.segment_count(), 1);

    let after_all = engine
        .query(&QueryRequest {
            text: Some(q_text.into()),
            mode: QueryMode::Lexical,
            top_k: 10,
            public_world_idf: false,
            ..Default::default()
        })
        .unwrap();
    let after_pub = engine
        .query(&QueryRequest {
            text: Some(q_text.into()),
            mode: QueryMode::Lexical,
            top_k: 10,
            public_world_idf: true,
            ..Default::default()
        })
        .unwrap();

    // Bit-exact f64 BM25 score & ranking parity across 10 -> 1 Tier-2 compaction (both IDF modes)!
    let sig = |r: &gbrain_stage1::engine::QueryResponse| -> Vec<(u64, u32, u64)> {
        r.hits
            .iter()
            .map(|h| (h.chunk_id, h.dense_slot, h.score.to_bits()))
            .collect()
    };
    assert_eq!(sig(&before_all), sig(&after_all));
    assert_eq!(sig(&before_pub), sig(&after_pub));

    // Zero quarantined pages leaked
    for h in &after_all.hits {
        assert_ne!(h.dense_slot % 40, 7, "quarantined slot {} leaked!", h.dense_slot);
    }

    // Reopen fresh from disk and verify exact parity survives reopen (including public_world_idf flip!)
    drop(engine);
    let reopened = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
    assert_eq!(reopened.bm25.segment_count(), 1);
    let reopen_all = reopened
        .query(&QueryRequest {
            text: Some(q_text.into()),
            mode: QueryMode::Lexical,
            top_k: 10,
            public_world_idf: false,
            ..Default::default()
        })
        .unwrap();
    let reopen_pub = reopened
        .query(&QueryRequest {
            text: Some(q_text.into()),
            mode: QueryMode::Lexical,
            top_k: 10,
            public_world_idf: true,
            ..Default::default()
        })
        .unwrap();
    assert_eq!(sig(&before_all), sig(&reopen_all));
    assert_eq!(sig(&before_pub), sig(&reopen_pub));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn gate1_tier2_sigkill_all_4_compaction_failpoints_zero_corruption() {
    let exe = env!("CARGO_BIN_EXE_gbrain-stage1");
    for fp in [
        "pre_segment_fsync",
        "pre_segment_rename",
        "pre_current_rename",
        "pre_old_segment_unlink",
    ] {
        let dir = tmp_dir(&format!("sigkill_{fp}"));
        let base = Command::new(exe)
            .args(["sigkill-worker", "--db", dir.to_str().unwrap(), "--failpoint", "BASELINE"])
            .env("GBRAIN_BASELINE_TWO_SEGS", "1")
            .output()
            .expect("baseline worker");
        assert!(base.status.success(), "baseline failed for {fp}");

        use std::io::{BufRead, BufReader};
        use std::process::Stdio;
        let mut child = Command::new(exe)
            .args(["sigkill-worker", "--db", dir.to_str().unwrap(), "--failpoint", fp])
            .env("GBRAIN_CRASH_FAILPOINT", fp)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn sigkill worker");
        let stdout = child.stdout.take().expect("piped stdout");
        let mut reader = BufReader::new(stdout);
        let mut saw_ready = false;
        let expected = format!("FAILPOINT_READY:{fp}");
        let mut line = String::new();
        while reader.read_line(&mut line).unwrap_or(0) > 0 {
            if line.trim() == expected {
                saw_ready = true;
                let _ = child.kill(); // genuine OS SIGKILL!
                break;
            }
            line.clear();
        }
        let status = child.wait().expect("wait child");
        assert!(saw_ready, "child MUST hit {expected}");
        assert!(!status.success(), "child MUST die via SIGKILL at {fp}");

        // Reopen cleanly and verify ALL 15 acked pages + BM25 search hits survive!
        let eng = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
        for i in 0..15_u32 {
            let p = eng.get_page(&i.to_string(), None).unwrap();
            assert!(p.is_some(), "slot {i} lost after SIGKILL at {fp}");
            let q = eng
                .query(&QueryRequest {
                    text: Some(format!("crashtoken{i}")),
                    mode: QueryMode::Lexical,
                    top_k: 5,
                    ..Default::default()
                })
                .unwrap();
            assert!(
                q.hits.iter().any(|h| h.dense_slot == i),
                "BM25 hit for slot {i} lost after SIGKILL at {fp}"
            );
        }
        // Subsequent clean Tier-2 compaction MUST succeed after recovery!
        let t2 = eng.compact_tier2(0).unwrap();
        assert_eq!(t2["segments_after"].as_u64(), Some(1));
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[test]
fn gate1_gbivfpq2_hierarchical_build_reopen_recall_and_purge() {
    let dir = tmp_dir("gbivfpq2");
    let n = 18_000_usize;
    let mut entries = Vec::with_capacity(n);
    let mut fp16_bytes = Vec::with_capacity(n * FP16_VEC_BYTES);
    let mut sample_f32s: Vec<[f32; DIM]> = Vec::with_capacity(10);

    // 32 cluster centers + tight perturbations so ANN recall is meaningful & verifiable!
    let centers: Vec<[f32; DIM]> = (0..32_u64)
        .map(|c| make_unit_fp16_vector(900_000 + c).0)
        .collect();
    for i in 0..n {
        let c = &centers[i % 32];
        let (noise, _) = make_unit_fp16_vector(5_000_000 + i as u64);
        let mut v = [0.0_f32; DIM];
        let mut norm2 = 0.0_f64;
        for d in 0..DIM {
            let x = c[d] + 0.18 * noise[d];
            v[d] = x;
            norm2 += f64::from(x) * f64::from(x);
        }
        let inv = (1.0 / norm2.sqrt()) as f32;
        for x in &mut v {
            *x *= inv;
        }
        if i < 10 {
            sample_f32s.push(v);
        }
        let enc = gbrain_vector::encode_f32_slice_to_fp16(&v);
        fp16_bytes.extend_from_slice(&enc);
        entries.push(Fp16DirEntry {
            chunk_id: (i as u64) + 1,
            dense_slot: i as u32,
            emb_state: EMB_READY,
            vector_space_id: 1,
            flags: 0,
        });
    }

    let cfg = IvfPqBuildConfig {
        num_clusters: 600, // > 512 triggers 2-level hierarchical GBIVFPQ2!
        seed: 284464,
        coarse_iters: 4,
        pq_iters: 4,
        max_train_samples: 8_192,
    };
    let ve = VectorEngine::build(&dir, &entries, &fp16_bytes, n as u32, Lsn(1), &cfg, 16, 32).unwrap();
    assert_eq!(ve.num_clusters(), 600);
    drop(ve);

    // Confirm GBIVFPQ2 magic on disk!
    let magic = &std::fs::read(dir.join("ivfpq_index.bin")).unwrap()[..8];
    assert_eq!(magic, IVFPQ_MAGIC_V2);

    // Reopen fresh from disk and verify exact top-1 self-retrieval + purge!
    let reopened = VectorEngine::open_or_empty(&dir, 16, 32).unwrap();
    let snap = gbrain_contract::ConsistentSnapshot {
        checkpoint_lsn: Lsn(1),
        durable_lsn: Lsn(1),
        policy_epoch: 0,
        caller_grant_epoch: 0,
        wal_tail_mask: gbrain_contract::WalTailMask::default(),
    };
    let opts = VectorSearchOptions {
        top_k: 10,
        nprobe_unfiltered: 48,
        rerank_k: 120,
        ..Default::default()
    };
    for (qi, qv) in sample_f32s.iter().enumerate() {
        let res = reopened.search(qv, None, &snap, &opts).unwrap();
        assert_eq!(res.hits[0].dense_slot, qi as u32, "query {qi} top-1 mismatch");
        assert!(res.ivfpq_ms >= 0.0 && res.fp16_rerank_ms >= 0.0);
    }

    // Physical purge slot 0 -> must vanish completely!
    reopened.physical_purge_slot(0).unwrap();
    let res_after = reopened.search(&sample_f32s[0], None, &snap, &opts).unwrap();
    assert!(res_after.hits.iter().all(|h| h.dense_slot != 0));

    let _ = std::fs::remove_dir_all(&dir);
}
