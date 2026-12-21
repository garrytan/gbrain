#![forbid(unsafe_code)]

use gbrain_bm25::TieredBm25Engine;
use gbrain_contract::{Lsn, WalPolicyOverride};
use gbrain_meta_graph::{AclPolicyRule, DemandMetaStore, EMB_READY, FactRecord, FactStore};
use gbrain_stage1::downgrade::{DowngradeOptions, downgrade_store_to_v1, verify_v1_store};
use gbrain_stage1::engine::{
    EngineOpenConfig, IntegratedEngine, PutPageInput, QueryMode, QueryRequest,
};
use gbrain_stage1::uds::{FairUdsServer, UdsRequest, UdsResponse, UdsServerConfig};
use gbrain_stage1::v355_state::{
    V355AccessMember, V355FactPurge, V355FactRecord, V355MutationOp, V355PageRecord,
    V355PageVersion, V355WriteGateHold, V355WriteGateReceipt, sha256_hex_str, v355_fact_hash,
};
use gbrain_wal::{WalConfig, WalError};
use std::collections::BTreeSet;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

static TEST_SEQ: AtomicU64 = AtomicU64::new(1);

fn temp_dir(tag: &str) -> PathBuf {
    let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let d = std::env::temp_dir().join(format!(
        "gbrain_p2_reg_{tag}_{}_{}_{}",
        std::process::id(),
        seq,
        nanos
    ));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn short_uds_root() -> PathBuf {
    let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = (SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos() as u64)
        % 1_000_000_000;
    let d = PathBuf::from(format!("/tmp/g2u_{}_{}_{}", std::process::id(), seq, nanos));
    let _ = std::fs::remove_dir_all(&d);
    d
}

fn uds_call(sock: &Path, req: &UdsRequest) -> UdsResponse {
    let mut s = UnixStream::connect(sock).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let mut line = serde_json::to_string(req).unwrap();
    line.push('\n');
    s.write_all(line.as_bytes()).unwrap();
    s.flush().unwrap();
    let mut r = BufReader::new(s);
    let mut resp_line = String::new();
    r.read_line(&mut resp_line).unwrap();
    serde_json::from_str(&resp_line).unwrap()
}

fn mk_public_put(slot: Option<u32>, slug: &str, body: &str, req_id: Option<&str>) -> PutPageInput {
    PutPageInput {
        dense_slot: slot,
        page_id: None,
        source_id: "default".into(),
        slug: slug.into(),
        title: slug.into(),
        page_type: "note".into(),
        body: body.into(),
        acl_ref: 0,
        is_public_world: true,
        member_owner_id: None,
        chunks: vec![(0, 0, EMB_READY, body.into(), None)],
        edge_deltas: vec![],
        request_id: req_id.map(|s| s.to_string()),
    }
}

fn mk_v355_page(slug: &str, body: &str, is_public: bool, readable_by: Vec<&str>) -> V355PageRecord {
    V355PageRecord {
        source_id: "default".into(),
        slug: slug.into(),
        page_type: "note".into(),
        title: slug.into(),
        compiled_truth: body.into(),
        timeline: String::new(),
        frontmatter: serde_json::json!({}),
        content_hash: sha256_hex_str(body),
        knowledge_revision: "rev-1".into(),
        trust_tier: "trusted".into(),
        write_origin: None,
        is_public_world: is_public,
        readable_by: readable_by.into_iter().map(String::from).collect(),
        acl_ref: 0,
        dense_slot: 0,
        deleted_at: None,
        chunks: vec![],
        versions: vec![V355PageVersion {
            knowledge_revision: "rev-1".into(),
            title: slug.into(),
            page_type: "note".into(),
            compiled_truth: body.into(),
            timeline: String::new(),
            frontmatter: serde_json::json!({}),
            content_hash: sha256_hex_str(body),
            trust_tier: "trusted".into(),
            write_origin: None,
            snapshot_at: "2026-12-21T00:00:00Z".into(),
            change_reason: Some("seed".into()),
            lsn: 0,
        }],
        created_lsn: 0,
        updated_lsn: 0,
        deleted_lsn: None,
        request_id: None,
    }
}

/// Covers p2/red-team#1 & p2/targeted#3:
/// Torn/all-zero trailing WAL segment on rotation never bricks reopen or overwrites segment 1;
/// verify_integrity fails closed on torn_tail_fenced and unscrubbed pending_purges.json.
#[test]
fn p2_wal_torn_rotation_recovery_preserves_seg1_and_verify_integrity_fails_closed() {
    let dir = temp_dir("wal_torn_rot");
    {
        let eng = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
        eng.put_page(mk_public_put(Some(0), "doc-seg1", "segment one committed body", None))
            .unwrap();
        assert!(eng.verify_integrity().is_ok());
    }

    // 1. Drop an all-zero >=64B trailing segment 2 (simulating preallocate crash before header write)
    let seg2 = dir.join("wal").join("wal-00000000000000000002.log");
    std::fs::write(&seg2, vec![0_u8; 4096]).unwrap();

    // Read-only verify_integrity MUST fail closed because torn_tail_fenced is true
    {
        let ro = EngineOpenConfig {
            wal: WalConfig {
                read_only: true,
                ..WalConfig::default()
            },
            ..EngineOpenConfig::default()
        };
        let ro_eng = IntegratedEngine::open_or_create(&dir, ro).unwrap();
        let err = ro_eng.verify_integrity().unwrap_err();
        assert!(
            err.to_string().contains("torn tail"),
            "verify_integrity must fail closed on torn tail: {err}"
        );
    }

    // Writable reopen recovers segment 1 intact, unlinks torn seg 2, allocates seg 3 (NEVER overwrites seg 1!)
    {
        let eng = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
        let page = eng.get_page("doc-seg1", None).unwrap().expect("seg1 doc must survive");
        assert!(page.body.contains("segment one committed body"));
        assert!(!seg2.exists(), "torn zero trailing segment 2 must be unlinked");
        assert!(
            dir.join("wal").join("wal-00000000000000000001.log").exists(),
            "segment 1 must remain intact"
        );
        assert!(
            dir.join("wal").join("wal-00000000000000000003.log").exists(),
            "new active segment must be max_existing_seg_id + 1 = 3"
        );
        eng.put_page(mk_public_put(Some(1), "doc-seg3", "segment three body", None))
            .unwrap();
    }

    // 2. Drop a <64B truncated trailing segment 4 -> writable reopen preserves seg 1 & 3, creates seg 5
    let seg4 = dir.join("wal").join("wal-00000000000000000004.log");
    std::fs::write(&seg4, b"short").unwrap();
    {
        let eng = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
        assert!(eng.get_page("doc-seg1", None).unwrap().is_some());
        assert!(eng.get_page("doc-seg3", None).unwrap().is_some());
        assert!(
            dir.join("wal").join("wal-00000000000000000005.log").exists(),
            "truncated seg 4 must advance to seg 5 instead of overwriting seg 1"
        );
    }

    // 3. Clean reopen passes verify_integrity
    {
        let eng = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
        let rep = eng.verify_integrity().unwrap();
        assert_eq!(rep["ok"], true);
    }

    // 4. Read-only open with unscrubbed pending_purges.json MUST fail verify_integrity
    std::fs::write(
        dir.join("pending_purges.json"),
        r#"{"page_slots":[0],"scrub_up_to_lsn":2}"#,
    )
    .unwrap();
    {
        let ro = EngineOpenConfig {
            wal: WalConfig {
                read_only: true,
                ..WalConfig::default()
            },
            ..EngineOpenConfig::default()
        };
        let ro_eng = IntegratedEngine::open_or_create(&dir, ro).unwrap();
        let err = ro_eng.verify_integrity().unwrap_err();
        assert!(
            err.to_string().contains("pending physical purges"),
            "verify_integrity must fail closed on unscrubbed pending_purges: {err}"
        );
    }

    let _ = std::fs::remove_dir_all(&dir);
}

/// Covers p2/red-team#2:
/// Per-rule revoke_grant and wal_tail_mask policy_overrides/revoked_rule_grants never poison
/// or serve stale Policy-5 ACL cache entries.
#[test]
fn p2_acl_per_rule_revoke_and_tail_mask_never_serve_stale_cache() {
    let dir = temp_dir("acl_per_rule");
    let eng = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();

    let mut rule10 = AclPolicyRule {
        acl_ref: 10,
        is_public_world: false,
        allowed_principals: BTreeSet::new(),
    };
    rule10.allowed_principals.insert("member:alice-example".into());
    eng.update_policy(10, rule10, vec![]).unwrap();

    let mut rule20 = AclPolicyRule {
        acl_ref: 20,
        is_public_world: false,
        allowed_principals: BTreeSet::new(),
    };
    rule20.allowed_principals.insert("member:alice-example".into());
    eng.update_policy(20, rule20, vec![]).unwrap();

    eng.grant_principal("member:alice-example", 10).unwrap();
    eng.grant_principal("member:alice-example", 20).unwrap();

    eng.put_page(PutPageInput {
        dense_slot: Some(0),
        acl_ref: 10,
        is_public_world: false,
        ..mk_public_put(Some(0), "priv-10", "rule ten secret", None)
    })
    .unwrap();
    eng.put_page(PutPageInput {
        dense_slot: Some(1),
        acl_ref: 20,
        is_public_world: false,
        ..mk_public_put(Some(1), "priv-20", "rule twenty secret", None)
    })
    .unwrap();
    eng.put_page(mk_public_put(Some(2), "pub-2", "initially public", None))
        .unwrap();
    eng.compact_and_checkpoint(false).unwrap();

    // Warm the Policy-5 cache (with empty wal_tail_mask)
    let snap0 = eng.snapshot();
    let bm0 = eng
        .acl
        .allowed_pages(Some("member:alice-example"), &eng.roaring, &snap0)
        .unwrap();
    assert!(bm0.contains(0) && bm0.contains(1) && bm0.contains(2));

    // Simulate a concurrent snapshot where wal_tail_mask carries a per-rule revocation for rule 10
    // AND a public-to-private policy override for slot 2 while the cache is warm!
    let mut race_snap = snap0.clone();
    race_snap
        .wal_tail_mask
        .revoked_rule_grants
        .insert(("member:alice-example".into(), 10), snap0.caller_grant_epoch + 1);
    race_snap.wal_tail_mask.policy_overrides.insert(
        2,
        WalPolicyOverride {
            acl_ref: 0,
            is_public_world: false,
            lsn: Lsn(snap0.durable_lsn.get() + 1),
        },
    );
    let bm_race = eng
        .acl
        .allowed_pages(Some("member:alice-example"), &eng.roaring, &race_snap)
        .unwrap();
    assert!(
        !bm_race.contains(0),
        "per-rule revocation in wal_tail_mask MUST hide slot 0 immediately"
    );
    assert!(
        bm_race.contains(1),
        "unrevoked rule 20 slot 1 MUST remain visible"
    );
    assert!(
        !bm_race.contains(2),
        "public-to-private policy_override in wal_tail_mask MUST hide slot 2 even when cache is warm"
    );

    // Real per-rule revoke_grant through IntegratedEngine
    eng.revoke_grant("member:alice-example", Some("10".into()))
        .unwrap();
    let snap_after = eng.snapshot();
    let bm_after = eng
        .acl
        .allowed_pages(Some("member:alice-example"), &eng.roaring, &snap_after)
        .unwrap();
    assert!(!bm_after.contains(0), "revoked rule 10 must be hidden");
    assert!(bm_after.contains(1), "rule 20 must remain accessible");

    // Re-query to ensure cache does not resurrect slot 0
    let bm_after2 = eng
        .acl
        .allowed_pages(Some("member:alice-example"), &eng.roaring, &snap_after)
        .unwrap();
    assert!(!bm_after2.contains(0));

    let _ = std::fs::remove_dir_all(&dir);
}

/// Covers p2/targeted#2 & p2/red-team#3:
/// DemandMetaStore fails closed on missing meta_gen targets, unaligned meta_fixed, and non-pow2 slug_hash;
/// UpdatePolicy bumps write_seq and records policy_disk_updates so checkpoint_flush never reverts ACL demotion.
#[test]
fn p2_meta_fail_closed_and_update_policy_survives_checkpoint_flush() {
    // 1. Missing meta_gen target -> fail closed
    let d1 = temp_dir("meta_gen_missing");
    std::fs::write(
        d1.join("meta_gen.json"),
        r#"{"gen":9,"meta_fixed":"meta_fixed_g9.bin","slug_pool":"slug_pool_g9.bin","bodies":"bodies_g9.bin"}"#,
    )
    .unwrap();
    assert!(
        DemandMetaStore::open_or_empty(&d1).is_err(),
        "missing meta_gen target files MUST fail closed"
    );

    // 2. Unaligned meta_fixed.bin -> fail closed
    let d2 = temp_dir("meta_unaligned");
    std::fs::write(d2.join("meta_fixed.bin"), vec![0_u8; 65]).unwrap();
    assert!(
        DemandMetaStore::open_or_empty(&d2).is_err(),
        "unaligned meta_fixed.bin MUST fail closed"
    );

    // 3. Non-power-of-two slug_hash.bin -> fail closed
    let d3 = temp_dir("meta_non_pow2");
    std::fs::write(d3.join("slug_hash.bin"), vec![0_u8; 48]).unwrap();
    assert!(
        DemandMetaStore::open_or_empty(&d3).is_err(),
        "non-power-of-two slug_hash.bin MUST fail closed"
    );

    // 4. Overlay UpdatePolicy demotion persists cleanly through checkpoint_flush & reopen
    let d4 = temp_dir("meta_policy_demote");
    {
        let eng = IntegratedEngine::open_or_create(&d4, EngineOpenConfig::default()).unwrap();
        eng.update_policy(
            5,
            AclPolicyRule {
                acl_ref: 5,
                is_public_world: true,
                allowed_principals: BTreeSet::new(),
            },
            vec![],
        )
        .unwrap();
        eng.put_page(PutPageInput {
            dense_slot: Some(0),
            acl_ref: 5,
            is_public_world: true,
            ..mk_public_put(Some(0), "demoted-doc", "initially public under acl 5", None)
        })
        .unwrap();
        // Demote while page is still in overlay, then checkpoint
        eng.update_policy(
            5,
            AclPolicyRule {
                acl_ref: 5,
                is_public_world: false,
                allowed_principals: BTreeSet::new(),
            },
            vec![0],
        )
        .unwrap();
        eng.compact_and_checkpoint(false).unwrap();
    }
    {
        let eng = IntegratedEngine::open_or_create(&d4, EngineOpenConfig::default()).unwrap();
        let fm = eng.meta.read_fixed_meta(0).unwrap().unwrap();
        assert!(
            !fm.is_public_world(),
            "demoted page meta_fixed.bin MUST remain private after checkpoint & reopen"
        );
        assert!(
            eng.get_page("demoted-doc", Some("member:stranger")).unwrap().is_none(),
            "stranger must not see demoted page after reopen"
        );
    }

    for d in [d1, d2, d3, d4] {
        let _ = std::fs::remove_dir_all(&d);
    }
}

/// Covers p2/red-team#4:
/// FactStore::subject_covers_fact never purges or suppresses unrelated entities sharing claim text.
#[test]
fn p2_facts_subject_covers_fact_isolates_unrelated_slashless_entities() {
    let dir = temp_dir("facts_isolation");
    let eng = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();

    let shared_claim = "Works on distributed systems in Rust";
    eng.assert_fact(
        1,
        "default",
        Some("alice-example".into()),
        None,
        shared_claim,
        None,
    )
    .unwrap();
    eng.assert_fact(
        2,
        "default",
        Some("bob-example".into()),
        None,
        shared_claim,
        None,
    )
    .unwrap();

    // Unit-level check on subject_covers_fact
    let bob_rec = FactRecord {
        fact_id: 2,
        source_id: "default".into(),
        entity_slug: Some("bob-example".into()),
        source_markdown_slug: None,
        origin_dense_slot: None,
        claim_text: shared_claim.into(),
        fingerprint_v2: [0; 32],
        fingerprint_v1: [0; 32],
        vector_state: gbrain_meta_graph::FactVectorState::Missing,
        vector_space_id: 0,
        is_v2_structured: true,
    };
    assert!(
        !FactStore::subject_covers_fact("people/alice-example", &bob_rec),
        "people/alice-example MUST NOT cover bob-example"
    );
    assert!(
        !FactStore::subject_covers_fact("alice-example", &bob_rec),
        "alice-example MUST NOT cover bob-example"
    );
    assert!(
        !FactStore::subject_covers_fact("people/bob-example", &bob_rec),
        "cross-namespace people/bob-example MUST NOT tail-match bare bob-example (p3/red-team#v4)"
    );
    assert!(
        FactStore::subject_covers_fact("bob-example", &bob_rec),
        "exact bob-example matches bob-example"
    );

    // Physically purge Alice's claim -> Bob's identical claim MUST survive!
    eng.retract_fact(
        "default",
        Some("alice-example".into()),
        shared_claim,
        true,
        None,
    )
    .unwrap();

    let snap = eng.snapshot();
    let hits = eng.facts.lexical_search("distributed", &snap, None);
    assert_eq!(hits.len(), 1, "only Alice's fact may be purged");
    assert_eq!(hits[0].entity_slug.as_deref(), Some("bob-example"));

    drop(eng);
    let eng2 = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
    let snap2 = eng2.snapshot();
    let hits2 = eng2.facts.lexical_search("distributed", &snap2, None);
    assert_eq!(hits2.len(), 1);
    assert_eq!(hits2[0].entity_slug.as_deref(), Some("bob-example"));

    let _ = std::fs::remove_dir_all(&dir);
}

/// Covers p2/specialist-batched#3, p2/specialist-batched#11 & p2/red-team#5:
/// bm25/CURRENT rejects path traversal & symlinks fail-closed;
/// purged_slots clears after purge_page so reused slots stay searchable in BM25
/// and idle checkpoints do not force continuous full-corpus Tier-2 rewrites.
#[test]
fn p2_bm25_current_traversal_rejected_and_purged_slot_reuse_indexed() {
    // 1. bm25/CURRENT traversal & absolute path & symlink fail closed
    let d_trav = temp_dir("bm25_trav");
    let outside = d_trav.join("outside.bin");
    std::fs::write(&outside, b"do-not-delete-external-file").unwrap();
    let store_dir = d_trav.join("store");
    std::fs::create_dir_all(store_dir.join("bm25")).unwrap();

    for bad_seg in ["../outside.bin", "/etc/passwd", "sub/seg.bin", ""] {
        let cur = serde_json::json!({
            "manifest_gen": 1,
            "checkpoint_lsn": 1,
            "segments": [bad_seg],
            "deleted_slots": []
        });
        std::fs::write(store_dir.join("bm25/CURRENT"), cur.to_string()).unwrap();
        assert!(
            TieredBm25Engine::open_or_empty(&store_dir).is_err(),
            "bm25/CURRENT with {bad_seg:?} MUST fail closed"
        );
    }
    #[cfg(unix)]
    {
        let sym_seg = store_dir.join("bm25/link.seg");
        std::os::unix::fs::symlink(&outside, &sym_seg).unwrap();
        let cur = serde_json::json!({
            "manifest_gen": 1,
            "checkpoint_lsn": 1,
            "segments": ["link.seg"],
            "deleted_slots": []
        });
        std::fs::write(store_dir.join("bm25/CURRENT"), cur.to_string()).unwrap();
        assert!(
            TieredBm25Engine::open_or_empty(&store_dir).is_err(),
            "bm25/CURRENT symlink segment MUST fail closed"
        );
    }
    assert!(outside.exists(), "external file must never be deleted");

    // 2. Purge slot 0, reuse slot 0, checkpoint -> new doc MUST remain BM25-searchable
    // and subsequent idle checkpoint must NOT trigger another Tier-2 full merge!
    let d_reuse = temp_dir("bm25_reuse");
    let eng = IntegratedEngine::open_or_create(&d_reuse, EngineOpenConfig::default()).unwrap();
    eng.put_page(mk_public_put(Some(0), "old-zero", "ephemeralsecretcanaryalpha", None))
        .unwrap();
    eng.put_page(mk_public_put(Some(1), "keeper", "steady anchor document", None))
        .unwrap();
    eng.compact_and_checkpoint(false).unwrap();
    eng.purge_page(0, None).unwrap();

    // Reuse dense_slot=0 with fresh content
    eng.put_page(mk_public_put(Some(0), "new-zero", "rebornuniquezebraomega", None))
        .unwrap();
    eng.compact_and_checkpoint(false).unwrap();

    let res = eng
        .query(&QueryRequest {
            text: Some("rebornuniquezebraomega".into()),
            mode: QueryMode::Lexical,
            top_k: 5,
            ..Default::default()
        })
        .unwrap();
    assert!(
        res.hits.iter().any(|h| h.dense_slot == 0),
        "reused dense_slot=0 MUST remain searchable in BM25 after checkpoint"
    );

    let t2_before = eng.bm25.tier2_compactions_completed();
    eng.compact_and_checkpoint(false).unwrap();
    let t2_after = eng.bm25.tier2_compactions_completed();
    assert_eq!(
        t2_before, t2_after,
        "idle checkpoint after purge completion must NOT trigger continuous full-corpus Tier-2 merges"
    );

    let _ = std::fs::remove_dir_all(&d_trav);
    let _ = std::fs::remove_dir_all(&d_reuse);
}

/// Covers p2/specialist-batched#4, p2/specialist-batched#11, p2/red-team#6 & p2/red-team#8:
/// put_page/put_pages_batch hash all semantic fields; apply_v355_op enforces IdempotencyConflict;
/// V355StateStore::persist stamps checkpoint_lsn >= last_applied_lsn preventing double-replay wipe.
#[test]
fn p2_idempotency_conflict_put_batch_v355_and_v355_checkpoint_lsn_safety() {
    let dir = temp_dir("idem_v355_lsn");
    let eng = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();

    // 1. put_page request_id reused with same slug+body but different ACL -> IdempotencyConflict!
    let p_pub = mk_public_put(Some(0), "acl-idem", "same body text", Some("req-put-1"));
    eng.put_page(p_pub.clone()).unwrap();
    // Exact replay -> ok
    let (_, rep_ok) = eng.put_page(p_pub.clone()).unwrap();
    assert!(rep_ok.idempotent_replay);
    // Conflicting is_public_world=false on same request_id -> MUST reject!
    let mut p_priv = p_pub.clone();
    p_priv.is_public_world = false;
    p_priv.acl_ref = 7;
    assert!(
        matches!(eng.put_page(p_priv), Err(WalError::IdempotencyConflict(_))),
        "put_page reusing request_id with changed ACL MUST return IdempotencyConflict"
    );

    // 2. put_pages_batch request_id conflict on changed source_id/ACL -> IdempotencyConflict!
    let b1 = mk_public_put(Some(1), "batch-idem", "batch body", Some("req-batch-1"));
    eng.put_pages_batch(vec![b1.clone()]).unwrap();
    let mut b2 = b1.clone();
    b2.acl_ref = 9;
    assert!(
        matches!(eng.put_pages_batch(vec![b2]), Err(WalError::IdempotencyConflict(_))),
        "put_pages_batch reusing request_id with changed ACL MUST return IdempotencyConflict"
    );

    // 3. apply_v355_op request_id conflict -> IdempotencyConflict!
    let op1 = V355MutationOp::UpsertPage {
        page: mk_v355_page("v355-idem", "body alpha", false, vec!["member:alice-example"]),
        expected_revision: None,
        entity_identity: None,
        aliases: vec![],
        persistence_request: None,
        persistence_effects: vec![],
    };
    let (_, lsn1, r1) = eng.apply_v355_op(op1.clone(), Some("v355-req-1".into())).unwrap();
    assert!(!r1);
    let (_, lsn2, r2) = eng.apply_v355_op(op1, Some("v355-req-1".into())).unwrap();
    assert!(r2);
    assert_eq!(lsn1, lsn2);

    let op_conflict = V355MutationOp::UpsertPage {
        page: mk_v355_page("v355-idem", "DIFFERENT BODY", true, vec![]),
        expected_revision: None,
        entity_identity: None,
        aliases: vec![],
        persistence_request: None,
        persistence_effects: vec![],
    };
    assert!(
        matches!(
            eng.apply_v355_op(op_conflict, Some("v355-req-1".into())),
            Err(WalError::IdempotencyConflict(_))
        ),
        "apply_v355_op reusing request_id with different payload MUST return IdempotencyConflict"
    );

    // 4. V355 checkpoint_lsn skew protection: persist(older_lsn) after RenameMergePage MUST stamp >= rename_lsn
    // so reopen does NOT double-replay RenameMergePage and wipe version history!
    let (_, up_lsn, _) = eng
        .apply_v355_op(
            V355MutationOp::UpsertPage {
                page: mk_v355_page("old-ver", "original version content", true, vec![]),
                expected_revision: None,
                entity_identity: None,
                aliases: vec![],
                persistence_request: None,
                persistence_effects: vec![],
            },
            None,
        )
        .unwrap();
    let (_, ren_lsn, _) = eng
        .apply_v355_op(
            V355MutationOp::RenameMergePage {
                source_id: "default".into(),
                old_slug: "old-ver".into(),
                new_slug: "new-ver".into(),
                entity_id: "ent-1".into(),
                title: "New Ver".into(),
                compiled_truth: "renamed content".into(),
                timeline: String::new(),
                frontmatter: serde_json::json!({}),
                content_hash: sha256_hex_str("renamed content"),
                knowledge_revision: "rev-2".into(),
                trust_tier: "trusted".into(),
                write_origin: None,
                is_public_world: true,
                readable_by: vec![],
                acl_ref: 0,
                new_dense_slot: 0,
                chunks: vec![],
                aliases: vec![],
                slug_alias_notes: None,
                snapshot_at: "2026-12-21T01:00:00Z".into(),
                expected_revision: Some("rev-1".into()),
                persistence_request: None,
                persistence_effects: vec![],
            },
            None,
        )
        .unwrap();
    // Persist with STALE safe_lsn = up_lsn < ren_lsn (reproducing compact_and_checkpoint race!)
    eng.v355.persist(up_lsn).unwrap();
    assert!(
        eng.v355.checkpoint_lsn() >= ren_lsn,
        "v355.persist must advance checkpoint_lsn to at least last_applied_lsn ({ren_lsn})"
    );
    drop(eng);

    let eng2 = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
    let p = eng2.v355.get_page("default", "new-ver").unwrap();
    assert_eq!(p.page_type, "note", "page_type must not revert to concept");
    assert_eq!(p.versions.len(), 2, "version history must survive reopen without wipe or duplication");

    let _ = std::fs::remove_dir_all(&dir);
}

/// Covers p2/specialist-batched#5 & p2/specialist-batched#6:
/// Full V355WriteGateReceipt and V355WriteGateHold state-machine transition matrices.
#[test]
fn p2_v355_write_gate_receipt_and_hold_full_state_machine_matrix() {
    let dir = temp_dir("wg_matrix");
    let eng = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();

    let mk_rcpt = |verdict: &str, fam: &str, reason: &str, ack: Option<&str>| V355WriteGateReceipt {
        target_table: "pages".into(),
        target_id: "default/doc-a".into(),
        target_slug: Some("doc-a".into()),
        target_fact_write_request_id: None,
        source_id: Some("default".into()),
        content_hash: "h1".into(),
        detector_version: 1,
        verdict: verdict.into(),
        tier: "untrusted".into(),
        reason_families: vec![fam.into()],
        reasons: vec![reason.into()],
        detector_error: false,
        request_id: None,
        acknowledged_at: ack.map(|_| "2026-12-21T00:00:00Z".into()),
        acknowledged_by: ack.map(String::from),
        acknowledged_revision: ack.map(|_| "rev-1".into()),
        lsn: 0,
    };

    // 1. Invalid verdict rejected
    assert!(
        eng.apply_v355_op(
            V355MutationOp::RecordWriteGate {
                receipts: vec![mk_rcpt("bogus", "pii", "r1", None)],
                holds: vec![],
                persistence_request: None,
                persistence_effects: vec![],
            },
            None
        )
        .is_err()
    );

    // 2. Partial ack triple rejected
    let mut partial = mk_rcpt("flag", "pii", "r1", None);
    partial.acknowledged_by = Some("reviewer:r1".into());
    assert!(
        eng.apply_v355_op(
            V355MutationOp::RecordWriteGate {
                receipts: vec![partial],
                holds: vec![],
                persistence_request: None,
                persistence_effects: vec![],
            },
            None
        )
        .is_err()
    );

    // 3. allow verdict: unacked ok, pre-acked rejected, acknowledge rejected
    assert!(
        eng.apply_v355_op(
            V355MutationOp::RecordWriteGate {
                receipts: vec![mk_rcpt("allow", "none", "clean", Some("reviewer:r1"))],
                holds: vec![],
                persistence_request: None,
                persistence_effects: vec![],
            },
            None
        )
        .is_err()
    );
    eng.apply_v355_op(
        V355MutationOp::RecordWriteGate {
            receipts: vec![V355WriteGateReceipt {
                target_id: "default/doc-allow".into(),
                ..mk_rcpt("allow", "none", "clean", None)
            }],
            holds: vec![],
            persistence_request: None,
            persistence_effects: vec![],
        },
        None,
    )
    .unwrap();
    assert!(
        eng.apply_v355_op(
            V355MutationOp::AcknowledgeWriteGateReceipt {
                target_table: "pages".into(),
                target_id: "default/doc-allow".into(),
                content_hash: "h1".into(),
                detector_version: 1,
                acknowledged_at: "2026-12-21T00:00:00Z".into(),
                acknowledged_by: "reviewer:r1".into(),
                acknowledged_revision: "rev-1".into(),
                persistence_request: None,
                persistence_effects: vec![],
            },
            None
        )
        .is_err()
    );

    // 4. missing receipt acknowledge -> error
    assert!(
        eng.apply_v355_op(
            V355MutationOp::AcknowledgeWriteGateReceipt {
                target_table: "pages".into(),
                target_id: "default/missing".into(),
                content_hash: "h1".into(),
                detector_version: 1,
                acknowledged_at: "2026-12-21T00:00:00Z".into(),
                acknowledged_by: "reviewer:r1".into(),
                acknowledged_revision: "rev-1".into(),
                persistence_request: None,
                persistence_effects: vec![],
            },
            None
        )
        .is_err()
    );

    // 5. flag -> ack -> rerecord_same_findings preserves ack -> rerecord_same_family_new_reasons CLEARS ack!
    eng.apply_v355_op(
        V355MutationOp::RecordWriteGate {
            receipts: vec![mk_rcpt("flag", "pii", "ssn_v1", None)],
            holds: vec![],
            persistence_request: None,
            persistence_effects: vec![],
        },
        None,
    )
    .unwrap();
    eng.apply_v355_op(
        V355MutationOp::AcknowledgeWriteGateReceipt {
            target_table: "pages".into(),
            target_id: "default/doc-a".into(),
            content_hash: "h1".into(),
            detector_version: 1,
            acknowledged_at: "2026-12-21T00:01:00Z".into(),
            acknowledged_by: "reviewer:r1".into(),
            acknowledged_revision: "rev-1".into(),
            persistence_request: None,
            persistence_effects: vec![],
        },
        None,
    )
    .unwrap();
    // Same family + same reasons -> preserves ack
    eng.apply_v355_op(
        V355MutationOp::RecordWriteGate {
            receipts: vec![mk_rcpt("flag", "pii", "ssn_v1", None)],
            holds: vec![],
            persistence_request: None,
            persistence_effects: vec![],
        },
        None,
    )
    .unwrap();
    let delta1 = eng.v355.export_delta(0, 100, 0);
    let r_same = delta1
        .write_gate_receipts
        .iter()
        .find(|r| r.target_id == "default/doc-a")
        .unwrap();
    assert_eq!(r_same.acknowledged_by.as_deref(), Some("reviewer:r1"));

    // Same family ("pii") but NEW specific reason ("passport_v2") -> MUST clear prior ack!
    eng.apply_v355_op(
        V355MutationOp::RecordWriteGate {
            receipts: vec![mk_rcpt("flag", "pii", "passport_v2", None)],
            holds: vec![],
            persistence_request: None,
            persistence_effects: vec![],
        },
        None,
    )
    .unwrap();
    let delta2 = eng.v355.export_delta(0, 100, 0);
    let r_new_reason = delta2
        .write_gate_receipts
        .iter()
        .find(|r| r.target_id == "default/doc-a")
        .unwrap();
    assert!(
        r_new_reason.acknowledged_by.is_none(),
        "new reason within same reason_family MUST clear prior human ack"
    );

    // Escalate to quarantine -> then attempt downgrade directly to pre-acked flag -> MUST REJECT!
    eng.apply_v355_op(
        V355MutationOp::RecordWriteGate {
            receipts: vec![mk_rcpt("quarantine", "pii", "passport_v2", None)],
            holds: vec![],
            persistence_request: None,
            persistence_effects: vec![],
        },
        None,
    )
    .unwrap();
    assert!(
        eng.apply_v355_op(
            V355MutationOp::RecordWriteGate {
                receipts: vec![mk_rcpt("flag", "pii", "passport_v2", Some("reviewer:r1"))],
                holds: vec![],
                persistence_request: None,
                persistence_effects: vec![],
            },
            None
        )
        .is_err(),
        "downgrading quarantine directly into pre-acknowledged flag MUST be rejected"
    );

    // 6. V355WriteGateHold validation, seen_count accumulation, terminal lock, and PurgeFact scrubbing
    let mk_hold = |kind: &str, status: &str, seen: i32, slug: &str, fp: &str| V355WriteGateHold {
        kind: kind.into(),
        source_id: "default".into(),
        slug: slug.into(),
        target_slug: Some(slug.into()),
        fingerprint: fp.into(),
        detector_version: 1,
        tier: "untrusted".into(),
        reason_families: vec!["pii".into()],
        reasons: vec!["secret".into()],
        detector_error: false,
        payload: serde_json::json!({"v": 1}),
        write_origin: None,
        request_id: None,
        status: status.into(),
        seen_count: seen,
        lsn: 0,
    };
    assert!(
        eng.apply_v355_op(
            V355MutationOp::RecordWriteGate {
                receipts: vec![],
                holds: vec![mk_hold("bogus", "held", 1, "h-doc", "fp1")],
                persistence_request: None,
                persistence_effects: vec![],
            },
            None
        )
        .is_err()
    );
    assert!(
        eng.apply_v355_op(
            V355MutationOp::RecordWriteGate {
                receipts: vec![],
                holds: vec![mk_hold("page", "bogus", 1, "h-doc", "fp1")],
                persistence_request: None,
                persistence_effects: vec![],
            },
            None
        )
        .is_err()
    );
    assert!(
        eng.apply_v355_op(
            V355MutationOp::RecordWriteGate {
                receipts: vec![],
                holds: vec![mk_hold("page", "held", 0, "h-doc", "fp1")],
                persistence_request: None,
                persistence_effects: vec![],
            },
            None
        )
        .is_err()
    );

    // Re-recording active hold accumulates seen_count (1 -> 2)
    eng.apply_v355_op(
        V355MutationOp::RecordWriteGate {
            receipts: vec![],
            holds: vec![mk_hold("page", "held", 1, "h-doc", "fp1")],
            persistence_request: None,
            persistence_effects: vec![],
        },
        None,
    )
    .unwrap();
    eng.apply_v355_op(
        V355MutationOp::RecordWriteGate {
            receipts: vec![],
            holds: vec![mk_hold("page", "held", 1, "h-doc", "fp1")],
            persistence_request: None,
            persistence_effects: vec![],
        },
        None,
    )
    .unwrap();
    let dh1 = eng.v355.export_delta(0, 100, 0);
    let h1 = dh1
        .write_gate_holds
        .iter()
        .find(|h| h.slug == "h-doc")
        .unwrap();
    assert_eq!(h1.seen_count, 2, "re-recording active hold MUST accumulate seen_count");

    // Settle to terminal "dismissed" -> attempting to revert to "held" MUST fail!
    eng.apply_v355_op(
        V355MutationOp::RecordWriteGate {
            receipts: vec![],
            holds: vec![mk_hold("page", "dismissed", 1, "h-doc", "fp1")],
            persistence_request: None,
            persistence_effects: vec![],
        },
        None,
    )
    .unwrap();
    assert!(
        eng.apply_v355_op(
            V355MutationOp::RecordWriteGate {
                receipts: vec![],
                holds: vec![mk_hold("page", "held", 1, "h-doc", "fp1")],
                persistence_request: None,
                persistence_effects: vec![],
            },
            None
        )
        .is_err(),
        "terminal hold status MUST NOT regress back to held"
    );

    // PurgeFact scrubs associated fact hold
    let fclaim = "fact hold scrub canary";
    let fhash = v355_fact_hash(fclaim);
    eng.apply_v355_op(
        V355MutationOp::AssertFact {
            fact: V355FactRecord {
                source_id: "default".into(),
                entity_slug: Some("ent-hold".into()),
                source_markdown_slug: Some("ent-hold".into()),
                fact: fclaim.into(),
                kind: "claim".into(),
                visibility: "shared".into(),
                notability: "notable".into(),
                context: None,
                source: "agent".into(),
                confidence: 0.9,
                trust_tier: "trusted".into(),
                write_origin: None,
                write_request_id: None,
                write_principal_kind: None,
                write_principal_id: None,
                attributed_to: None,
                fact_hash: fhash.clone(),
                lsn: 0,
            },
            persistence_request: None,
            persistence_effects: vec![],
        },
        None,
    )
    .unwrap();
    eng.apply_v355_op(
        V355MutationOp::RecordWriteGate {
            receipts: vec![],
            holds: vec![mk_hold("fact", "held", 1, "ent-hold", &fhash)],
            persistence_request: None,
            persistence_effects: vec![],
        },
        None,
    )
    .unwrap();
    eng.apply_v355_op(
        V355MutationOp::PurgeFact {
            purge: V355FactPurge {
                source_id: "default".into(),
                visibility: "shared".into(),
                subject: "ent-hold".into(),
                fact_hash: fhash.clone(),
                request_id: None,
                actor: None,
                reason: None,
                purged_at: "2026-12-21T00:02:00Z".into(),
                lsn: 0,
            },
            persistence_request: None,
            persistence_effects: vec![],
        },
        None,
    )
    .unwrap();
    let dh2 = eng.v355.export_delta(0, 200, 0);
    assert!(
        !dh2.write_gate_holds.iter().any(|h| h.fingerprint == fhash),
        "PurgeFact MUST scrub matching fact write_gate_holds"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

/// Covers p2/red-team#7:
/// PurgePage scrubs transitive pre-rename slugs, write_gate_receipts, slug_rename_history,
/// and committed_requests; RenameMergePage respects g.page_purges anti-resurrection fence.
#[test]
fn p2_v355_purge_page_transitive_rename_scrub_and_rename_anti_resurrection() {
    let dir = temp_dir("v355_purge_trans");
    let eng = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();

    let canary = "GDPR_TOPSECRET_CANARY_98765";
    let chash = sha256_hex_str(canary);
    eng.apply_v355_op(
        V355MutationOp::UpsertPage {
            page: mk_v355_page("orig-slug-secret", canary, false, vec!["member:alice-example"]),
            expected_revision: None,
            entity_identity: None,
            aliases: vec![],
            persistence_request: None,
            persistence_effects: vec![],
        },
        Some("req-orig-upsert".into()),
    )
    .unwrap();
    eng.apply_v355_op(
        V355MutationOp::RecordWriteGate {
            receipts: vec![V355WriteGateReceipt {
                target_table: "pages".into(),
                target_id: "default/orig-slug-secret".into(),
                target_slug: Some("orig-slug-secret".into()),
                target_fact_write_request_id: None,
                source_id: Some("default".into()),
                content_hash: chash.clone(),
                detector_version: 1,
                verdict: "flag".into(),
                tier: "untrusted".into(),
                reason_families: vec!["pii".into()],
                reasons: vec!["orig_secret_reason".into()],
                detector_error: false,
                request_id: Some("req-wg-orig".into()),
                acknowledged_at: None,
                acknowledged_by: None,
                acknowledged_revision: None,
                lsn: 0,
            }],
            holds: vec![V355WriteGateHold {
                kind: "page".into(),
                source_id: "default".into(),
                slug: "orig-slug-secret".into(),
                target_slug: Some("orig-slug-secret".into()),
                fingerprint: chash.clone(),
                detector_version: 1,
                tier: "untrusted".into(),
                reason_families: vec!["pii".into()],
                reasons: vec!["orig_secret_reason".into()],
                detector_error: false,
                payload: serde_json::json!({"body": canary}),
                write_origin: None,
                request_id: None,
                status: "held".into(),
                seen_count: 1,
                lsn: 0,
            }],
            persistence_request: None,
            persistence_effects: vec![],
        },
        None,
    )
    .unwrap();

    // Rename orig-slug-secret -> final-slug-secret
    eng.apply_v355_op(
        V355MutationOp::RenameMergePage {
            source_id: "default".into(),
            old_slug: "orig-slug-secret".into(),
            new_slug: "final-slug-secret".into(),
            entity_id: "ent-secret".into(),
            title: "Final".into(),
            compiled_truth: canary.into(),
            timeline: String::new(),
            frontmatter: serde_json::json!({}),
            content_hash: chash.clone(),
            knowledge_revision: "rev-2".into(),
            trust_tier: "trusted".into(),
            write_origin: None,
            is_public_world: false,
            readable_by: vec!["member:alice-example".into()],
            acl_ref: 0,
            new_dense_slot: 0,
            chunks: vec![],
            aliases: vec![],
            slug_alias_notes: None,
            snapshot_at: "2026-12-21T01:00:00Z".into(),
            expected_revision: Some("rev-1".into()),
            persistence_request: None,
            persistence_effects: vec![],
        },
        Some("req-rename-secret".into()),
    )
    .unwrap();

    // Purge final-slug-secret -> must transitively scrub orig-slug-secret receipts, rename history & committed_requests!
    eng.apply_v355_op(
        V355MutationOp::PurgePage {
            source_id: "default".into(),
            slug: "final-slug-secret".into(),
            content_hash: chash.clone(),
            request_id: Some("req-purge-secret".into()),
            purged_at: "2026-12-21T02:00:00Z".into(),
            expected_revision: None,
            persistence_request: None,
            persistence_effects: vec![],
        },
        None,
    )
    .unwrap();

    let raw_state = std::fs::read_to_string(dir.join("v355_state.json")).unwrap();
    assert!(!raw_state.contains(canary), "purged canary must not survive in v355_state.json");
    assert!(
        !raw_state.contains("orig-slug-secret"),
        "pre-rename slug must be scrubbed from rename_history, receipts, holds & committed_requests"
    );
    assert!(
        !raw_state.contains("orig_secret_reason"),
        "write_gate_receipts for purged page must be scrubbed"
    );

    // Attempt RenameMergePage resurrection with purged content_hash -> MUST FAIL CLOSED!
    eng.apply_v355_op(
        V355MutationOp::UpsertPage {
            page: mk_v355_page("innocent", "clean body", true, vec![]),
            expected_revision: None,
            entity_identity: None,
            aliases: vec![],
            persistence_request: None,
            persistence_effects: vec![],
        },
        None,
    )
    .unwrap();
    let res = eng.apply_v355_op(
        V355MutationOp::RenameMergePage {
            source_id: "default".into(),
            old_slug: "innocent".into(),
            new_slug: "resurrected".into(),
            entity_id: "ent-2".into(),
            title: "Resurrected".into(),
            compiled_truth: canary.into(),
            timeline: String::new(),
            frontmatter: serde_json::json!({}),
            content_hash: chash,
            knowledge_revision: "rev-2".into(),
            trust_tier: "trusted".into(),
            write_origin: None,
            is_public_world: true,
            readable_by: vec![],
            acl_ref: 0,
            new_dense_slot: 0,
            chunks: vec![],
            aliases: vec![],
            slug_alias_notes: None,
            snapshot_at: "2026-12-21T03:00:00Z".into(),
            expected_revision: None,
            persistence_request: None,
            persistence_effects: vec![],
        },
        None,
    );
    assert!(
        res.is_err(),
        "RenameMergePage reusing purged content_hash MUST fail closed"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

/// Covers p2/targeted#1:
/// verify_v1_store fails closed on missing manifest, symlink manifest, empty/partial files_sha256,
/// uncovered extra files, and tampered manifest counts.
#[test]
fn p2_verify_v1_store_fail_closed_manifest_coverage_and_counts() {
    let dir = temp_dir("v1_verify_closed");
    let src = dir.join("v2");
    let v1 = dir.join("v1");
    {
        let eng = IntegratedEngine::open_or_create(&src, EngineOpenConfig::default()).unwrap();
        eng.put_page(mk_public_put(Some(0), "v1-doc", "downgrade content", None))
            .unwrap();
        eng.compact_and_checkpoint(false).unwrap();
    }
    downgrade_store_to_v1(&src, &v1, &DowngradeOptions::default()).unwrap();
    let orig_mf_bytes = std::fs::read(v1.join("v1_manifest.json")).unwrap();
    assert!(verify_v1_store(&v1).is_ok());

    // 1. Uncovered extra regular file inside v1_dir -> MUST fail closed
    let rogue = v1.join("rogue.bin");
    std::fs::write(&rogue, b"tamper").unwrap();
    assert!(verify_v1_store(&v1).is_err(), "uncovered regular file must fail verify_v1_store");
    std::fs::remove_file(&rogue).unwrap();

    // 2. Empty files_sha256 -> MUST fail closed
    let mut mf_json: serde_json::Value = serde_json::from_slice(&orig_mf_bytes).unwrap();
    mf_json["files_sha256"] = serde_json::json!({});
    std::fs::write(v1.join("v1_manifest.json"), mf_json.to_string()).unwrap();
    assert!(verify_v1_store(&v1).is_err(), "empty files_sha256 must fail verify_v1_store");

    // 3. Tampered live_pages count -> MUST fail closed
    let mut mf_count: serde_json::Value = serde_json::from_slice(&orig_mf_bytes).unwrap();
    mf_count["live_pages"] = serde_json::json!(999);
    std::fs::write(v1.join("v1_manifest.json"), mf_count.to_string()).unwrap();
    assert!(verify_v1_store(&v1).is_err(), "tampered live_pages count must fail verify_v1_store");

    // 4. Missing v1_manifest.json -> MUST fail closed
    std::fs::remove_file(v1.join("v1_manifest.json")).unwrap();
    assert!(verify_v1_store(&v1).is_err(), "missing v1_manifest.json must fail verify_v1_store");

    // 5. Symlink v1_manifest.json -> MUST fail closed
    #[cfg(unix)]
    {
        let ext_mf = dir.join("external_manifest.json");
        std::fs::write(&ext_mf, &orig_mf_bytes).unwrap();
        std::os::unix::fs::symlink(&ext_mf, v1.join("v1_manifest.json")).unwrap();
        assert!(verify_v1_store(&v1).is_err(), "symlink v1_manifest.json must fail verify_v1_store");
    }

    let _ = std::fs::remove_dir_all(&dir);
}

/// Covers p2/specialist-batched#1, #2, #10 & p2/red-team#9:
/// v355_get_page has zero dense_slot=0 collision leak, hides soft-deleted pages and disabled members;
/// non-admin callers cannot mutate arbitrary slots, overwrite/rename/delete other principals' v355 pages,
/// forge write-gate receipts/acks, or probe/mutate another member's facts.
#[test]
fn p2_uds_v355_acl_no_slot0_collision_mutating_auth_and_fact_privacy_closed() {
    let dir = temp_dir("uds_p2_acl");
    let sock_root = short_uds_root();
    let sock = sock_root.join("r/s.sock");
    let eng = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();

    // Seed a PUBLIC page via put_page occupying dense_slot=0!
    // Previously, this caused engine.acl.allowed_pages to contain slot 0 for EVERY caller,
    // leaking ALL private v355 pages (whose dense_slot defaults to 0)!
    eng.put_page(mk_public_put(Some(0), "public-slot0", "public world page at slot 0", None))
        .unwrap();

    // Seed active Alice, disabled Revoked, private v355 page (dense_slot=0), and soft-deleted v355 page
    eng.apply_v355_op(
        V355MutationOp::SeedBatch {
            pages: vec![
                mk_v355_page("alice-private", "ALICE TOP SECRET", false, vec!["member:alice-example", "member:revoked-example"]),
                V355PageRecord {
                    deleted_at: Some("2026-12-21T00:00:00Z".into()),
                    ..mk_v355_page("soft-deleted-doc", "DELETED CONTENT", true, vec![])
                },
            ],
            entity_identities: vec![],
            access_members: vec![
                V355AccessMember {
                    id: "alice-example".into(),
                    display_name: Some("Alice".into()),
                    email: None,
                    kind: "human".into(),
                    labelled_only: false,
                    groups: vec![],
                    disabled_at: None,
                    tombstoned_at: None,
                    lsn: 0,
                },
                V355AccessMember {
                    id: "revoked-example".into(),
                    display_name: Some("Revoked".into()),
                    email: None,
                    kind: "human".into(),
                    labelled_only: false,
                    groups: vec![],
                    disabled_at: Some("2026-12-20T00:00:00Z".into()),
                    tombstoned_at: None,
                    lsn: 0,
                },
            ],
            access_groups: vec![],
            access_rules: vec![],
            facts: vec![],
        },
        None,
    )
    .unwrap();

    // Seed a private member fact for Alice and withdraw it
    eng.assert_fact(
        10,
        "default",
        Some("memory/members/alice-example".into()),
        Some("memory/members/alice-example".into()),
        "Alice secret medical note",
        None,
    )
    .unwrap();
    eng.retract_fact(
        "default",
        Some("memory/members/alice-example".into()),
        "Alice secret medical note",
        false,
        None,
    )
    .unwrap();

    let cfg = UdsServerConfig::default_at(&sock);
    let srv = FairUdsServer::start(Arc::clone(&eng), cfg).unwrap();

    // 1. Bob MUST NOT see Alice's private v355 page despite public dense_slot=0 in engine.roaring!
    let bob_read = uds_call(
        &sock,
        &UdsRequest {
            id: "r1".into(),
            client_id: "c".into(),
            caller_id: Some("member:bob-example".into()),
            op: "v355_get_page".into(),
            slug: Some("alice-private".into()),
            ..Default::default()
        },
    );
    assert_eq!(bob_read.status, 200);
    assert_eq!(bob_read.data.unwrap()["found"], false, "Bob MUST NOT see Alice's private page via slot-0 collision");

    // 2. Disabled member MUST NOT see Alice's private page even though listed in readable_by
    let rev_read = uds_call(
        &sock,
        &UdsRequest {
            id: "r2".into(),
            client_id: "c".into(),
            caller_id: Some("member:revoked-example".into()),
            op: "v355_get_page".into(),
            slug: Some("alice-private".into()),
            ..Default::default()
        },
    );
    assert_eq!(rev_read.data.unwrap()["found"], false, "disabled member MUST NOT read private page");

    // 3. Soft-deleted v355 page MUST be hidden
    let del_read = uds_call(
        &sock,
        &UdsRequest {
            id: "r3".into(),
            client_id: "c".into(),
            caller_id: Some("member:alice-example".into()),
            op: "v355_get_page".into(),
            slug: Some("soft-deleted-doc".into()),
            ..Default::default()
        },
    );
    assert_eq!(del_read.data.unwrap()["found"], false, "soft-deleted v355 page MUST be hidden");

    // 4. Active Alice CAN read her own private page
    let alice_read = uds_call(
        &sock,
        &UdsRequest {
            id: "r4".into(),
            client_id: "c".into(),
            caller_id: Some("member:alice-example".into()),
            op: "v355_get_page".into(),
            slug: Some("alice-private".into()),
            ..Default::default()
        },
    );
    assert_eq!(alice_read.data.unwrap()["found"], true);

    // 5. Non-admin Bob attempting to overwrite Alice's page public via v355_op(UpsertPage) -> 403!
    let bob_upsert = uds_call(
        &sock,
        &UdsRequest {
            id: "m1".into(),
            client_id: "c".into(),
            caller_id: Some("member:bob-example".into()),
            op: "v355_op".into(),
            v355_op: Some(
                serde_json::to_value(V355MutationOp::UpsertPage {
                    page: mk_v355_page("alice-private", "pwned", true, vec![]),
                    expected_revision: None,
                    entity_identity: None,
                    aliases: vec![],
                    persistence_request: None,
                    persistence_effects: vec![],
                })
                .unwrap(),
            ),
            ..Default::default()
        },
    );
    assert_eq!(bob_upsert.status, 403);

    // 6. Non-admin Bob attempting top-level put / delete on slot 0 -> 403!
    for op_name in ["put", "delete"] {
        let resp = uds_call(
            &sock,
            &UdsRequest {
                id: format!("m-{op_name}"),
                client_id: "c".into(),
                caller_id: Some("member:bob-example".into()),
                op: op_name.into(),
                dense_slot: Some(0),
                slug: Some("public-slot0".into()),
                body: Some("hijack".into()),
                ..Default::default()
            },
        );
        assert_eq!(resp.status, 403, "non-admin {op_name} MUST return 403");
    }

    // 7. Non-admin Bob attempting RecordWriteGate / forged AcknowledgeWriteGateReceipt -> 403!
    let bob_wg = uds_call(
        &sock,
        &UdsRequest {
            id: "m-wg".into(),
            client_id: "c".into(),
            caller_id: Some("member:bob-example".into()),
            op: "v355_op".into(),
            v355_op: Some(
                serde_json::to_value(V355MutationOp::RecordWriteGate {
                    receipts: vec![],
                    holds: vec![],
                    persistence_request: None,
                    persistence_effects: vec![],
                })
                .unwrap(),
            ),
            ..Default::default()
        },
    );
    assert_eq!(bob_wg.status, 403);

    let forged_ack = uds_call(
        &sock,
        &UdsRequest {
            id: "m-ack".into(),
            client_id: "c".into(),
            caller_id: Some("reviewer:bob-example".into()),
            op: "v355_op".into(),
            v355_op: Some(
                serde_json::to_value(V355MutationOp::AcknowledgeWriteGateReceipt {
                    target_table: "pages".into(),
                    target_id: "default/alice-private".into(),
                    content_hash: "h".into(),
                    detector_version: 1,
                    acknowledged_at: "2026-12-21T00:00:00Z".into(),
                    acknowledged_by: "admin:forged".into(),
                    acknowledged_revision: "rev-1".into(),
                    persistence_request: None,
                    persistence_effects: vec![],
                })
                .unwrap(),
            ),
            ..Default::default()
        },
    );
    assert_eq!(forged_ack.status, 403, "forged acknowledged_by != caller_id MUST return 403");

    // 8. Fact privacy oracle & unauthorized fact mutation: Bob targeting Alice's member scope -> 403!
    let bob_probe = uds_call(
        &sock,
        &UdsRequest {
            id: "f1".into(),
            client_id: "c".into(),
            caller_id: Some("member:bob-example".into()),
            op: "is_fact_withdrawn".into(),
            subject: Some("memory/members/alice-example".into()),
            claim_text: Some("Alice secret medical note".into()),
            ..Default::default()
        },
    );
    assert_eq!(bob_probe.status, 403, "cross-member is_fact_withdrawn oracle MUST return 403");

    let bob_assert = uds_call(
        &sock,
        &UdsRequest {
            id: "f2".into(),
            client_id: "c".into(),
            caller_id: Some("member:bob-example".into()),
            op: "assert_fact".into(),
            subject: Some("memory/members/alice-example".into()),
            claim_text: Some("injected fact".into()),
            ..Default::default()
        },
    );
    assert_eq!(bob_assert.status, 403);

    let bob_retract = uds_call(
        &sock,
        &UdsRequest {
            id: "f3".into(),
            client_id: "c".into(),
            caller_id: Some("member:bob-example".into()),
            op: "retract_fact".into(),
            subject: Some("memory/members/alice-example".into()),
            claim_text: Some("Alice secret medical note".into()),
            physical_purge: Some(false),
            ..Default::default()
        },
    );
    assert_eq!(bob_retract.status, 403);

    // 9. Alice querying her OWN memory/members/alice-example withdrawal succeeds (200, withdrawn=true)!
    let alice_probe = uds_call(
        &sock,
        &UdsRequest {
            id: "f4".into(),
            client_id: "c".into(),
            caller_id: Some("member:alice-example".into()),
            op: "is_fact_withdrawn".into(),
            subject: Some("memory/members/alice-example".into()),
            claim_text: Some("Alice secret medical note".into()),
            ..Default::default()
        },
    );
    assert_eq!(alice_probe.status, 200);
    assert_eq!(alice_probe.data.unwrap()["withdrawn"], true);

    srv.stop();
    let _ = std::fs::remove_dir_all(&sock_root);
    let _ = std::fs::remove_dir_all(&dir);
}
