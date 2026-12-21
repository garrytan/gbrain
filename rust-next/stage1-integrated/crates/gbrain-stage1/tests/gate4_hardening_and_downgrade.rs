#![forbid(unsafe_code)]

use gbrain_contract::{
    ContractError, EdgeDeltaOp, LinkKind, PackedEdgeDelta, SEGMENT_MANIFEST_VERSION,
    STORE_FORMAT_VERSION, STORE_FORMAT_VERSION_V1, StoreFormatV1Meta, StoreFormatV2Meta, WalOp,
};
use gbrain_meta_graph::{AclPolicyRule, EMB_READY};
use gbrain_stage1::backup::{
    BackupKey, BackupOptions, RestoreOptions, backup_store_encrypted, restore_store_encrypted,
};
use gbrain_stage1::downgrade::{DowngradeOptions, downgrade_store_to_v1, verify_v1_store};
use gbrain_stage1::engine::{
    EngineOpenConfig, IntegratedEngine, PutPageInput, make_unit_fp16_vector,
};
use gbrain_stage1::v355_state::{
    V355ChunkRecord, V355FactRecord, V355MutationOp, V355PageRecord, V355WriteGateReceipt,
    sha256_hex_str, v355_fact_hash,
};
use std::collections::BTreeSet;
use std::io::{BufRead, BufReader};
use std::process::{Command, Stdio};

fn sample_v355_page(slug: &str, slot: u32, rev: &str, trust_tier: &str) -> V355PageRecord {
    V355PageRecord {
        source_id: "default".into(),
        slug: slug.into(),
        page_type: "concept".into(),
        title: format!("Title {slug}"),
        compiled_truth: format!("Body for {slug}"),
        timeline: String::new(),
        frontmatter: serde_json::json!({"slug": slug}),
        content_hash: sha256_hex_str(slug),
        knowledge_revision: rev.into(),
        trust_tier: trust_tier.into(),
        write_origin: Some(serde_json::json!({"kind": "gate4_test"})),
        is_public_world: true,
        readable_by: vec![],
        acl_ref: 0,
        dense_slot: slot,
        deleted_at: None,
        chunks: vec![V355ChunkRecord {
            chunk_index: 0,
            chunk_text: format!("Body for {slug}"),
            chunk_source: "compiled_truth".into(),
        }],
        versions: vec![],
        created_lsn: 0,
        updated_lsn: 0,
        deleted_lsn: None,
        request_id: None,
    }
}

/// Bucket C permanent regression for audit finding G4-H1:
/// Once v355_state.json is checkpointed / WAL-scrubbed, a synced v355_checkpointed
/// sentinel persists on disk. If v355_state.json is later missing/deleted, BOTH
/// cold reopen AND read-only export-delta MUST fail closed (never silently export empty!).
#[test]
fn g4_h1_fail_closed_missing_v355_state_post_scrub_and_backup_preserves_sentinel() {
    let pid = std::process::id();
    let dir = std::env::temp_dir().join(format!("gbrain_g4_h1_db_{pid}"));
    let bk = std::env::temp_dir().join(format!("gbrain_g4_h1_bk_{pid}"));
    let rest = std::env::temp_dir().join(format!("gbrain_g4_h1_rest_{pid}"));
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&bk);
    let _ = std::fs::remove_dir_all(&rest);

    {
        let eng = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
        eng.put_page(PutPageInput {
            dense_slot: Some(0),
            page_id: Some(1),
            source_id: "default".into(),
            slug: "purge-target".into(),
            title: "Purge Target".into(),
            page_type: "concept".into(),
            body: "g4h1 purgeable".into(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![(1, 0, EMB_READY, "g4h1 purgeable".into(), None)],
            edge_deltas: vec![],
            request_id: None,
        })
        .unwrap();
        eng.apply_v355_op(
            V355MutationOp::UpsertPage {
                page: sample_v355_page("alpha", 0, "11111111-1111-4111-8111-111111111101", "operator_curated"),
                expected_revision: None,
                entity_identity: None,
                aliases: vec![],
                persistence_request: None,
                persistence_effects: vec![],
            },
            None,
        )
        .unwrap();
        eng.apply_v355_op(
            V355MutationOp::UpsertPage {
                page: sample_v355_page("beta", 1, "22222222-2222-4222-8222-222222222201", "operator_curated"),
                expected_revision: None,
                entity_identity: None,
                aliases: vec![],
                persistence_request: None,
                persistence_effects: vec![],
            },
            None,
        )
        .unwrap();
        // purge_page persists v355_state.json, marks v355_checkpointed(wal_scrubbed=true), then scrubs WAL!
        eng.purge_page(0, None).unwrap();
    }

    assert!(dir.join("v355_state.json").is_file(), "v355_state.json must exist after purge");
    assert!(dir.join("v355_checkpointed").is_file(), "v355_checkpointed sentinel must exist after purge");

    // Verify encrypted backup & restore preserves BOTH v355_state.json AND v355_checkpointed!
    let key = BackupKey::generate_random().unwrap();
    backup_store_encrypted(&dir, &bk, &key, &BackupOptions::default()).unwrap();
    restore_store_encrypted(&bk, &rest, &key, &RestoreOptions::default()).unwrap();
    assert!(rest.join("v355_checkpointed").is_file(), "restored store must keep v355_checkpointed sentinel");

    // Delete v355_state.json post-scrub -> BOTH rw reopen AND read-only export-delta open MUST FAIL CLOSED!
    std::fs::remove_file(dir.join("v355_state.json")).unwrap();
    let rw_err = match IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()) {
        Ok(_) => panic!("G4-H1: rw reopen succeeded with missing v355_state.json post-scrub!"),
        Err(e) => e.to_string(),
    };
    assert!(
        rw_err.contains("v355_state.json") && rw_err.contains("v355_checkpointed"),
        "expected explicit fail-closed sentinel error, got: {rw_err}"
    );

    let mut ro_cfg = EngineOpenConfig::default();
    ro_cfg.wal.read_only = true;
    let ro_err = match IntegratedEngine::open_or_create(&dir, ro_cfg) {
        Ok(_) => panic!("G4-H1: read-only export-delta reopen succeeded with missing v355_state.json!"),
        Err(e) => e.to_string(),
    };
    assert!(
        ro_err.contains("v355_state.json") && ro_err.contains("v355_checkpointed"),
        "expected fail-closed sentinel error on read-only open, got: {ro_err}"
    );

    // Corrupt sentinel itself must also fail closed!
    std::fs::write(rest.join("v355_checkpointed"), b"{truncated-sentinel").unwrap();
    let corrupt_err = match IntegratedEngine::open_or_create(&rest, EngineOpenConfig::default()) {
        Ok(_) => panic!("G4-H1: corrupt v355_checkpointed sentinel was not rejected!"),
        Err(e) => e.to_string(),
    };
    assert!(
        corrupt_err.contains("v355_checkpointed"),
        "expected corrupt sentinel error, got: {corrupt_err}"
    );

    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&bk);
    let _ = std::fs::remove_dir_all(&rest);
}

/// Bucket C permanent adversarial regression for audit finding G4-H2:
/// Corrupted, truncated, or malformed JSON inside a valid-CRC32C WalOp::V355Mutation
/// MUST propagate fail-closed as a hard Err during WAL replay (never silently skipped!).
#[test]
fn g4_h2_fail_closed_corrupt_wal_v355_mutation_json_propagation() {
    let pid = std::process::id();
    for (case_name, bad_json) in [
        ("truncated_json", r#"{"kind":"upsert_page","page":{"slug":"lost",TRUNCATED"#),
        ("unknown_variant", r#"{"kind":"unknown_future_v999_op","foo":123}"#),
        ("malformed_schema", r#"{"kind":"upsert_page","page":"not-an-object"}"#),
    ] {
        let dir = std::env::temp_dir().join(format!("gbrain_g4_h2_{case_name}_{pid}"));
        let _ = std::fs::remove_dir_all(&dir);
        {
            let eng = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
            eng.apply_v355_op(
                V355MutationOp::UpsertPage {
                    page: sample_v355_page("good-page", 0, "33333333-3333-4333-8333-333333333301", "operator_curated"),
                    expected_revision: None,
                    entity_identity: None,
                    aliases: vec![],
                    persistence_request: None,
                    persistence_effects: vec![],
                },
                None,
            )
            .unwrap();
            // Inject valid-CRC32C WalOp::V355Mutation carrying malformed JSON directly into WAL!
            eng.wal
                .commit_op(WalOp::V355Mutation {
                    request_id: Some(format!("bad-req-{case_name}")),
                    payload_json: bad_json.to_string(),
                })
                .unwrap();
        }

        // Reopen (both read-write and read-only) MUST fail closed!
        let err_rw = match IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()) {
            Ok(_) => panic!("G4-H2 [{case_name}]: corrupt WAL V355Mutation JSON silently skipped on rw reopen!"),
            Err(e) => e.to_string(),
        };
        assert!(
            err_rw.contains("corrupt V355Mutation JSON payload"),
            "[{case_name}] unexpected rw error: {err_rw}"
        );

        let mut ro_cfg = EngineOpenConfig::default();
        ro_cfg.wal.read_only = true;
        let err_ro = match IntegratedEngine::open_or_create(&dir, ro_cfg) {
            Ok(_) => panic!("G4-H2 [{case_name}]: corrupt WAL V355Mutation JSON silently skipped on ro reopen!"),
            Err(e) => e.to_string(),
        };
        assert!(
            err_ro.contains("corrupt V355Mutation JSON payload"),
            "[{case_name}] unexpected ro error: {err_ro}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}

/// v356 write_gate_receipts acknowledgment columns round-trip + strictly non-promoting invariant in Rust.
#[test]
fn v356_write_gate_receipt_acknowledgments_roundtrip_and_non_promoting() {
    let dir = std::env::temp_dir().join(format!("gbrain_g4_v356_ack_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);

    let rev = "44444444-4444-4444-8444-444444444401";
    let ack_rev = format!("{rev}@agent_written");
    let content_hash = sha256_hex_str("v356-flagged-page");
    let unack_hash = sha256_hex_str("v356-unacked-page");
    let fact_req = "55555555-5555-4555-8555-555555555501";
    let fact_hash = v355_fact_hash("always run checks");

    {
        let eng = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
        eng.apply_v355_op(
            V355MutationOp::UpsertPage {
                page: sample_v355_page("flagged-p", 0, rev, "agent_written"),
                expected_revision: None,
                entity_identity: None,
                aliases: vec![],
                persistence_request: None,
                persistence_effects: vec![],
            },
            None,
        )
        .unwrap();
        eng.apply_v355_op(
            V355MutationOp::AssertFact {
                fact: V355FactRecord {
                    source_id: "default".into(),
                    entity_slug: Some("flagged-p".into()),
                    source_markdown_slug: Some("flagged-p".into()),
                    fact: "always run checks".into(),
                    kind: "preference".into(),
                    visibility: "world".into(),
                    notability: "medium".into(),
                    context: Some("ctx".into()),
                    source: "rust-next".into(),
                    confidence: 1.0,
                    trust_tier: "agent_written".into(),
                    write_origin: Some(serde_json::json!({"kind": "agent"})),
                    write_request_id: Some(fact_req.into()),
                    write_principal_kind: Some("application".into()),
                    write_principal_id: Some("gate4-test".into()),
                    attributed_to: Some("assistant".into()),
                    fact_hash: fact_hash.clone(),
                    lsn: 0,
                },
                persistence_request: None,
                persistence_effects: vec![],
            },
            None,
        )
        .unwrap();
        // Record 1 unacknowledged flag receipt on page + 1 pre-acknowledged receipt on fact + 1 quarantine receipt
        eng.apply_v355_op(
            V355MutationOp::RecordWriteGate {
                receipts: vec![
                    V355WriteGateReceipt {
                        target_table: "pages".into(),
                        target_id: "page-flagged-p".into(),
                        target_slug: Some("flagged-p".into()),
                        target_fact_write_request_id: None,
                        source_id: Some("default".into()),
                        content_hash: content_hash.clone(),
                        tier: "agent_written".into(),
                        detector_version: 2,
                        verdict: "flag".into(),
                        reason_families: vec!["standing_instruction".into()],
                        reasons: vec!["standing_instruction:directive".into()],
                        detector_error: false,
                        request_id: Some("req-p-flag".into()),
                        acknowledged_at: None,
                        acknowledged_by: None,
                        acknowledged_revision: None,
                        lsn: 0,
                    },
                    V355WriteGateReceipt {
                        target_table: "pages".into(),
                        target_id: "page-unacked".into(),
                        target_slug: Some("flagged-p".into()),
                        target_fact_write_request_id: None,
                        source_id: Some("default".into()),
                        content_hash: unack_hash.clone(),
                        tier: "agent_written".into(),
                        detector_version: 2,
                        verdict: "flag".into(),
                        reason_families: vec!["override".into()],
                        reasons: vec!["override:instruction".into()],
                        detector_error: false,
                        request_id: Some("req-p-unack".into()),
                        acknowledged_at: None,
                        acknowledged_by: None,
                        acknowledged_revision: None,
                        lsn: 0,
                    },
                    V355WriteGateReceipt {
                        target_table: "facts".into(),
                        target_id: "fact-flagged-1".into(),
                        target_slug: None,
                        target_fact_write_request_id: Some(fact_req.into()),
                        source_id: Some("default".into()),
                        content_hash: fact_hash.clone(),
                        tier: "agent_written".into(),
                        detector_version: 2,
                        verdict: "flag".into(),
                        reason_families: vec!["standing_instruction".into()],
                        reasons: vec!["standing_instruction:preference".into()],
                        detector_error: false,
                        request_id: Some("req-f-flag".into()),
                        acknowledged_at: Some("2026-12-19T13:30:00Z".into()),
                        acknowledged_by: Some("owner:alice-example".into()),
                        acknowledged_revision: Some("abcdef0123456789".into()),
                        lsn: 0,
                    },
                    V355WriteGateReceipt {
                        target_table: "write_gate_holds".into(),
                        target_id: "hold-q-1".into(),
                        target_slug: None,
                        target_fact_write_request_id: None,
                        source_id: Some("default".into()),
                        content_hash: sha256_hex_str("quarantine-item"),
                        tier: "external_untrusted".into(),
                        detector_version: 2,
                        verdict: "quarantine".into(),
                        reason_families: vec!["exfiltration".into()],
                        reasons: vec!["exfiltration:prompt".into()],
                        detector_error: false,
                        request_id: None,
                        acknowledged_at: None,
                        acknowledged_by: None,
                        acknowledged_revision: None,
                        lsn: 0,
                    },
                ],
                holds: vec![],
                persistence_request: None,
                persistence_effects: vec![],
            },
            None,
        )
        .unwrap();

        // Acknowledge page flag receipt via dedicated non-promoting op
        let (ack_res, _, _) = eng
            .apply_v355_op(
                V355MutationOp::AcknowledgeWriteGateReceipt {
                    target_table: "pages".into(),
                    target_id: "page-flagged-p".into(),
                    content_hash: content_hash.clone(),
                    detector_version: 2,
                    acknowledged_at: "2026-12-19T13:31:00Z".into(),
                    acknowledged_by: "owner:alice-example".into(),
                    acknowledged_revision: ack_rev.clone(),
                    persistence_request: None,
                    persistence_effects: vec![],
                },
                None,
            )
            .unwrap();
        assert_eq!(ack_res["acknowledged"], serde_json::json!(true));
        assert_eq!(ack_res["trust_promoted"], serde_json::json!(false));

        // Quarantine verdict MUST NOT be acknowledgeable!
        let q_err = eng.apply_v355_op(
            V355MutationOp::AcknowledgeWriteGateReceipt {
                target_table: "write_gate_holds".into(),
                target_id: "hold-q-1".into(),
                content_hash: sha256_hex_str("quarantine-item"),
                detector_version: 2,
                acknowledged_at: "2026-12-19T13:31:00Z".into(),
                acknowledged_by: "owner:alice-example".into(),
                acknowledged_revision: "bad".into(),
                persistence_request: None,
                persistence_effects: vec![],
            },
            None,
        );
        assert!(q_err.is_err(), "quarantine receipts must refuse acknowledgment");

        // Verify page trust_tier stayed agent_written (non-promoting!)
        let pg = eng.v355.get_page("default", "flagged-p").unwrap();
        assert_eq!(pg.trust_tier, "agent_written");

        eng.compact_and_checkpoint(false).unwrap();
    }

    // Cold reopen + export_delta must preserve both acknowledged and unacknowledged receipts!
    let mut ro_cfg = EngineOpenConfig::default();
    ro_cfg.wal.read_only = true;
    let cold = IntegratedEngine::open_or_create(&dir, ro_cfg).unwrap();
    let snap = cold.snapshot();
    let delta = cold.v355.export_delta(0, snap.durable_lsn.get(), snap.checkpoint_lsn.get());
    assert_eq!(delta.counts["write_gate_receipts"], 4);
    assert_eq!(delta.counts["acknowledged_write_gate_receipts"], 2);
    assert_eq!(delta.counts["unacknowledged_write_gate_receipts"], 2);

    let p_acked = delta
        .write_gate_receipts
        .iter()
        .find(|r| r.target_id == "page-flagged-p")
        .unwrap();
    assert_eq!(p_acked.acknowledged_at.as_deref(), Some("2026-12-19T13:31:00Z"));
    assert_eq!(p_acked.acknowledged_by.as_deref(), Some("owner:alice-example"));
    assert_eq!(p_acked.acknowledged_revision.as_deref(), Some(ack_rev.as_str()));
    assert_eq!(p_acked.target_slug.as_deref(), Some("flagged-p"));

    let p_unacked = delta
        .write_gate_receipts
        .iter()
        .find(|r| r.target_id == "page-unacked")
        .unwrap();
    assert!(p_unacked.acknowledged_at.is_none());
    assert!(p_unacked.acknowledged_by.is_none());
    assert!(p_unacked.acknowledged_revision.is_none());

    let f_acked = delta
        .write_gate_receipts
        .iter()
        .find(|r| r.target_id == "fact-flagged-1")
        .unwrap();
    assert_eq!(f_acked.target_fact_write_request_id.as_deref(), Some(fact_req));
    assert_eq!(f_acked.acknowledged_by.as_deref(), Some("owner:alice-example"));

    let _ = std::fs::remove_dir_all(&dir);
}

/// STORE_FORMAT_VERSION = 2 fail-closed fence against >2 (v3) and v1/v2 reader mismatch.
#[test]
fn store_format_v2_fail_closed_fence_rejects_v3_and_v1_reader_mismatch() {
    let pid = std::process::id();
    let v2_dir = std::env::temp_dir().join(format!("gbrain_g4_fence_v2_{pid}"));
    let v3_dir = std::env::temp_dir().join(format!("gbrain_g4_fence_v3_{pid}"));
    let _ = std::fs::remove_dir_all(&v2_dir);
    let _ = std::fs::remove_dir_all(&v3_dir);

    {
        let eng = IntegratedEngine::open_or_create(&v2_dir, EngineOpenConfig::default()).unwrap();
        eng.put_page(PutPageInput {
            dense_slot: Some(0),
            page_id: Some(1),
            source_id: "default".into(),
            slug: "fence-doc".into(),
            title: "Fence Doc".into(),
            page_type: "note".into(),
            body: "format fence check".into(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![(1, 0, EMB_READY, "format fence check".into(), None)],
            edge_deltas: vec![],
            request_id: None,
        })
        .unwrap();
        eng.compact_and_checkpoint(false).unwrap();
    }

    let v2_fmt_before = std::fs::read(v2_dir.join("format.meta")).unwrap();
    // v1 reader opening v2 store MUST fail closed and leave format.meta untouched!
    let v1_on_v2 = verify_v1_store(&v2_dir).unwrap_err().to_string();
    assert!(v1_on_v2.contains("unsupported_format_version"), "got: {v1_on_v2}");
    assert_eq!(std::fs::read(v2_dir.join("format.meta")).unwrap(), v2_fmt_before);

    // Unsupported future format version v3 (both V2-magic+ver3 and V3-magic+ver3) MUST fail closed!
    std::fs::create_dir_all(&v3_dir).unwrap();
    let v3_meta = StoreFormatV2Meta {
        format_version: 3,
        segment_manifest_version: SEGMENT_MANIFEST_VERSION,
        store_uuid: [0x99; 16],
        created_at_us: 1000,
        upgraded_from_v1_at_us: 0,
        withdrawal_backfill_completed: true,
    };
    let v3_bytes = v3_meta.encode();
    std::fs::write(v3_dir.join("format.meta"), v3_bytes).unwrap();
    let err_v3 = match IntegratedEngine::open_or_create(&v3_dir, EngineOpenConfig::default()) {
        Ok(_) => panic!("v2 reader must reject format_version=3"),
        Err(e) => e.to_string(),
    };
    assert!(err_v3.contains("unsupported_format_version"), "got: {err_v3}");
    assert_eq!(std::fs::read(v3_dir.join("format.meta")).unwrap(), v3_bytes);
    assert!(verify_v1_store(&v3_dir).is_err(), "v1 reader must reject format_version=3");

    // V3 magic bytes also return UnsupportedVersion
    let mut v3_magic_bytes = v3_bytes;
    v3_magic_bytes[19] = b'3';
    assert!(matches!(
        StoreFormatV2Meta::decode(&v3_magic_bytes),
        Err(ContractError::UnsupportedVersion { found: 3, expected: STORE_FORMAT_VERSION })
    ));
    assert!(matches!(
        StoreFormatV1Meta::decode(&v3_magic_bytes),
        Err(ContractError::UnsupportedVersion { found: 3, expected: STORE_FORMAT_VERSION_V1 })
    ));

    let _ = std::fs::remove_dir_all(&v2_dir);
    let _ = std::fs::remove_dir_all(&v3_dir);
}

/// Pure-safe atomic downgrade --to-v1: RPO=0 across pages/chunks/links/ACLs/facts/withdrawals/deletions/purges,
/// fail-closed on unsupported v2-only features unless opted-in, and real OS SIGKILL recovery!
#[test]
fn downgrade_to_v1_atomic_rpo_zero_unsupported_v2_refusal_and_sigkill_recovery() {
    let pid = std::process::id();
    let work = std::env::temp_dir().join(format!("gbrain_g4_downgrade_{pid}"));
    let _ = std::fs::remove_dir_all(&work);
    std::fs::create_dir_all(&work).unwrap();

    let v2_compat = work.join("v2_compat");
    let v1_out = work.join("v1_out");
    let (_, vec_b0) = make_unit_fp16_vector(101);
    let (_, vec_b1) = make_unit_fp16_vector(202);

    {
        let eng = IntegratedEngine::open_or_create(&v2_compat, EngineOpenConfig::default()).unwrap();
        let mut alice = BTreeSet::new();
        alice.insert("member:alice-example".to_string());
        eng.update_policy(
            7,
            AclPolicyRule {
                acl_ref: 7,
                is_public_world: false,
                allowed_principals: alice,
            },
            vec![],
        )
        .unwrap();
        eng.grant_principal("member:alice-example", 7).unwrap();

        eng.put_page(PutPageInput {
            dense_slot: Some(0),
            page_id: Some(1),
            source_id: "default".into(),
            slug: "docs/public-0".into(),
            title: "Public Zero".into(),
            page_type: "note".into(),
            body: "alpha public content for downgrade".into(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![(1, 0, EMB_READY, "alpha public content for downgrade".into(), Some(vec_b0))],
            edge_deltas: vec![PackedEdgeDelta {
                src_slot: 0,
                dst_slot: 1,
                kind: LinkKind::WikiLink,
                op: EdgeDeltaOp::Add,
            }],
            request_id: None,
        })
        .unwrap();
        eng.put_page(PutPageInput {
            dense_slot: Some(1),
            page_id: Some(2),
            source_id: "default".into(),
            slug: "docs/private-1".into(),
            title: "Private One".into(),
            page_type: "note".into(),
            body: "private alice content".into(),
            acl_ref: 7,
            is_public_world: false,
            member_owner_id: Some("member:alice-example".into()),
            chunks: vec![(2, 0, EMB_READY, "private alice content".into(), Some(vec_b1.clone()))],
            edge_deltas: vec![],
            request_id: None,
        })
        .unwrap();
        eng.put_page(PutPageInput {
            dense_slot: Some(2),
            page_id: Some(3),
            source_id: "default".into(),
            slug: "docs/soft-del-2".into(),
            title: "Soft Del".into(),
            page_type: "note".into(),
            body: "soft deleted page".into(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![(3, 0, EMB_READY, "soft deleted page".into(), None)],
            edge_deltas: vec![],
            request_id: None,
        })
        .unwrap();
        eng.delete_page(2, None).unwrap();
        eng.facts.insert_fact(1, "default", Some("docs/public-0".into()), Some("docs/public-0".into()), Some(0), "surviving claim alpha", 0, 0);
        eng.facts.insert_fact(2, "default", Some("docs/public-0".into()), Some("docs/public-0".into()), Some(0), "withdrawn claim beta", 0, 0);
        eng.retract_fact("default", Some("docs/public-0".into()), "withdrawn claim beta", false, None)
            .unwrap();
        eng.compact_and_checkpoint(false).unwrap();

        // Add one UNCHECKPOINTED WAL-tail page to prove downgrade drains WAL with RPO=0!
        eng.put_page(PutPageInput {
            dense_slot: Some(3),
            page_id: Some(4),
            source_id: "default".into(),
            slug: "docs/wal-tail-3".into(),
            title: "Wal Tail Three".into(),
            page_type: "note".into(),
            body: "uncheckpointed tail must survive downgrade".into(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![(4, 0, EMB_READY, "uncheckpointed tail must survive downgrade".into(), Some(vec_b1))],
            edge_deltas: vec![PackedEdgeDelta {
                src_slot: 3,
                dst_slot: 0,
                kind: LinkKind::Mention,
                op: EdgeDeltaOp::Add,
            }],
            request_id: None,
        })
        .unwrap();
    }

    // 1. Atomic downgrade of v1-compatible v2 store -> RPO=0!
    let rec = downgrade_store_to_v1(&v2_compat, &v1_out, &DowngradeOptions::default()).unwrap();
    assert!(rec.ok);
    assert_eq!(rec.target_format_version, STORE_FORMAT_VERSION_V1);
    assert_eq!(rec.live_pages, 3); // slots 0, 1, 3 (including uncheckpointed WAL tail!)
    assert_eq!(rec.deleted_pages, 1); // slot 2
    assert_eq!(rec.fact_count, 2);
    assert_eq!(rec.withdrawal_count, 1);
    assert!(rec.acl_policy_count >= 1);
    assert!(rec.acl_grant_count >= 1);
    assert!(rec.wal_segments_removed >= 1);
    assert!(rec.fsync_ledger.all_pre_rename_fsyncs_completed);
    assert!(rec.fsync_ledger.parent_dir_fsynced);
    assert!(rec.rpo_zero_verified);
    assert!(rec.v2_reader_rejects_v1_output);

    // Refuses overwriting existing target directory
    assert!(downgrade_store_to_v1(&v2_compat, &v1_out, &DowngradeOptions::default()).is_err());

    // Source v2 store MUST still open cleanly as v2 (untouched!)
    let src_reopen = IntegratedEngine::open_or_create(&v2_compat, EngineOpenConfig::default()).unwrap();
    assert!(src_reopen.get_page("docs/wal-tail-3", None).unwrap().is_some());
    drop(src_reopen);

    // 2. Unsupported v2-only features (Supersedes edge + V355Mutation) MUST fail closed by default!
    let v2_only = work.join("v2_only");
    let v1_refused = work.join("v1_refused");
    let v1_opted_in = work.join("v1_opted_in");
    {
        let eng = IntegratedEngine::open_or_create(&v2_only, EngineOpenConfig::default()).unwrap();
        eng.put_page(PutPageInput {
            dense_slot: Some(0),
            page_id: Some(1),
            source_id: "default".into(),
            slug: "sup-a".into(),
            title: "Sup A".into(),
            page_type: "note".into(),
            body: "a".into(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![(1, 0, EMB_READY, "a".into(), None)],
            edge_deltas: vec![PackedEdgeDelta {
                src_slot: 0,
                dst_slot: 1,
                kind: LinkKind::Supersedes,
                op: EdgeDeltaOp::Add,
            }],
            request_id: None,
        })
        .unwrap();
        eng.apply_v355_op(
            V355MutationOp::UpsertPage {
                page: sample_v355_page("v355-only", 0, "66666666-6666-4666-8666-666666666601", "agent_written"),
                expected_revision: None,
                entity_identity: None,
                aliases: vec![],
                persistence_request: None,
                persistence_effects: vec![],
            },
            None,
        )
        .unwrap();
    }
    let err_v2_only = downgrade_store_to_v1(&v2_only, &v1_refused, &DowngradeOptions::default())
        .unwrap_err()
        .to_string();
    assert!(
        err_v2_only.contains("unsupported_v2_only_state"),
        "expected unsupported_v2_only_state refusal, got: {err_v2_only}"
    );
    assert!(!v1_refused.exists(), "refused downgrade must leave zero target directory");

    // Explicit opt-in --allow-drop-v2-only succeeds cleanly and reports dropped features
    let rec_opt = downgrade_store_to_v1(
        &v2_only,
        &v1_opted_in,
        &DowngradeOptions {
            allow_drop_v2_only: true,
            verify_after_downgrade: true,
        },
    )
    .unwrap();
    assert!(rec_opt.ok);
    assert_eq!(rec_opt.v2_only_features_dropped.supersedes_edges, 1);
    assert!(rec_opt.v2_only_features_dropped.has_v355_state);
    assert!(!v1_opted_in.join("v355_state.json").exists());

    // 3. Real OS SIGKILL mid-downgrade (mid_stage & pre_rename) leaves ZERO partial live target + clean retry!
    let bin = env!("CARGO_BIN_EXE_gbrain-stage1");
    let v1_sigkill = work.join("v1_sigkill");
    for stage in ["mid_stage", "pre_rename"] {
        let mut child = Command::new(bin)
            .args([
                "downgrade",
                "--to-v1",
                "--db",
                v2_compat.to_str().unwrap(),
                "--out",
                v1_sigkill.to_str().unwrap(),
            ])
            .env("GBRAIN_DOWNGRADE_FAILPOINT", stage)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn downgrade failpoint");
        let stdout = child.stdout.take().unwrap();
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        reader.read_line(&mut line).expect("read failpoint line");
        assert!(
            line.contains(&format!("DOWNGRADE_FAILPOINT_READY:{stage}")),
            "unexpected failpoint stdout: {line}"
        );
        child.kill().expect("SIGKILL downgrade child");
        let _ = child.wait();
        assert!(
            !v1_sigkill.exists(),
            "SIGKILL at {stage} left partial live target directory!"
        );
    }

    // Clean retry must clean stale staging dirs and succeed with RPO=0!
    let retry = Command::new(bin)
        .args([
            "downgrade",
            "--to-v1",
            "--db",
            v2_compat.to_str().unwrap(),
            "--out",
            v1_sigkill.to_str().unwrap(),
        ])
        .output()
        .expect("retry downgrade");
    assert!(
        retry.status.success(),
        "clean retry failed: {}",
        String::from_utf8_lossy(&retry.stderr)
    );
    let retry_json: serde_json::Value = serde_json::from_slice(&retry.stdout).unwrap();
    assert_eq!(retry_json["ok"], serde_json::json!(true));
    // Run 2 cleaned Run 1's staging dir; clean retry cleaned Run 2's staging dir -> 0 staging dirs left!
    assert!(retry_json["stale_staging_cleaned"].as_u64().unwrap() >= 1);
    let leftover_staging = std::fs::read_dir(&work)
        .unwrap()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().contains(".downgrade-staging."))
        .count();
    assert_eq!(leftover_staging, 0, "stale staging dirs must be cleaned up on retry");
    assert_eq!(retry_json["live_pages"], serde_json::json!(3));
    assert_eq!(retry_json["target_format_version"], serde_json::json!(1));

    // CLI verify-v1 succeeds on downgraded v1 store, fails closed on v2 store!
    let v1_ok = Command::new(bin)
        .args(["verify-v1", "--db", v1_sigkill.to_str().unwrap()])
        .output()
        .unwrap();
    assert!(v1_ok.status.success());
    let v1_on_v2_cli = Command::new(bin)
        .args(["verify-v1", "--db", v2_compat.to_str().unwrap()])
        .output()
        .unwrap();
    assert!(!v1_on_v2_cli.status.success());

    let _ = std::fs::remove_dir_all(&work);
}

#[cfg(target_os = "linux")]
#[test]
fn downgrade_to_v1_strace_proves_every_file_and_dir_fsynced_before_rename() {
    let strace_check = Command::new("strace").arg("--version").output();
    assert!(
        strace_check.as_ref().is_ok_and(|o| o.status.success()),
        "strace must be installed on Linux for Gate 4 downgrade durability proof"
    );

    let pid = std::process::id();
    let work = std::env::temp_dir().join(format!("gbrain_g4_downgrade_strace_{pid}"));
    let _ = std::fs::remove_dir_all(&work);
    std::fs::create_dir_all(&work).unwrap();

    let v2_dir = work.join("src_v2");
    let v1_dir = work.join("target_v1");
    let trace_file = work.join("downgrade.strace");
    let (_, vb) = make_unit_fp16_vector(77);

    {
        let eng = IntegratedEngine::open_or_create(&v2_dir, EngineOpenConfig::default()).unwrap();
        eng.put_page(PutPageInput {
            dense_slot: Some(0),
            page_id: Some(1),
            source_id: "default".into(),
            slug: "strace/doc-0".into(),
            title: "Strace Doc Zero".into(),
            page_type: "note".into(),
            body: "strace downgrade durability verification body".into(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![(1, 0, EMB_READY, "strace downgrade durability verification body".into(), Some(vb))],
            edge_deltas: vec![PackedEdgeDelta {
                src_slot: 0,
                dst_slot: 0,
                kind: LinkKind::WikiLink,
                op: EdgeDeltaOp::Add,
            }],
            request_id: None,
        })
        .unwrap();
        eng.compact_and_checkpoint(false).unwrap();
    }

    let bin = env!("CARGO_BIN_EXE_gbrain-stage1");
    let out = Command::new("strace")
        .args([
            "-f",
            "-y",
            "-e",
            "trace=fsync,fdatasync,rename,renameat,renameat2",
            "-o",
            trace_file.to_str().unwrap(),
            bin,
            "downgrade",
            "--to-v1",
            "--db",
            v2_dir.to_str().unwrap(),
            "--out",
            v1_dir.to_str().unwrap(),
            "--no-verify",
        ])
        .output()
        .expect("run strace on gbrain-stage1 downgrade --to-v1");
    assert!(
        out.status.success(),
        "strace downgrade failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );

    let trace = std::fs::read_to_string(&trace_file).unwrap();
    let lines: Vec<&str> = trace.lines().collect();

    let v1_dir_quoted = format!("\"{}\"", v1_dir.to_str().unwrap());
    let rename_idx = lines
        .iter()
        .rposition(|l| {
            (l.contains("rename(") || l.contains("renameat(") || l.contains("renameat2("))
                && l.contains("target_v1.downgrade-staging.")
                && l.contains(&v1_dir_quoted)
        })
        .expect("strace MUST record atomic rename from staging dir to target_v1");

    let mut pre_rename_fsync_paths = Vec::new();
    for line in &lines[..rename_idx] {
        if line.contains("fsync(")
            && let Some(start) = line.find('<')
            && let Some(end) = line[start + 1..].find('>')
        {
            pre_rename_fsync_paths.push(line[start + 1..start + 1 + end].to_string());
        }
    }

    let mut expected_rel_files = Vec::new();
    let mut expected_rel_dirs = Vec::new();
    fn collect_rel(base: &std::path::Path, cur: &std::path::Path, files: &mut Vec<String>, dirs: &mut Vec<String>) {
        for entry in std::fs::read_dir(cur).unwrap() {
            let p = entry.unwrap().path();
            let rel = p.strip_prefix(base).unwrap().to_string_lossy().into_owned();
            if p.is_dir() {
                dirs.push(rel);
                collect_rel(base, &p, files, dirs);
            } else {
                files.push(rel);
            }
        }
    }
    collect_rel(&v1_dir, &v1_dir, &mut expected_rel_files, &mut expected_rel_dirs);
    assert!(!expected_rel_files.is_empty());

    for rel in &expected_rel_files {
        let suffix = format!("/{rel}");
        assert!(
            pre_rename_fsync_paths
                .iter()
                .any(|p| p.contains("target_v1.downgrade-staging.") && p.ends_with(&suffix)),
            "Gate 4 downgrade durability violation: file {rel} was NOT fsync()ed before atomic rename! paths={pre_rename_fsync_paths:?}"
        );
    }
    for rel in &expected_rel_dirs {
        let suffix = format!("/{rel}");
        assert!(
            pre_rename_fsync_paths
                .iter()
                .any(|p| p.contains("target_v1.downgrade-staging.") && p.ends_with(&suffix)),
            "Gate 4 downgrade durability violation: subdir {rel} was NOT fsync()ed before atomic rename!"
        );
    }
    assert!(
        pre_rename_fsync_paths.iter().any(|p| {
            p.split('/')
                .next_back()
                .is_some_and(|n| n.starts_with("target_v1.downgrade-staging."))
        }),
        "Gate 4 downgrade durability violation: staging root dir was NOT fsync()ed before rename!"
    );

    let work_str = work.to_str().unwrap();
    let parent_fsync_after = lines[rename_idx + 1..]
        .iter()
        .any(|l| l.contains("fsync(") && l.contains(&format!("<{work_str}>")));
    assert!(
        parent_fsync_after,
        "Gate 4 downgrade durability violation: target parent dir {work_str} was NOT fsync()ed AFTER atomic rename!"
    );

    // Clean verify-v1 passes on strace-downgraded v1 output
    let rep = verify_v1_store(&v1_dir).unwrap();
    assert!(rep.ok && rep.format_version == STORE_FORMAT_VERSION_V1 && rep.live_pages == 1);

    let _ = std::fs::remove_dir_all(&work);
}
