#![forbid(unsafe_code)]
//! Permanent regression tests for all verified Pass 3 /gstack-ship review fixes
//! (specialist-batched#1..#18, targeted#1..#2, red-team#v1..#v9).

use gbrain_bm25::segment::decode_varint;
use gbrain_contract::{crc32c, EdgeDeltaOp, LinkKind, Lsn, PackedEdgeDelta, WalOp};
use gbrain_meta_graph::{
    AclPolicyRule, DemandRoaringIndex, EMB_READY, FactRecord, FactStore, FactVectorState,
    PackedCsrGraph,
};
use gbrain_stage1::backup::{
    backup_store_encrypted, classify_store_file, restore_store_encrypted, BackupKey,
    BackupOptions, FileRole, RestoreOptions,
};
use gbrain_stage1::engine::{EngineOpenConfig, IntegratedEngine, PutPageInput};
use gbrain_stage1::uds::{FairUdsServer, UdsRequest, UdsResponse, UdsServerConfig};
use gbrain_stage1::v355_state::{
    v355_fact_hash, V355AccessMember, V355AccessRule, V355EntityIdentity, V355FactPurge,
    V355FactRecord, V355FactWithdrawal, V355MutationOp, V355PageAlias, V355PageRecord,
    V355PageVersion, V355PersistenceEffect, V355PersistenceRequest, V355WriteGateHold,
    V355WriteGateReceipt,
};
use gbrain_vector::ivfpq::PartitionedIvfPqIndex;
use gbrain_wal::WalError;
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

static SEQ: AtomicU64 = AtomicU64::new(1);

fn temp_dir(tag: &str) -> PathBuf {
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let p = std::env::temp_dir().join(format!("gb_p3_{tag}_{}_{n}", std::process::id()));
    let _ = std::fs::remove_dir_all(&p);
    std::fs::create_dir_all(&p).unwrap();
    p
}

fn short_uds_path(tag: &str) -> PathBuf {
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    PathBuf::from(format!("/tmp/gbp3_{tag}_{}_{n}.sock", std::process::id()))
}

fn sha256_hex_str(s: &str) -> String {
    let mut h = Sha256::new();
    h.update(s.as_bytes());
    let d: [u8; 32] = h.finalize().into();
    d.iter().map(|b| format!("{b:02x}")).collect()
}

fn mk_put(
    slot: Option<u32>,
    slug: &str,
    body: &str,
    acl_ref: u32,
    is_public_world: bool,
) -> PutPageInput {
    PutPageInput {
        dense_slot: slot,
        page_id: None,
        source_id: "default".into(),
        slug: slug.into(),
        title: slug.into(),
        page_type: "note".into(),
        body: body.into(),
        acl_ref,
        is_public_world,
        member_owner_id: None,
        chunks: vec![(0, 0, EMB_READY, body.into(), None)],
        edge_deltas: vec![],
        request_id: None,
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
        write_origin: Some("test".into()),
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
            write_origin: Some("test".into()),
            snapshot_at: "2026-12-21T00:00:00Z".into(),
            change_reason: None,
            lsn: 0,
        }],
        created_lsn: 0,
        updated_lsn: 0,
        deleted_lsn: None,
        request_id: None,
    }
}

fn mk_v355_fact(
    entity_slug: Option<&str>,
    source_markdown_slug: Option<&str>,
    fact: &str,
    write_request_id: Option<&str>,
) -> V355FactRecord {
    V355FactRecord {
        source_id: "default".into(),
        entity_slug: entity_slug.map(String::from),
        source_markdown_slug: source_markdown_slug.map(String::from),
        fact: fact.into(),
        kind: "claim".into(),
        visibility: "shared".into(),
        notability: "normal".into(),
        context: None,
        source: "test".into(),
        confidence: 1.0,
        trust_tier: "trusted".into(),
        write_origin: None,
        write_request_id: write_request_id.map(String::from),
        write_principal_kind: None,
        write_principal_id: None,
        attributed_to: None,
        fact_hash: String::new(),
        lsn: 0,
    }
}

fn uds_call(sock: &std::path::Path, req: &UdsRequest) -> UdsResponse {
    let mut stream = UnixStream::connect(sock).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    let mut raw = serde_json::to_vec(req).unwrap();
    raw.push(b'\n');
    stream.write_all(&raw).unwrap();
    let mut line = String::new();
    BufReader::new(stream).read_line(&mut line).unwrap();
    serde_json::from_str(&line).unwrap()
}

/// Covers p3/specialist-batched#1..#8 & #12:
/// Full 3x5 V355WriteGateHold matrix (page|fact|take x released|dismissed|approved|rejected|dropped),
/// distinct kind keys, immutable settled rows, rejection of same-status overwrites & intra-batch locks.
#[test]
fn p3_write_gate_hold_full_3x5_state_matrix_and_intra_batch_locks() {
    let dir = temp_dir("wg_hold_3x5");
    let eng = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();

    eng.apply_v355_op(
        V355MutationOp::UpsertPage {
            page: mk_v355_page("shared-doc", "untouched page body", true, vec![]),
            expected_revision: None,
            entity_identity: None,
            aliases: vec![],
            persistence_request: None,
            persistence_effects: vec![],
        },
        None,
    )
    .unwrap();

    let mk_hold = |kind: &str, slug: &str, fp: &str, status: &str, tag: &str| V355WriteGateHold {
        source_id: "default".into(),
        kind: kind.into(),
        slug: slug.into(),
        target_slug: Some(slug.into()),
        fingerprint: fp.into(),
        detector_version: 1,
        status: status.into(),
        tier: "untrusted".into(),
        reason_families: vec!["pii".into()],
        reasons: vec!["r1".into()],
        detector_error: false,
        write_origin: None,
        seen_count: 1,
        request_id: None,
        payload: serde_json::json!({ "tag": tag, "kind": kind }),
        lsn: 0,
    };

    // 1. Distinct kinds (page, fact, take) with identical (source_id, slug, fingerprint, detector_version)
    //    MUST NOT collide!
    for kind in ["page", "fact", "take"] {
        eng.apply_v355_op(
            V355MutationOp::RecordWriteGate {
                receipts: vec![],
                holds: vec![mk_hold(kind, "shared-doc", "fp-same", "held", kind)],
                persistence_request: None,
                persistence_effects: vec![],
            },
            None,
        )
        .unwrap();
    }
    for kind in ["page", "fact", "take"] {
        let h = eng
            .v355
            .get_write_gate_hold("default", kind, "shared-doc", "fp-same", 1)
            .expect("each kind must hold its own independent slot");
        assert_eq!(h.kind, kind);
        assert_eq!(h.status, "held");
        assert_eq!(h.payload["tag"], kind);
    }

    // 2. Exercise EVERY cell in (page | fact | take) x (released | dismissed | approved | rejected | dropped)
    let kinds = ["page", "fact", "take"];
    let terminals = ["released", "dismissed", "approved", "rejected", "dropped"];
    for kind in kinds {
        for term in terminals {
            let fp = format!("fp-{kind}-{term}");
            for _ in 0..2 {
                eng.apply_v355_op(
                    V355MutationOp::RecordWriteGate {
                        receipts: vec![],
                        holds: vec![mk_hold(kind, "shared-doc", &fp, "held", "orig-payload")],
                        persistence_request: None,
                        persistence_effects: vec![],
                    },
                    None,
                )
                .unwrap();
            }
            eng.apply_v355_op(
                V355MutationOp::RecordWriteGate {
                    receipts: vec![],
                    holds: vec![mk_hold(kind, "shared-doc", &fp, term, "orig-payload")],
                    persistence_request: None,
                    persistence_effects: vec![],
                },
                None,
            )
            .unwrap();

            let settled = eng
                .v355
                .get_write_gate_hold("default", kind, "shared-doc", &fp, 1)
                .expect("settled hold must persist");
            assert_eq!(settled.kind, kind);
            assert_eq!(settled.status, term);
            assert_eq!(settled.seen_count, 2);
            assert_eq!(settled.payload["tag"], "orig-payload");

            // Regression to held MUST fail
            assert!(
                eng.apply_v355_op(
                    V355MutationOp::RecordWriteGate {
                        receipts: vec![],
                        holds: vec![mk_hold(kind, "shared-doc", &fp, "held", "tampered")],
                        persistence_request: None,
                        persistence_effects: vec![],
                    },
                    None,
                )
                .is_err(),
                "({kind}, {term}) -> held regression MUST fail"
            );

            // Same-status overwrite with altered payload MUST fail!
            assert!(
                eng.apply_v355_op(
                    V355MutationOp::RecordWriteGate {
                        receipts: vec![],
                        holds: vec![mk_hold(kind, "shared-doc", &fp, term, "tampered-same-status")],
                        persistence_request: None,
                        persistence_effects: vec![],
                    },
                    None,
                )
                .is_err(),
                "({kind}, {term}) same-status overwrite MUST fail"
            );

            let after = eng
                .v355
                .get_write_gate_hold("default", kind, "shared-doc", &fp, 1)
                .unwrap();
            assert_eq!(after.payload["tag"], "orig-payload");
        }
    }

    // 3. Intra-batch terminal conflict ([released, held] and [dropped, dropped]) MUST fail!
    assert!(
        eng.apply_v355_op(
            V355MutationOp::RecordWriteGate {
                receipts: vec![],
                holds: vec![
                    mk_hold("take", "shared-doc", "fp-intra-1", "released", "a"),
                    mk_hold("take", "shared-doc", "fp-intra-1", "held", "b"),
                ],
                persistence_request: None,
                persistence_effects: vec![],
            },
            None,
        )
        .is_err()
    );
    assert!(
        eng.apply_v355_op(
            V355MutationOp::RecordWriteGate {
                receipts: vec![],
                holds: vec![
                    mk_hold("take", "shared-doc", "fp-intra-2", "dropped", "a"),
                    mk_hold("take", "shared-doc", "fp-intra-2", "dropped", "tampered"),
                ],
                persistence_request: None,
                persistence_effects: vec![],
            },
            None,
        )
        .is_err()
    );

    let p = eng.v355.get_page("default", "shared-doc").unwrap();
    assert_eq!(p.compiled_truth, "untouched page body");

    let _ = std::fs::remove_dir_all(&dir);
}

/// Covers p3/specialist-batched#9..#12:
/// Receipt target_table validation, intra-batch [quarantine, flag+ack] rejection,
/// unacked quarantine->flag row verification, and quarantine/flag -> allow downgrade rejection.
#[test]
fn p3_write_gate_receipt_table_intra_batch_and_downgrade_matrix() {
    let dir = temp_dir("wg_rcpt_p3");
    let eng = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();

    let mk_rcpt = |tbl: &str, id: &str, verdict: &str, ack: Option<&str>| V355WriteGateReceipt {
        target_table: tbl.into(),
        target_id: id.into(),
        target_slug: Some("doc-r".into()),
        target_fact_write_request_id: None,
        source_id: Some("default".into()),
        content_hash: "h-rcpt".into(),
        detector_version: 1,
        verdict: verdict.into(),
        tier: "untrusted".into(),
        reason_families: vec!["pii".into()],
        reasons: vec!["r1".into()],
        detector_error: false,
        request_id: None,
        acknowledged_at: ack.map(|_| "2026-12-21T00:00:00Z".into()),
        acknowledged_by: ack.map(String::from),
        acknowledged_revision: ack.map(|_| "rev-1".into()),
        lsn: 0,
    };

    assert!(
        eng.apply_v355_op(
            V355MutationOp::RecordWriteGate {
                receipts: vec![mk_rcpt("evil_table", "id-0", "flag", None)],
                holds: vec![],
                persistence_request: None,
                persistence_effects: vec![],
            },
            None,
        )
        .is_err()
    );
    for tbl in ["pages", "facts", "takes", "timeline_entries", "write_gate_holds"] {
        eng.apply_v355_op(
            V355MutationOp::RecordWriteGate {
                receipts: vec![mk_rcpt(tbl, &format!("id-{tbl}"), "flag", None)],
                holds: vec![],
                persistence_request: None,
                persistence_effects: vec![],
            },
            None,
        )
        .unwrap();
    }

    // Intra-batch [quarantine, flag+ack] MUST be rejected!
    assert!(
        eng.apply_v355_op(
            V355MutationOp::RecordWriteGate {
                receipts: vec![
                    mk_rcpt("pages", "intra-q", "quarantine", None),
                    mk_rcpt("pages", "intra-q", "flag", Some("reviewer:r1")),
                ],
                holds: vec![],
                persistence_request: None,
                persistence_effects: vec![],
            },
            None,
        )
        .is_err()
    );
    assert!(
        eng.v355
            .get_write_gate_receipt("pages", "intra-q", "h-rcpt", 1)
            .is_none()
    );

    // Record quarantine -> direct quarantine->allow MUST fail; unacked quarantine->flag succeeds cleanly
    eng.apply_v355_op(
        V355MutationOp::RecordWriteGate {
            receipts: vec![mk_rcpt("pages", "doc-q", "quarantine", None)],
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
                receipts: vec![mk_rcpt("pages", "doc-q", "allow", None)],
                holds: vec![],
                persistence_request: None,
                persistence_effects: vec![],
            },
            None,
        )
        .is_err(),
        "direct quarantine -> allow MUST be rejected"
    );
    eng.apply_v355_op(
        V355MutationOp::RecordWriteGate {
            receipts: vec![mk_rcpt("pages", "doc-q", "flag", None)],
            holds: vec![],
            persistence_request: None,
            persistence_effects: vec![],
        },
        None,
    )
    .unwrap();
    let downgraded = eng
        .v355
        .get_write_gate_receipt("pages", "doc-q", "h-rcpt", 1)
        .unwrap();
    assert_eq!(downgraded.verdict, "flag");
    assert!(downgraded.acknowledged_at.is_none());
    assert!(downgraded.acknowledged_by.is_none());
    assert!(downgraded.acknowledged_revision.is_none());

    // Direct flag -> allow MUST be rejected
    assert!(
        eng.apply_v355_op(
            V355MutationOp::RecordWriteGate {
                receipts: vec![mk_rcpt("pages", "doc-q", "allow", None)],
                holds: vec![],
                persistence_request: None,
                persistence_effects: vec![],
            },
            None,
        )
        .is_err(),
        "direct flag -> allow MUST be rejected"
    );
    let still_flag = eng
        .v355
        .get_write_gate_receipt("pages", "doc-q", "h-rcpt", 1)
        .unwrap();
    assert_eq!(still_flag.verdict, "flag");

    let _ = std::fs::remove_dir_all(&dir);
}

/// Covers p3/specialist-batched#13..#15:
/// Non-admin caller fail-closed registry, group:* rejection, persistence/entity/alias injection blocks,
/// existing-page ACL immutability, new-page self-only readable_by, and RenameMergePage rule escalation block.
#[test]
fn p3_v355_non_admin_caller_isolation_acl_and_registry_fail_closed() {
    let dir = temp_dir("v355_authz_p3");
    let eng = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();

    for (id, groups) in [
        ("alice-example", vec!["group:eng"]),
        ("bob-example", vec!["group:all"]),
        ("carol-example", vec!["group:public-team"]),
    ] {
        eng.apply_v355_op(
            V355MutationOp::UpsertMember {
                member: V355AccessMember {
                    id: id.into(),
                    display_name: Some(id.into()),
                    email: None,
                    kind: "member".into(),
                    labelled_only: false,
                    groups: groups.into_iter().map(String::from).collect(),
                    disabled_at: None,
                    tombstoned_at: None,
                    lsn: 0,
                },
            },
            None,
        )
        .unwrap();
    }

    eng.apply_v355_op(
        V355MutationOp::UpsertAccessRule {
            rule: V355AccessRule {
                source_id: "default".into(),
                rule_id: "rule-shared".into(),
                prefix: "shared/".into(),
                readable_by: vec!["member:carol-example".into(), "member:bob-example".into()],
                revision: 1,
                created_by: Some("admin:root".into()),
                covers_derived: true,
                lsn: 0,
            },
        },
        None,
    )
    .unwrap();

    let conf = mk_v355_page(
        "private/deal",
        "confidential terms",
        false,
        vec!["member:alice-example", "member:bob-example"],
    );
    eng.apply_v355_op(
        V355MutationOp::UpsertPage {
            page: conf.clone(),
            expected_revision: None,
            entity_identity: None,
            aliases: vec![],
            persistence_request: None,
            persistence_effects: vec![],
        },
        None,
    )
    .unwrap();

    // Unknown caller not in access_members fails closed; raw group:* caller fails closed
    assert!(!eng.v355.can_caller_read_page("member:removed-ghost", &conf));
    assert!(!eng.v355.can_caller_read_page("group:eng", &conf));

    // Non-admin bob CANNOT add group:all or drop co-owner alice on existing page
    let mut widened = conf.clone();
    widened.readable_by = vec![
        "member:alice-example".into(),
        "member:bob-example".into(),
        "group:all".into(),
    ];
    assert!(
        eng.apply_v355_op_for_caller(
            Some("member:bob-example"),
            V355MutationOp::UpsertPage {
                page: widened,
                expected_revision: None,
                entity_identity: None,
                aliases: vec![],
                persistence_request: None,
                persistence_effects: vec![],
            },
            None,
        )
        .is_err()
    );
    let mut dropped_coowner = conf.clone();
    dropped_coowner.readable_by = vec!["member:bob-example".into()];
    assert!(
        eng.apply_v355_op_for_caller(
            Some("member:bob-example"),
            V355MutationOp::UpsertPage {
                page: dropped_coowner,
                expected_revision: None,
                entity_identity: None,
                aliases: vec![],
                persistence_request: None,
                persistence_effects: vec![],
            },
            None,
        )
        .is_err()
    );

    // Non-admin bob CANNOT inject persistence_request/effects, cross-page entity_identity, or cross-page alias
    assert!(
        eng.apply_v355_op_for_caller(
            Some("member:bob-example"),
            V355MutationOp::UpsertPage {
                page: conf.clone(),
                expected_revision: None,
                entity_identity: Some(V355EntityIdentity {
                    entity_id: "hijack".into(),
                    source_id: "default".into(),
                    slug: "alice/secret".into(),
                    confidence: 1.0,
                    established_by: "bob".into(),
                    canonical: true,
                    lsn: 0,
                }),
                aliases: vec![],
                persistence_request: None,
                persistence_effects: vec![],
            },
            None,
        )
        .is_err()
    );
    assert!(
        eng.apply_v355_op_for_caller(
            Some("member:bob-example"),
            V355MutationOp::UpsertPage {
                page: conf.clone(),
                expected_revision: None,
                entity_identity: None,
                aliases: vec![V355PageAlias {
                    source_id: "default".into(),
                    slug: "alice/secret".into(),
                    alias_text: Some("x".into()),
                    alias_norm: "x".into(),
                    origin: "manual".into(),
                    case_sensitive: false,
                    lsn: 0,
                }],
                persistence_request: None,
                persistence_effects: vec![],
            },
            None,
        )
        .is_err()
    );
    assert!(
        eng.apply_v355_op_for_caller(
            Some("member:bob-example"),
            V355MutationOp::UpsertPage {
                page: conf.clone(),
                expected_revision: None,
                entity_identity: None,
                aliases: vec![],
                persistence_request: Some(V355PersistenceRequest {
                    id: "forged-pr".into(),
                    principal_kind: "admin".into(),
                    principal_id: "root".into(),
                    request_id: "forged-req".into(),
                    operation: "put".into(),
                    source_id: "default".into(),
                    source_incarnation: "inc-1".into(),
                    slug: "private/deal".into(),
                    digest: "d".into(),
                    intent: None,
                    authority: serde_json::json!({}),
                    state: "committed".into(),
                    outcome: None,
                    error_code: None,
                    error_message: None,
                    target_kind: "page".into(),
                    client_request_id: None,
                    lsn: 0,
                }),
                persistence_effects: vec![V355PersistenceEffect {
                    request_id: "forged-req".into(),
                    kind: "forged".into(),
                    revision: None,
                    data: serde_json::json!({}),
                    state: "done".into(),
                    source_id: Some("default".into()),
                    source_incarnation: None,
                    outcome: None,
                    lsn: 0,
                }],
            },
            None,
        )
        .is_err()
    );

    // New page by bob with group:all in readable_by MUST fail; strictly self succeeds!
    assert!(
        eng.apply_v355_op_for_caller(
            Some("member:bob-example"),
            V355MutationOp::UpsertPage {
                page: mk_v355_page("bob/new-group", "hi", false, vec!["group:all"]),
                expected_revision: None,
                entity_identity: None,
                aliases: vec![],
                persistence_request: None,
                persistence_effects: vec![],
            },
            None,
        )
        .is_err()
    );
    eng.apply_v355_op_for_caller(
        Some("member:bob-example"),
        V355MutationOp::UpsertPage {
            page: mk_v355_page("bob/own-doc", "hi self", false, vec!["member:bob-example"]),
            expected_revision: None,
            entity_identity: None,
            aliases: vec![],
            persistence_request: None,
            persistence_effects: vec![],
        },
        None,
    )
    .unwrap();

    // RenameMergePage under broader access_rule prefix (shared/deal grants carol-example!) MUST fail!
    assert!(
        eng.apply_v355_op_for_caller(
            Some("member:bob-example"),
            V355MutationOp::RenameMergePage {
                source_id: "default".into(),
                old_slug: "private/deal".into(),
                new_slug: "shared/deal".into(),
                entity_id: "e-1".into(),
                title: "Deal".into(),
                compiled_truth: "confidential terms".into(),
                timeline: String::new(),
                frontmatter: serde_json::json!({}),
                content_hash: sha256_hex_str("confidential terms"),
                knowledge_revision: "rev-2".into(),
                trust_tier: "trusted".into(),
                write_origin: None,
                is_public_world: false,
                readable_by: vec!["member:alice-example".into(), "member:bob-example".into()],
                acl_ref: 0,
                new_dense_slot: 0,
                chunks: vec![],
                aliases: vec![],
                slug_alias_notes: None,
                snapshot_at: "2026-12-21T00:00:00Z".into(),
                expected_revision: None,
                persistence_request: None,
                persistence_effects: vec![],
            },
            None,
        )
        .is_err(),
        "RenameMergePage moving private page under broader access_rule MUST fail"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

/// Covers p3/specialist-batched#16 & p3/red-team#v5:
/// Split-field assert_fact bypass rejected on UDS + v355, public/read-only fact writes rejected,
/// and revoked members lose memory/members/<self> authority before and after checkpoint.
#[test]
fn p3_uds_split_field_fact_bypass_public_write_and_revoked_member_lock() {
    let dir = temp_dir("uds_fact_authz");
    let sock = short_uds_path("fact");
    let eng = Arc::new(IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap());

    eng.put_page(mk_put(Some(0), "public-readme", "public text", 0, true))
        .unwrap();
    let mut allowed = BTreeSet::new();
    allowed.insert("member:bob-example".to_string());
    eng.update_policy(
        11,
        AclPolicyRule {
            acl_ref: 11,
            is_public_world: false,
            allowed_principals: allowed,
        },
        vec![],
    )
    .unwrap();
    eng.put_page(mk_put(Some(1), "bob/notes", "bob private text", 11, false))
        .unwrap();

    let srv = FairUdsServer::start(Arc::clone(&eng), UdsServerConfig::default_at(&sock))
    .unwrap();

    let mk_req = |op: &str, caller: &str| UdsRequest {
        id: "r1".into(),
        client_id: "c1".into(),
        op: op.into(),
        caller_id: Some(caller.into()),
        source_name: Some("default".into()),
        ..Default::default()
    };

    // 1. Split-field bypass: slug=memory/members/bob-example, subject=memory/members/alice-example -> 403!
    let mut split = mk_req("assert_fact", "member:bob-example");
    split.slug = Some("memory/members/bob-example".into());
    split.subject = Some("memory/members/alice-example".into());
    split.claim_text = Some("spoofed claim on alice".into());
    assert_eq!(uds_call(&sock, &split).status, 403);

    // 1b. Same split-field bypass via v355_op AssertFact -> 403!
    let mut split_v355 = mk_req("v355_op", "member:bob-example");
    split_v355.v355_op = Some(
        serde_json::to_value(V355MutationOp::AssertFact {
            fact: mk_v355_fact(
                Some("memory/members/alice-example"),
                Some("memory/members/bob-example"),
                "spoofed v355 claim",
                None,
            ),
            persistence_request: None,
            persistence_effects: vec![],
        })
        .unwrap(),
    );
    assert_eq!(uds_call(&sock, &split_v355).status, 403);

    // 2. Non-admin writing or retracting fact on public/read-only page -> 403!
    let mut pub_write = mk_req("assert_fact", "member:bob-example");
    pub_write.subject = Some("public-readme".into());
    pub_write.claim_text = Some("vandalism on public page".into());
    assert_eq!(uds_call(&sock, &pub_write).status, 403);

    let mut pub_retract = mk_req("retract_fact", "member:bob-example");
    pub_retract.subject = Some("public-readme".into());
    pub_retract.claim_text = Some("legitimate public fact".into());
    assert_eq!(uds_call(&sock, &pub_retract).status, 403);

    // 3. Bob CAN assert fact on his explicitly owned private page & his own memory/members/bob-example
    let mut own_page = mk_req("assert_fact", "member:bob-example");
    own_page.subject = Some("bob/notes".into());
    own_page.claim_text = Some("bob own private fact".into());
    assert_eq!(uds_call(&sock, &own_page).status, 200);

    let mut own_mem = mk_req("assert_fact", "member:bob-example");
    own_mem.subject = Some("memory/members/bob-example".into());
    own_mem.claim_text = Some("bob personal preference".into());
    assert_eq!(uds_call(&sock, &own_mem).status, 200);

    // 4. Admin revokes member:bob-example -> IMMEDIATELY blocked on memory/members/bob-example!
    eng.revoke_grant("member:bob-example", None).unwrap();
    assert_eq!(uds_call(&sock, &own_mem).status, 403);
    let mut own_probe = mk_req("is_fact_withdrawn", "member:bob-example");
    own_probe.subject = Some("memory/members/bob-example".into());
    own_probe.claim_text = Some("bob personal preference".into());
    assert_eq!(uds_call(&sock, &own_probe).status, 403);

    // 5. Checkpoint clears wal_tail_mask -> revocation MUST persist and keep blocking!
    eng.compact_and_checkpoint(false).unwrap();
    assert_eq!(uds_call(&sock, &own_mem).status, 403);
    assert_eq!(uds_call(&sock, &own_probe).status, 403);

    srv.stop();
    let _ = std::fs::remove_file(&sock);
    let _ = std::fs::remove_dir_all(&dir);
}

/// Covers p3/red-team#v1 & p3/targeted#2:
/// Torn WAL tail > 4096 bytes is zeroed completely on recovery so subsequent writes + segment rotation
/// never brick reopen; read_only engine & WAL refuse every mutating/maintenance entrypoint.
#[test]
fn p3_wal_torn_tail_over_4k_zeroed_across_rotation_and_readonly_guards() {
    let dir = temp_dir("wal_torn_4k");
    let mut cfg = EngineOpenConfig::default();
    cfg.wal.segment_bytes = 256 * 1024;
    {
        let eng = IntegratedEngine::open_or_create(&dir, cfg.clone()).unwrap();
        eng.put_page(mk_put(Some(0), "doc-0", "committed anchor", 0, true))
            .unwrap();
        drop(eng);
    }

    // Corrupt 24 KiB (> 4096 bytes!) at the first zero offset of wal-00000000000000000001.log
    let seg1 = dir.join("wal").join("wal-00000000000000000001.log");
    let mut raw = std::fs::read(&seg1).unwrap();
    let tail_off = raw
        .iter()
        .rposition(|&b| b != 0)
        .map(|i| (i + 1).div_ceil(4096) * 4096)
        .unwrap_or(4096);
    assert!(tail_off + 24 * 1024 < raw.len());
    for b in &mut raw[tail_off..tail_off + 24 * 1024] {
        *b = 0xAB;
    }
    std::fs::write(&seg1, &raw).unwrap();

    // Reopen RW -> must zero the FULL tail past tail_off, then write enough pages to rotate to seg 2!
    {
        let eng = IntegratedEngine::open_or_create(&dir, cfg.clone()).unwrap();
        let big_body = "x".repeat(40 * 1024);
        for i in 1..=10_u32 {
            eng.put_page(mk_put(Some(i), &format!("rot-{i}"), &big_body, 0, true))
                .unwrap();
        }
        assert!(
            dir.join("wal")
                .join("wal-00000000000000000002.log")
                .exists(),
            "WAL must have rotated past sealed seg 1"
        );
    }

    // Reopen RO after seg 1 is sealed -> MUST succeed cleanly (no CorruptHeader!)
    {
        let mut ro_cfg = cfg.clone();
        ro_cfg.wal.read_only = true;
        let ro_eng = IntegratedEngine::open_or_create(&dir, ro_cfg).unwrap();
        assert!(ro_eng.get_page("doc-0", None).unwrap().is_some());
        assert!(ro_eng.get_page("rot-10", None).unwrap().is_some());

        // targeted#2: EVERY mutating/maintenance entrypoint on read_only MUST fail closed!
        assert!(matches!(
            ro_eng.compact_tier2(0),
            Err(WalError::InvalidOp(_))
        ));
        assert!(matches!(
            ro_eng.compact_and_checkpoint(false),
            Err(WalError::InvalidOp(_))
        ));
        assert!(matches!(
            ro_eng.wal.commit_ops_atomic(vec![WalOp::DeletePage {
                page_id: 1,
                dense_slot: 0,
                deleted_at_us: 1,
                request_id: None
            }]),
            Err(WalError::InvalidOp(_))
        ));
        assert!(matches!(
            ro_eng.wal.physical_scrub_wal(Lsn(1)),
            Err(WalError::InvalidOp(_))
        ));
        assert!(matches!(
            ro_eng.wal.downgrade_to_v1(1),
            Err(WalError::InvalidOp(_))
        ));
    }

    let _ = std::fs::remove_dir_all(&dir);
}

/// Covers p3/red-team#v2, p3/red-team#v3, p3/red-team#v7, p3/red-team#v8 & p3/targeted#1:
/// CSR versioned atomic generation pointer, acl_ref=0 public update isolation,
/// soft-deleted slot not shadowing recreated live page after unrelated purge,
/// and restore_store_encrypted pre-publish verification leaving target_dir absent on failure.
#[test]
fn p3_csr_gen_acl0_isolation_soft_delete_recreate_and_prepublish_restore() {
    let dir = temp_dir("core_invariants_p3");
    let bk = temp_dir("bk_p3");
    let _ = std::fs::remove_dir_all(&bk);
    let restored = temp_dir("restored_p3");
    let _ = std::fs::remove_dir_all(&restored);

    assert_eq!(classify_store_file("csr_rev_off_g1.bin"), FileRole::DerivedIndex);
    assert_eq!(classify_store_file("csr_rev_edges_g2.bin"), FileRole::DerivedIndex);
    assert_eq!(classify_store_file("csr_gen.json"), FileRole::Authoritative);

    {
        let eng = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
        eng.put_page(mk_put(Some(0), "priv-zero", "top secret private zero", 0, false))
            .unwrap();
        eng.put_page(mk_put(Some(1), "promo-zero", "to be promoted", 0, false))
            .unwrap();
        eng.put_page(mk_put(Some(2), "victim-purge", "will be purged", 0, true))
            .unwrap();
        eng.mutate_edges_packed(
            vec![
                PackedEdgeDelta {
                    src_slot: 0,
                    dst_slot: 1,
                    kind: LinkKind::Mention,
                    op: EdgeDeltaOp::Add,
                },
                PackedEdgeDelta {
                    src_slot: 2,
                    dst_slot: 1,
                    kind: LinkKind::Mention,
                    op: EdgeDeltaOp::Add,
                },
            ],
            None,
        )
        .unwrap();

        // red-team#v3: update_policy(0, public=true, vec![1]) MUST promote ONLY slot 1, NEVER slot 0!
        eng.update_policy(
            0,
            AclPolicyRule {
                acl_ref: 0,
                is_public_world: true,
                allowed_principals: BTreeSet::new(),
            },
            vec![1],
        )
        .unwrap();
        assert!(
            eng.get_page("promo-zero", Some("member:stranger")).unwrap().is_some(),
            "explicitly promoted slot 1 must be readable"
        );
        assert!(
            eng.get_page("priv-zero", Some("member:stranger")).unwrap().is_none(),
            "unrelated private acl_ref=0 slot 0 MUST stay hidden!"
        );

        // red-team#v7: soft-delete slot 3 ("reborn"), recreate live slot 4 ("reborn"), then purge slot 2
        eng.put_page(mk_put(Some(3), "reborn", "old dead version", 0, true))
            .unwrap();
        eng.delete_page(3, None).unwrap();
        eng.put_page(mk_put(Some(4), "reborn", "new live version", 0, true))
            .unwrap();
        eng.compact_and_checkpoint(false).unwrap();
        eng.purge_page(2, None).unwrap();
        assert!(
            dir.join("csr_gen.json").exists(),
            "CSR contraction must publish atomic csr_gen.json"
        );
        let reborn = eng
            .get_page("reborn", None)
            .unwrap()
            .expect("live recreated slot 4 must resolve!");
        assert_eq!(reborn.dense_slot, 4);
        assert_eq!(reborn.body, "new live version");
    }

    // Reopen & verify BOTH acl_ref=0 privacy AND recreated live slug survive restart
    {
        let eng = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
        assert!(
            eng.get_page("priv-zero", Some("member:stranger")).unwrap().is_none(),
            "private acl_ref=0 slot 0 MUST stay hidden across WAL replay / restart!"
        );
        let reborn = eng.get_page("reborn", None).unwrap().unwrap();
        assert_eq!(reborn.dense_slot, 4);
    }

    // Authoritative-only encrypted backup & rebuild-indexes restore preserves versioned CSR
    let key = BackupKey::generate_random().unwrap();
    backup_store_encrypted(
        &dir,
        &bk,
        &key,
        &BackupOptions {
            authoritative_only: true,
            ..Default::default()
        },
    )
    .unwrap();
    restore_store_encrypted(
        &bk,
        &restored,
        &key,
        &RestoreOptions {
            rebuild_indexes: true,
            verify_after_restore: true,
        },
    )
    .unwrap();
    let eng_r = IntegratedEngine::open_or_create(&restored, EngineOpenConfig::default()).unwrap();
    assert!(eng_r.get_page("priv-zero", Some("member:stranger")).unwrap().is_none());
    assert_eq!(eng_r.get_page("reborn", None).unwrap().unwrap().dense_slot, 4);
    drop(eng_r);

    // targeted#1 / red-team#v8: corrupt store backup failing verify_after_restore leaves target_dir absent!
    let bad_target = temp_dir("bad_restore_target");
    let _ = std::fs::remove_dir_all(&bad_target);
    let bad_dir = temp_dir("bad_src");
    {
        let eng = IntegratedEngine::open_or_create(&bad_dir, EngineOpenConfig::default()).unwrap();
        eng.put_page(mk_put(Some(0), "ok-doc", "body", 0, true)).unwrap();
        eng.compact_and_checkpoint(false).unwrap();
    }
    // Inject unscrubbed pending_purges.json so open_or_create(read_only) succeeds inside staging_dir,
    // verify_integrity fails pre-publish, and target_dir is NEVER renamed live!
    std::fs::write(
        bad_dir.join("pending_purges.json"),
        r#"{"page_slots":[0],"scrub_up_to_lsn":2}"#,
    )
    .unwrap();
    let bad_bk = temp_dir("bad_bk");
    let _ = std::fs::remove_dir_all(&bad_bk);
    backup_store_encrypted(&bad_dir, &bad_bk, &key, &BackupOptions::default()).unwrap();
    assert!(
        restore_store_encrypted(
            &bad_bk,
            &bad_target,
            &key,
            &RestoreOptions {
                rebuild_indexes: false,
                verify_after_restore: true,
            },
        )
        .is_err(),
        "pre-publish verify_after_restore MUST fail on unscrubbed pending_purges"
    );
    assert!(
        !bad_target.exists(),
        "failed pre-publish verification MUST NEVER publish target_dir"
    );

    for d in [dir, bk, restored, bad_dir, bad_bk] {
        let _ = std::fs::remove_dir_all(&d);
    }
}

/// Covers p3/red-team#v4 & p3/red-team#v6:
/// FactStore exact subject matching & fail-closed unbacked facts; v355 GST-2346 member isolation,
/// source_markdown_slug withdrawal, server-side PurgePage body/version tombstones & fact req scrubbing.
#[test]
fn p3_facts_and_v355_member_isolation_body_hash_tombstone_and_scrub() {
    let dir = temp_dir("facts_v355_p3");
    let eng = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();

    // 1. FactStore::subject_covers_fact rejects cross-namespace tail collisions & protects memory/members/*
    let mem_fact = FactRecord {
        fact_id: 1,
        source_id: "default".into(),
        entity_slug: Some("memory/members/alice-example".into()),
        source_markdown_slug: None,
        origin_dense_slot: None,
        claim_text: "alice private note".into(),
        fingerprint_v2: [0; 32],
        fingerprint_v1: [0; 32],
        vector_state: FactVectorState::Missing,
        vector_space_id: 0,
        is_v2_structured: true,
    };
    assert!(!FactStore::subject_covers_fact("alice-example", &mem_fact));
    assert!(!FactStore::subject_covers_fact("*", &mem_fact));
    assert!(FactStore::subject_covers_fact("memory/members/alice-example", &mem_fact));

    eng.assert_fact(
        77,
        "default",
        Some("confidential/unbacked".into()),
        None,
        "unbacked secret token zxqv",
        None,
    )
    .unwrap();
    let snap = eng.snapshot();
    let allowed = roaring::RoaringBitmap::new();
    assert!(
        eng.facts
            .lexical_search("zxqv", &snap, Some(&allowed))
            .is_empty(),
        "unbacked fact without verified origin_dense_slot MUST NOT leak to scoped callers"
    );
    assert_eq!(eng.facts.lexical_search("zxqv", &snap, None).len(), 1);

    // 2. v355 GST-2346: wildcard WithdrawFact/PurgeFact MUST NOT wipe memory/members/alice-example!
    let claim = "alice private member preference alpha";
    eng.apply_v355_op(
        V355MutationOp::AssertFact {
            fact: mk_v355_fact(
                Some("memory/members/alice-example"),
                None,
                claim,
                Some("wr-alice-1"),
            ),
            persistence_request: None,
            persistence_effects: vec![],
        },
        None,
    )
    .unwrap();
    eng.apply_v355_op(
        V355MutationOp::WithdrawFact {
            withdrawal: V355FactWithdrawal {
                source_id: "default".into(),
                visibility: "shared".into(),
                subject: "*".into(),
                fact_hash: v355_fact_hash(claim),
                withdrawn_at: "2026-12-21T00:00:00Z".into(),
                lsn: 0,
            },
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
                subject: "*".into(),
                fact_hash: v355_fact_hash(claim),
                request_id: None,
                actor: Some("admin".into()),
                reason: Some("wildcard purge".into()),
                purged_at: "2026-12-21T00:00:00Z".into(),
                lsn: 0,
            },
            persistence_request: None,
            persistence_effects: vec![],
        },
        None,
    )
    .unwrap();
    assert_eq!(
        eng.v355.stats()["facts"].as_u64().unwrap(),
        1,
        "GST-2346: wildcard WithdrawFact/PurgeFact MUST NOT delete memory/members/* fact!"
    );

    // 3. v355 PurgePage tombstones server-computed body hash + prior version hashes AND scrubs fact write_request_id!
    let canary_v1 = "CANARY_PRIOR_VERSION_BODY_9911";
    let canary_v2 = "CANARY_CURRENT_VERSION_BODY_9922";
    let canary_intent = "CANARY_FACT_PERSISTENCE_INTENT_9933";
    let mut p = mk_v355_page("secret-page", canary_v1, false, vec!["member:alice-example"]);
    eng.apply_v355_op(
        V355MutationOp::UpsertPage {
            page: p.clone(),
            expected_revision: None,
            entity_identity: None,
            aliases: vec![],
            persistence_request: None,
            persistence_effects: vec![],
        },
        None,
    )
    .unwrap();
    p.compiled_truth = canary_v2.into();
    p.content_hash = sha256_hex_str(canary_v2);
    p.knowledge_revision = "rev-2".into();
    p.versions = vec![V355PageVersion {
        knowledge_revision: "rev-2".into(),
        title: "secret-page".into(),
        page_type: "note".into(),
        compiled_truth: canary_v2.into(),
        timeline: String::new(),
        frontmatter: serde_json::json!({}),
        content_hash: sha256_hex_str(canary_v2),
        trust_tier: "trusted".into(),
        write_origin: Some("test".into()),
        snapshot_at: "2026-12-21T01:00:00Z".into(),
        change_reason: None,
        lsn: 0,
    }];
    eng.apply_v355_op(
        V355MutationOp::UpsertPage {
            page: p.clone(),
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
            fact: mk_v355_fact(
                Some("secret-page"),
                Some("secret-page"),
                "secret fact linked to page",
                Some("req-fact-linked"),
            ),
            persistence_request: Some(V355PersistenceRequest {
                id: "req-fact-linked".into(),
                principal_kind: "admin".into(),
                principal_id: "root".into(),
                request_id: "req-fact-linked".into(),
                operation: "assert_fact".into(),
                source_id: "default".into(),
                source_incarnation: "inc-1".into(),
                slug: "other-unrelated-slug".into(),
                digest: "d1".into(),
                intent: Some(serde_json::json!({ "secret": canary_intent })),
                authority: serde_json::json!({}),
                state: "committed".into(),
                outcome: Some(serde_json::json!({ "secret": canary_intent })),
                error_code: None,
                error_message: None,
                target_kind: "fact".into(),
                client_request_id: None,
                lsn: 0,
            }),
            persistence_effects: vec![],
        },
        None,
    )
    .unwrap();

    eng.apply_v355_op(
        V355MutationOp::PurgePage {
            source_id: "default".into(),
            slug: "secret-page".into(),
            content_hash: sha256_hex_str(canary_v2),
            request_id: Some("purge-1".into()),
            purged_at: "2026-12-21T02:00:00Z".into(),
            expected_revision: None,
            persistence_request: None,
            persistence_effects: vec![],
        },
        None,
    )
    .unwrap();

    // Forged different content_hash with same purged v2 body MUST fail!
    let mut forged_v2 = mk_v355_page("resurrected-v2", canary_v2, true, vec![]);
    forged_v2.content_hash = "forged-brand-new-hash-v2".into();
    assert!(
        eng.apply_v355_op(
            V355MutationOp::UpsertPage {
                page: forged_v2,
                expected_revision: None,
                entity_identity: None,
                aliases: vec![],
                persistence_request: None,
                persistence_effects: vec![],
            },
            None,
        )
        .is_err(),
        "forged content_hash MUST NOT resurrect purged page body"
    );

    // Prior v1 body with forged content_hash MUST ALSO fail!
    let mut forged_v1 = mk_v355_page("resurrected-v1", canary_v1, true, vec![]);
    forged_v1.content_hash = "forged-brand-new-hash-v1".into();
    assert!(
        eng.apply_v355_op(
            V355MutationOp::UpsertPage {
                page: forged_v1,
                expected_revision: None,
                entity_identity: None,
                aliases: vec![],
                persistence_request: None,
                persistence_effects: vec![],
            },
            None,
        )
        .is_err(),
        "prior purged version body MUST NOT be resurrected"
    );

    // Confirm ZERO canary_intent bytes survive on disk in v355_state.json!
    let raw_v355 = std::fs::read(dir.join("v355_state.json")).unwrap();
    assert!(
        !raw_v355
            .windows(canary_intent.len())
            .any(|w| w == canary_intent.as_bytes()),
        "PurgePage MUST scrub persistence_requests linked via dropped fact write_request_id"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

/// Covers p3/specialist-batched#17, p3/specialist-batched#18 & p3/red-team#v9:
/// Crafted corrupt roaring_idx.bin, ivfpq_index.bin, csr_meta.bin, and varint streams fail closed cleanly.
#[test]
fn p3_corrupt_binary_bounds_fail_closed_without_panic_or_oom() {
    let dir = temp_dir("corrupt_bounds_p3");

    // 1. decode_varint with 64 continuation bytes (0x80) MUST NOT panic on shift overflow!
    let bad_varint = vec![0x80_u8; 64];
    let mut pos = 0_usize;
    let _ = decode_varint(&bad_varint, &mut pos);
    assert!(pos <= 64);

    // 2a. roaring_idx.bin with u32::MAX TOC count fails closed without OOM!
    let r_dir = dir.join("roar");
    std::fs::create_dir_all(&r_dir).unwrap();
    let mut r_raw = Vec::new();
    r_raw.extend_from_slice(b"GBROAR01");
    r_raw.extend_from_slice(&u32::MAX.to_le_bytes());
    std::fs::write(r_dir.join("roaring_idx.bin"), &r_raw).unwrap();
    assert!(DemandRoaringIndex::open_or_empty(&r_dir).is_err());

    // 2b. roaring_deltas.bin with u32::MAX map count fails closed in read_bm_map without OOM!
    let rd_dir = dir.join("roar_deltas");
    std::fs::create_dir_all(&rd_dir).unwrap();
    let mut rd_raw = Vec::new();
    rd_raw.extend_from_slice(b"GBRDEL01");
    for _ in 0..4 {
        rd_raw.extend_from_slice(&0_u32.to_le_bytes());
    }
    rd_raw.extend_from_slice(&u32::MAX.to_le_bytes());
    std::fs::write(rd_dir.join("roaring_deltas.bin"), &rd_raw).unwrap();
    assert!(DemandRoaringIndex::open_or_empty(&rd_dir).is_err());

    // 3. ivfpq_index.bin (v2) with valid CRC32C but OOB centroids_off & huge num_clusters fails closed!
    let ivf_path = dir.join("ivfpq_corrupt.bin");
    let mut hdr = [0_u8; 96];
    hdr[0..8].copy_from_slice(b"GBIVFPQ2");
    hdr[8..12].copy_from_slice(&1_000_000_u32.to_le_bytes());
    hdr[24..32].copy_from_slice(&96_u64.to_le_bytes());
    let crc = crc32c(&hdr[0..92]);
    hdr[92..96].copy_from_slice(&crc.to_le_bytes());
    std::fs::write(&ivf_path, hdr).unwrap();
    assert!(PartitionedIvfPqIndex::open(&ivf_path, 8).is_err());

    // 4. csr_meta.bin claiming more edges than file length fails closed!
    let c_dir = dir.join("csr");
    std::fs::create_dir_all(&c_dir).unwrap();
    let mut cm = Vec::new();
    cm.extend_from_slice(b"GBCSR001");
    cm.extend_from_slice(&10_u32.to_le_bytes());
    cm.extend_from_slice(&999_999_u64.to_le_bytes());
    cm.extend_from_slice(&999_999_u64.to_le_bytes());
    std::fs::write(c_dir.join("csr_meta.bin"), &cm).unwrap();
    std::fs::write(c_dir.join("csr_fwd_off.bin"), [0_u8; 4]).unwrap();
    std::fs::write(c_dir.join("csr_fwd_edges.bin"), [0_u8; 4]).unwrap();
    std::fs::write(c_dir.join("csr_rev_off.bin"), [0_u8; 4]).unwrap();
    std::fs::write(c_dir.join("csr_rev_edges.bin"), [0_u8; 4]).unwrap();
    assert!(PackedCsrGraph::open_or_empty(&c_dir).is_err());

    let _ = std::fs::remove_dir_all(&dir);
}
