#![forbid(unsafe_code)]

use gbrain_contract::{
    ConsistentSnapshot, EdgeDeltaOp, LinkKind, Lsn, PackedEdgeDelta, WalChunkPayload, WalOp,
    WalTailMask,
};
use gbrain_meta_graph::{AclPolicyRule, DemandRoaringIndex, EMB_NULL, PackedCsrGraph};
use gbrain_stage1::engine::{
    EngineOpenConfig, IntegratedEngine, PutPageInput, QueryMode, QueryRequest,
};
use std::collections::{BTreeSet, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Barrier, Mutex};

fn temp_dir(tag: &str) -> PathBuf {
    let p = std::env::temp_dir().join(format!(
        "gbrain_gate3_{tag}_{}_{:?}",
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

fn empty_snap() -> ConsistentSnapshot {
    ConsistentSnapshot {
        checkpoint_lsn: Lsn(100),
        durable_lsn: Lsn(100),
        policy_epoch: 0,
        caller_grant_epoch: 0,
        wal_tail_mask: WalTailMask::default(),
    }
}

/// Permanent Bucket C regression for H1 (csr.rs:191):
/// Injects a real filesystem I/O error during PackedCsrGraph::persist_deltas()
/// and proves deltas_dirty stays true so a retry persists 100% of deltas cleanly
/// with 0 lost deltas across reopen.
#[test]
fn h1_csr_persist_deltas_preserves_dirty_on_io_err_and_retries_cleanly() {
    let root = temp_dir("h1_csr");
    let csr = PackedCsrGraph::open_or_empty(&root).unwrap();

    let mut deltas = Vec::new();
    for i in 0..20_u32 {
        deltas.push(PackedEdgeDelta {
            src_slot: i,
            dst_slot: i + 100,
            kind: if i.is_multiple_of(4) {
                LinkKind::Supersedes
            } else {
                LinkKind::WikiLink
            },
            op: EdgeDeltaOp::Add,
        });
    }
    csr.apply_deltas(&deltas);

    // Real deterministic POSIX I/O error: block csr_deltas.bin.tmp with a directory (EISDIR even as root)
    let blocker = root.join("csr_deltas.bin.tmp");
    std::fs::create_dir(&blocker).unwrap();
    let first_err = csr.persist_deltas();
    assert!(
        first_err.is_err(),
        "H1 precondition failed: expected I/O Err when csr_deltas.bin.tmp is blocked by a directory"
    );
    assert!(
        csr.is_deltas_dirty(),
        "H1 invariant violated: deltas_dirty MUST stay true after I/O Err in csr.rs"
    );

    // Clear the I/O blocker and retry persistence
    std::fs::remove_dir(&blocker).unwrap();
    csr.persist_deltas()
        .expect("H1 retry persist_deltas() should succeed once I/O blocker clears");
    assert!(
        !csr.is_deltas_dirty(),
        "H1 invariant: deltas_dirty clears after write + fsync + rename + dir fsync succeed"
    );

    // Simulate crash/reopen after WAL checkpoint advances: ALL 20 edges MUST survive on disk!
    drop(csr);
    let reopened = PackedCsrGraph::open_or_empty(&root).unwrap();
    let snap = empty_snap();
    let mut recovered = 0_usize;
    for i in 0..20_u32 {
        let bl = reopened.backlinks(i + 100, None, &snap).unwrap();
        if bl.iter().any(|e| e.neighbor == i) {
            recovered += 1;
        }
    }
    assert_eq!(
        recovered, 20,
        "H1 LOST CSR DELTAS: only {recovered}/20 edges persisted after I/O Err + retry"
    );
    let _ = std::fs::remove_dir_all(&root);
}

/// Permanent Bucket C regression for H1 (roaring_idx.rs:584):
/// Injects a real filesystem I/O error during DemandRoaringIndex::persist_acl_and_live_updates()
/// and proves deltas_dirty stays true so a retry persists 100% of live/ACL deltas cleanly
/// with 0 lost deltas across reopen.
#[test]
fn h1_roaring_persist_deltas_preserves_dirty_on_io_err_and_retries_cleanly() {
    let root = temp_dir("h1_roaring");
    let roaring = DemandRoaringIndex::open_or_empty(&root).unwrap();

    for slot in 0..10_u32 {
        let is_pub = slot < 5;
        let acl_ref = if is_pub { 0 } else { 7 };
        let op = WalOp::PutPage {
            dense_slot: slot,
            page_id: u64::from(slot) + 1,
            source_id: "src-a".into(),
            slug: format!("notes/h1-page-{slot}"),
            title: format!("H1 Page {slot}"),
            page_type: "note".into(),
            body: format!("body {slot}"),
            acl_ref,
            is_public_world: is_pub,
            member_owner_id: None,
            effective_date_us: 1_700_000_000_000_000,
            revision: 1,
            chunks: vec![WalChunkPayload {
                chunk_id: u64::from(slot) + 1000,
                section_id: 0,
                emb_state: EMB_NULL,
                text: format!("chunk {slot}"),
            }],
            edge_deltas: Vec::new(),
            request_id: None,
            payload_sha256: None,
        };
        roaring.apply_wal_op(&op, Some(1), Some(1));
    }

    // Real deterministic POSIX I/O error on roaring_deltas.bin.tmp
    let blocker = root.join("roaring_deltas.bin.tmp");
    std::fs::create_dir(&blocker).unwrap();
    let first_err = roaring.persist_acl_and_live_updates();
    assert!(
        first_err.is_err(),
        "H1 precondition failed: expected I/O Err when roaring_deltas.bin.tmp is blocked"
    );
    assert!(
        roaring.is_deltas_dirty(),
        "H1 invariant violated: deltas_dirty MUST stay true after I/O Err in roaring_idx.rs"
    );

    // Clear blocker and retry
    std::fs::remove_dir(&blocker).unwrap();
    roaring
        .persist_acl_and_live_updates()
        .expect("H1 retry persist_acl_and_live_updates() must succeed");
    assert!(
        !roaring.is_deltas_dirty(),
        "H1 invariant: deltas_dirty clears after write + fsync + rename + dir fsync succeed"
    );

    drop(roaring);
    let reopened = DemandRoaringIndex::open_or_empty(&root).unwrap();
    let snap = empty_snap();
    let live = reopened.live_pages(&snap).unwrap();
    assert_eq!(
        live.len(),
        10,
        "H1 LOST ROARING DELTAS: only {}/10 live pages survived I/O Err + retry",
        live.len()
    );
    let acl7 = reopened.by_acl(7).unwrap();
    assert_eq!(
        acl7.len(),
        5,
        "H1 LOST ROARING ACL DELTAS: expected 5 slots in acl_ref=7, got {}",
        acl7.len()
    );
    let _ = std::fs::remove_dir_all(&root);
}

/// End-to-end IntegratedEngine H1 test across checkpoint failure + retry + crash/reopen.
#[test]
fn h1_engine_checkpoint_io_error_retry_preserves_100pct_deltas_across_reopen() {
    let root = temp_dir("h1_engine");
    let eng = IntegratedEngine::open_or_create(&root, EngineOpenConfig::default()).unwrap();

    let (s0, _) = eng
        .put_page(PutPageInput {
            dense_slot: None,
            page_id: None,
            source_id: "default".into(),
            slug: "notes/h1-root".into(),
            title: "H1 Root".into(),
            page_type: "note".into(),
            body: "h1 root anchor document".into(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![(0, 0, EMB_NULL, "h1 root anchor document".into(), None)],
            edge_deltas: Vec::new(),
            request_id: Some("h1-root".into()),
        })
        .unwrap();

    let mut target_slots = Vec::new();
    for i in 0..8_u32 {
        let (slot, _) = eng
            .put_page(PutPageInput {
                dense_slot: None,
                page_id: None,
                source_id: "default".into(),
                slug: format!("notes/h1-child-{i}"),
                title: format!("H1 Child {i}"),
                page_type: "note".into(),
                body: format!("h1 child payload {i}"),
                acl_ref: 0,
                is_public_world: true,
                member_owner_id: None,
                chunks: vec![(0, 0, EMB_NULL, format!("h1 child payload {i}"), None)],
                edge_deltas: vec![PackedEdgeDelta {
                    src_slot: s0,
                    dst_slot: s0, // will link below once slot is known
                    kind: LinkKind::Mention,
                    op: EdgeDeltaOp::Remove,
                }],
                request_id: Some(format!("h1-child-{i}")),
            })
            .unwrap();
        eng.mutate_edges_packed(
            vec![PackedEdgeDelta {
                src_slot: slot,
                dst_slot: s0,
                kind: LinkKind::WikiLink,
                op: EdgeDeltaOp::Add,
            }],
            Some(format!("h1-edge-{i}")),
        )
        .unwrap();
        target_slots.push(slot);
    }

    // Block csr_deltas.bin.tmp -> compact_and_checkpoint fails mid-checkpoint
    let csr_blocker = root.join("csr_deltas.bin.tmp");
    std::fs::create_dir(&csr_blocker).unwrap();
    assert!(
        eng.compact_and_checkpoint(false).is_err(),
        "expected compact_and_checkpoint to fail when csr_deltas.bin.tmp is blocked"
    );
    std::fs::remove_dir(&csr_blocker).unwrap();

    // Retry compact_and_checkpoint -> advances checkpoint_lsn and reclaims WAL!
    eng.compact_and_checkpoint(false)
        .expect("retry compact_and_checkpoint must succeed");
    drop(eng);

    // Reopen and verify 100% of pages and backlinks survived checkpoint + reopen
    let reopened = IntegratedEngine::open_or_create(&root, EngineOpenConfig::default()).unwrap();
    let bl = reopened.backlinks(s0, Some(LinkKind::WikiLink), None).unwrap();
    let neighbors: HashSet<u32> = bl.into_iter().map(|e| e.neighbor).collect();
    for s in &target_slots {
        assert!(
            neighbors.contains(s),
            "H1 engine lost edge {s} -> {s0} after checkpoint error + retry + reopen"
        );
    }
    let _ = std::fs::remove_dir_all(&root);
}

/// Permanent Bucket C regression for H2 (engine.rs:1496):
/// Races simultaneous explicit checkpoints, background checkpoints, live writes/reads,
/// and hard purges -> 0 .tmp collisions, 0 errors, 0 torn files, 0 lost writes, 0 ACL leaks.
#[test]
fn h2_concurrent_checkpoints_writes_reads_and_purges_zero_races_or_leaks() {
    let root = temp_dir("h2_concurrent");
    let eng = IntegratedEngine::open_or_create(&root, EngineOpenConfig::default()).unwrap();

    // Seed private ACL policy (acl_ref=42 readable ONLY by alice)
    let mut principals = BTreeSet::new();
    principals.insert("alice".to_string());
    eng.update_policy(
        42,
        AclPolicyRule {
            acl_ref: 42,
            is_public_world: false,
            allowed_principals: principals,
        },
        Vec::new(),
    )
    .unwrap();
    eng.grant_principal("alice", 42).unwrap();

    // Seed 12 purge-target pages (to be hard-purged concurrently during checkpoint storms)
    let mut purge_slots = Vec::new();
    for i in 0..12_u32 {
        let (slot, _) = eng
            .put_page(PutPageInput {
                dense_slot: None,
                page_id: None,
                source_id: "default".into(),
                slug: format!("purge-me/p-{i}"),
                title: format!("Purge Target {i}"),
                page_type: "note".into(),
                body: format!("PURGE_SECRET_TOKEN_{i:04} transient body"),
                acl_ref: 0,
                is_public_world: true,
                member_owner_id: None,
                chunks: vec![(
                    0,
                    0,
                    EMB_NULL,
                    format!("PURGE_SECRET_TOKEN_{i:04} transient body"),
                    None,
                )],
                edge_deltas: Vec::new(),
                request_id: Some(format!("seed-purge-{i}")),
            })
            .unwrap();
        purge_slots.push(slot);
    }

    // Seed 10 initial private pages so readers can continuously assert 0 __world__ leaks
    let mut private_slots = HashSet::new();
    for i in 0..10_u32 {
        let (slot, _) = eng
            .put_page(PutPageInput {
                dense_slot: None,
                page_id: None,
                source_id: "private".into(),
                slug: format!("private/secret-{i}"),
                title: format!("Private Secret {i}"),
                page_type: "note".into(),
                body: format!("cobalt vault confidential secret {i}"),
                acl_ref: 42,
                is_public_world: false,
                member_owner_id: Some("alice".into()),
                chunks: vec![(
                    0,
                    0,
                    EMB_NULL,
                    format!("cobalt vault confidential secret {i}"),
                    None,
                )],
                edge_deltas: Vec::new(),
                request_id: Some(format!("seed-priv-{i}")),
            })
            .unwrap();
        private_slots.insert(slot);
    }

    let stop = Arc::new(AtomicBool::new(false));
    let start_barrier = Arc::new(Barrier::new(11));
    let checkpoint_errors = Arc::new(Mutex::new(Vec::<String>::new()));
    let write_errors = Arc::new(Mutex::new(Vec::<String>::new()));
    let purge_errors = Arc::new(Mutex::new(Vec::<String>::new()));
    let acl_leaks = Arc::new(AtomicUsize::new(0));
    let acked_public_slugs = Arc::new(Mutex::new(Vec::<String>::new()));
    let acked_private_slots = Arc::new(Mutex::new(private_slots));
    let checkpoints_ok = Arc::new(AtomicUsize::new(0));

    let mut handles = Vec::new();

    // 4 competing checkpoint threads (2 explicit merge_all=false, 1 explicit merge_all=true, 1 bg)
    for t_idx in 0..4_usize {
        let e = Arc::clone(&eng);
        let b = Arc::clone(&start_barrier);
        let st = Arc::clone(&stop);
        let errs = Arc::clone(&checkpoint_errors);
        let ok_cnt = Arc::clone(&checkpoints_ok);
        handles.push(std::thread::spawn(move || {
            b.wait();
            let mut iter = 0_usize;
            while !st.load(Ordering::Relaxed) && iter < 40 {
                let merge_all = t_idx == 2 && iter.is_multiple_of(5);
                match e.compact_and_checkpoint(merge_all) {
                    Ok(_) => {
                        ok_cnt.fetch_add(1, Ordering::Relaxed);
                    }
                    Err(err) => {
                        errs.lock().unwrap().push(format!("cp_t{t_idx}_i{iter}: {err}"));
                    }
                }
                iter += 1;
            }
        }));
    }

    // 4 concurrent writer threads (public + private writes + edges + fact withdrawals)
    for w_idx in 0..4_usize {
        let e = Arc::clone(&eng);
        let b = Arc::clone(&start_barrier);
        let errs = Arc::clone(&write_errors);
        let pub_slugs = Arc::clone(&acked_public_slugs);
        let priv_slots = Arc::clone(&acked_private_slots);
        handles.push(std::thread::spawn(move || {
            b.wait();
            let mut prev_slot: Option<u32> = None;
            for i in 0..35_u32 {
                let is_priv = i.is_multiple_of(5);
                let slug = format!("live/w{w_idx}-p{i}");
                let body = if is_priv {
                    format!("cobalt vault confidential writer {w_idx} item {i}")
                } else {
                    format!("public ledger note writer {w_idx} item {i}")
                };
                let edge_deltas = prev_slot
                    .map(|ps| {
                        vec![PackedEdgeDelta {
                            src_slot: ps,
                            dst_slot: ps,
                            kind: LinkKind::RelatesTo,
                            op: EdgeDeltaOp::Remove,
                        }]
                    })
                    .unwrap_or_default();
                match e.put_page(PutPageInput {
                    dense_slot: None,
                    page_id: None,
                    source_id: if is_priv { "private".into() } else { "default".into() },
                    slug: slug.clone(),
                    title: format!("W{w_idx} P{i}"),
                    page_type: "note".into(),
                    body: body.clone(),
                    acl_ref: if is_priv { 42 } else { 0 },
                    is_public_world: !is_priv,
                    member_owner_id: if is_priv { Some("alice".into()) } else { None },
                    chunks: vec![(0, 0, EMB_NULL, body, None)],
                    edge_deltas,
                    request_id: Some(format!("h2-w{w_idx}-{i}")),
                }) {
                    Ok((slot, _)) => {
                        if let Some(ps) = prev_slot {
                            let _ = e.mutate_edges_packed(
                                vec![PackedEdgeDelta {
                                    src_slot: slot,
                                    dst_slot: ps,
                                    kind: LinkKind::WikiLink,
                                    op: EdgeDeltaOp::Add,
                                }],
                                Some(format!("h2-e{w_idx}-{i}")),
                            );
                        }
                        prev_slot = Some(slot);
                        if is_priv {
                            priv_slots.lock().unwrap().insert(slot);
                        } else {
                            pub_slugs.lock().unwrap().push(slug);
                        }
                    }
                    Err(err) => {
                        errs.lock().unwrap().push(format!("w{w_idx}_i{i}: {err}"));
                    }
                }
            }
        }));
    }

    // 2 concurrent reader threads checking ACL isolation continuously
    for _r_idx in 0..2_usize {
        let e = Arc::clone(&eng);
        let b = Arc::clone(&start_barrier);
        let st = Arc::clone(&stop);
        let leaks = Arc::clone(&acl_leaks);
        let priv_slots = Arc::clone(&acked_private_slots);
        handles.push(std::thread::spawn(move || {
            b.wait();
            while !st.load(Ordering::Relaxed) {
                let req = QueryRequest {
                    text: Some("cobalt vault confidential".into()),
                    mode: QueryMode::Lexical,
                    top_k: 20,
                    caller_id: Some("__world__".into()),
                    public_world_idf: true,
                    ..Default::default()
                };
                if let Ok(resp) = e.query(&req) {
                    let ps = priv_slots.lock().unwrap();
                    for h in resp.hits {
                        if ps.contains(&h.dense_slot) {
                            leaks.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                }
                std::thread::yield_now();
            }
        }));
    }

    // 1 concurrent hard-purge thread
    {
        let e = Arc::clone(&eng);
        let b = Arc::clone(&start_barrier);
        let errs = Arc::clone(&purge_errors);
        let p_slots = purge_slots.clone();
        handles.push(std::thread::spawn(move || {
            b.wait();
            for (idx, slot) in p_slots.into_iter().enumerate() {
                if let Err(err) = e.purge_page(slot, Some(format!("h2-purge-{idx}"))) {
                    errs.lock().unwrap().push(format!("purge_{slot}: {err}"));
                }
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
        }));
    }

    // Wait for writers + purge thread, then signal checkpoint & reader loops to stop
    // Writers are handles[4..8], purge is handles[10]
    let mut all_handles = handles;
    let purge_h = all_handles.pop().unwrap();
    let r2 = all_handles.pop().unwrap();
    let r1 = all_handles.pop().unwrap();
    let w4 = all_handles.pop().unwrap();
    let w3 = all_handles.pop().unwrap();
    let w2 = all_handles.pop().unwrap();
    let w1 = all_handles.pop().unwrap();

    for h in [w1, w2, w3, w4, purge_h] {
        h.join().unwrap();
    }
    stop.store(true, Ordering::SeqCst);
    for h in [r1, r2] {
        h.join().unwrap();
    }
    for h in all_handles {
        h.join().unwrap();
    }

    let cp_errs = checkpoint_errors.lock().unwrap();
    let w_errs = write_errors.lock().unwrap();
    let p_errs = purge_errors.lock().unwrap();
    assert!(
        cp_errs.is_empty(),
        "H2 CONCURRENT CHECKPOINT ERRORS ({}): {:?}",
        cp_errs.len(),
        &cp_errs[..cp_errs.len().min(5)]
    );
    assert!(w_errs.is_empty(), "H2 write errors: {:?}", *w_errs);
    assert!(p_errs.is_empty(), "H2 purge errors: {:?}", *p_errs);
    assert_eq!(acl_leaks.load(Ordering::Relaxed), 0, "H2 ACL leak detected during concurrent storm");
    assert!(
        checkpoints_ok.load(Ordering::Relaxed) >= 4,
        "expected multiple checkpoints to run concurrently"
    );

    // Final checkpoint + verify 0 leftover .tmp files
    eng.compact_and_checkpoint(false).unwrap();
    drop(eng);

    let mut leftover_tmps = Vec::new();
    for entry in std::fs::read_dir(&root).unwrap() {
        let name = entry.unwrap().file_name().to_string_lossy().into_owned();
        if name.contains(".tmp") {
            leftover_tmps.push(name);
        }
    }
    if root.join("bm25").exists() {
        for entry in std::fs::read_dir(root.join("bm25")).unwrap() {
            let name = entry.unwrap().file_name().to_string_lossy().into_owned();
            if name.contains(".tmp") {
                leftover_tmps.push(format!("bm25/{name}"));
            }
        }
    }
    assert!(leftover_tmps.is_empty(), "leftover .tmp files: {leftover_tmps:?}");

    // Reopen and verify 100% of acknowledged public writes, 0 ACL leaks, 0 purged bytes!
    let reopened = IntegratedEngine::open_or_create(&root, EngineOpenConfig::default()).unwrap();
    let verify = reopened.verify_integrity().unwrap();
    assert_eq!(verify["ok"], serde_json::json!(true));

    for slug in acked_public_slugs.lock().unwrap().iter() {
        let p = reopened.get_page(slug, Some("__world__")).unwrap();
        assert!(p.is_some(), "H2 LOST WRITE across reopen: {slug}");
    }
    let world_priv = reopened
        .query(&QueryRequest {
            text: Some("cobalt vault confidential".into()),
            mode: QueryMode::Lexical,
            top_k: 50,
            caller_id: Some("__world__".into()),
            public_world_idf: true,
            ..Default::default()
        })
        .unwrap();
    assert!(
        world_priv.hits.is_empty(),
        "H2 ACL LEAK after reopen: __world__ saw {} private hits",
        world_priv.hits.len()
    );
    let alice_priv = reopened
        .query(&QueryRequest {
            text: Some("cobalt vault confidential".into()),
            mode: QueryMode::Lexical,
            top_k: 50,
            caller_id: Some("alice".into()),
            ..Default::default()
        })
        .unwrap();
    assert!(
        !alice_priv.hits.is_empty(),
        "H2 positive control failed: authorized alice must see private hits"
    );

    // Verify 0 purged bytes remain in any file on disk
    drop(reopened);
    let mut stack = vec![root.clone()];
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir).unwrap() {
            let p = entry.unwrap().path();
            if p.is_dir() {
                stack.push(p);
            } else {
                let raw = std::fs::read(&p).unwrap();
                let needle = b"PURGE_SECRET_TOKEN_";
                assert!(
                    !raw.windows(needle.len()).any(|w| w == needle),
                    "H2 PURGE LEAK: purged bytes survived in {}",
                    p.display()
                );
            }
        }
    }

    let _ = std::fs::remove_dir_all(&root);
}
