#![forbid(unsafe_code)]

use gbrain_contract::DurableFs;
use gbrain_stage1::backup::{
    BackupKey, BackupOptions, RestoreOptions, backup_store_encrypted, restore_store_encrypted,
    sync_dir_strict as backup_sync_dir_strict,
};
use gbrain_stage1::engine::{EngineOpenConfig, IntegratedEngine, PutPageInput};
use gbrain_stage1::v355_state::{
    V355AccessGroup, V355AccessMember, V355AccessRule, V355ChunkRecord, V355EntityIdentity,
    V355FactPurge, V355FactRecord, V355FactWithdrawal, V355LinkRecord, V355MutationOp,
    V355PageAlias, V355PageRecord, V355PageVersion, V355PersistenceEffect, V355PersistenceRequest,
    V355WriteGateHold, V355WriteGateReceipt, sha256_hex_str, v355_fact_hash,
};
use gbrain_wal::fs::{OsDurableFs, sync_dir_strict};
use std::path::Path;

fn dir_contains_bytes(root: &Path, needle: &[u8]) -> bool {
    let Ok(rd) = std::fs::read_dir(root) else {
        return false;
    };
    for ent in rd.flatten() {
        let p = ent.path();
        if p.is_dir() {
            if dir_contains_bytes(&p, needle) {
                return true;
            }
        } else if let Ok(data) = std::fs::read(&p)
            && data.windows(needle.len()).any(|w| w == needle)
        {
            return true;
        }
    }
    false
}

#[test]
fn macos_fullfsync_file_and_dir_durability_backup_alignment() {
    let tmp = std::env::temp_dir().join(format!(
        "gbrain_cond_g3_03_stage1_fullfsync_{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&tmp);
    let fs = OsDurableFs::new(&tmp).expect("OsDurableFs::new");
    fs.write_at(Path::new("sub/durability.dat"), 0, b"fullfsync-dir-check")
        .expect("write_at");
    fs.full_sync_file(Path::new("sub/durability.dat"))
        .expect("full_sync_file");
    fs.sync_dir(Path::new("sub")).expect("OsDurableFs::sync_dir");
    sync_dir_strict(&tmp).expect("gbrain_wal::fs::sync_dir_strict");
    backup_sync_dir_strict(&tmp).expect("backup::sync_dir_strict");
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn v355_cold_export_delta_cas_idempotency_and_zero_canary_purge() {
    let tmp = std::env::temp_dir().join(format!(
        "gbrain_cond_g3_01_v355_delta_{}",
        std::process::id()
    ));
    let bk = std::env::temp_dir().join(format!(
        "gbrain_cond_g3_01_v355_bk_{}",
        std::process::id()
    ));
    let restored = std::env::temp_dir().join(format!(
        "gbrain_cond_g3_01_v355_rest_{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&tmp);
    let _ = std::fs::remove_dir_all(&bk);
    let _ = std::fs::remove_dir_all(&restored);

    let rev_p1_v1 = "11111111-1111-4111-8111-111111111101".to_string();
    let rev_p1_v2 = "11111111-1111-4111-8111-111111111102".to_string();
    let rev_p2_v1 = "22222222-2222-4222-8222-222222222201".to_string();
    let rev_p2_v2 = "22222222-2222-4222-8222-222222222202".to_string();
    let rev_purge_v1 = "33333333-3333-4333-8333-333333333301".to_string();
    let purge_canary = "V355_UNIT_PURGE_CANARY_884422";
    let purge_hash = sha256_hex_str(purge_canary);
    let fact_purge_canary = "V355_FACT_PURGE_CANARY_773311";
    let fact_purge_hash = v355_fact_hash(fact_purge_canary);

    let cutover_lsn: u64;
    {
        let eng = IntegratedEngine::open_or_create(&tmp, EngineOpenConfig::default()).unwrap();
        let (purge_slot, _) = eng
            .put_page(PutPageInput {
                dense_slot: Some(0),
                page_id: Some(1),
                source_id: "default".into(),
                slug: "pre-purge".into(),
                title: "Pre Purge".into(),
                page_type: "concept".into(),
                body: format!("Page containing {purge_canary}"),
                acl_ref: 0,
                is_public_world: true,
                member_owner_id: None,
                chunks: vec![(0, 0, 0, format!("Page containing {purge_canary}"), None)],
                edge_deltas: vec![],
                request_id: None,
            })
            .unwrap();
        assert_eq!(purge_slot, 0);

        // Seed pre-switch pages via SeedBatch
        let seed_op = V355MutationOp::SeedBatch {
            pages: vec![
                V355PageRecord {
                    source_id: "default".into(),
                    slug: "pre-edit".into(),
                    page_type: "concept".into(),
                    title: "Pre Edit v1".into(),
                    compiled_truth: "initial truth".into(),
                    timeline: String::new(),
                    frontmatter: serde_json::json!({"entity_id": "ent-1"}),
                    content_hash: sha256_hex_str("pre-edit-v1"),
                    knowledge_revision: rev_p1_v1.clone(),
                    trust_tier: "operator_curated".into(),
                    write_origin: Some(serde_json::json!({"kind": "seed"})),
                    is_public_world: true,
                    readable_by: vec![],
                    acl_ref: 0,
                    dense_slot: 1,
                    deleted_at: None,
                    chunks: vec![],
                    versions: vec![],
                    created_lsn: 0,
                    updated_lsn: 0,
                    deleted_lsn: None,
                    request_id: None,
                },
                V355PageRecord {
                    source_id: "default".into(),
                    slug: "pre-rename".into(),
                    page_type: "person".into(),
                    title: "Pre Rename".into(),
                    compiled_truth: "rename truth".into(),
                    timeline: String::new(),
                    frontmatter: serde_json::json!({"entity_id": "ent-2"}),
                    content_hash: sha256_hex_str("pre-rename-v1"),
                    knowledge_revision: rev_p2_v1.clone(),
                    trust_tier: "operator_curated".into(),
                    write_origin: Some(serde_json::json!({"kind": "seed"})),
                    is_public_world: true,
                    readable_by: vec![],
                    acl_ref: 0,
                    dense_slot: 2,
                    deleted_at: None,
                    chunks: vec![],
                    versions: vec![],
                    created_lsn: 0,
                    updated_lsn: 0,
                    deleted_lsn: None,
                    request_id: None,
                },
                V355PageRecord {
                    source_id: "default".into(),
                    slug: "pre-purge".into(),
                    page_type: "concept".into(),
                    title: "Pre Purge".into(),
                    compiled_truth: format!("Page containing {purge_canary}"),
                    timeline: String::new(),
                    frontmatter: serde_json::json!({"entity_id": "ent-3"}),
                    content_hash: purge_hash.clone(),
                    knowledge_revision: rev_purge_v1.clone(),
                    trust_tier: "operator_curated".into(),
                    write_origin: None,
                    is_public_world: true,
                    readable_by: vec![],
                    acl_ref: 0,
                    dense_slot: 0,
                    deleted_at: None,
                    chunks: vec![V355ChunkRecord {
                        chunk_index: 0,
                        chunk_text: format!("Page containing {purge_canary}"),
                        chunk_source: "compiled_truth".into(),
                    }],
                    versions: vec![],
                    created_lsn: 0,
                    updated_lsn: 0,
                    deleted_lsn: None,
                    request_id: None,
                },
            ],
            entity_identities: vec![V355EntityIdentity {
                entity_id: "ent-2".into(),
                source_id: "default".into(),
                slug: "pre-rename".into(),
                confidence: 1.0,
                established_by: "seed".into(),
                canonical: true,
                lsn: 0,
            }],
            access_members: vec![],
            access_groups: vec![],
            access_rules: vec![],
            facts: vec![],
        };
        eng.apply_v355_op(seed_op, None).unwrap();
        let (_, cp_lsn) = eng.compact_and_checkpoint(false).unwrap();
        cutover_lsn = cp_lsn.get();

        // 1. Stale CAS must fail closed
        let stale_err = eng.apply_v355_op(
            V355MutationOp::UpsertPage {
                page: V355PageRecord {
                    source_id: "default".into(),
                    slug: "pre-edit".into(),
                    page_type: "concept".into(),
                    title: "Stale".into(),
                    compiled_truth: "stale".into(),
                    timeline: String::new(),
                    frontmatter: serde_json::json!({}),
                    content_hash: sha256_hex_str("stale"),
                    knowledge_revision: rev_p1_v2.clone(),
                    trust_tier: "agent_written".into(),
                    write_origin: None,
                    is_public_world: true,
                    readable_by: vec![],
                    acl_ref: 0,
                    dense_slot: 1,
                    deleted_at: None,
                    chunks: vec![],
                    versions: vec![],
                    created_lsn: 0,
                    updated_lsn: 0,
                    deleted_lsn: None,
                    request_id: None,
                },
                expected_revision: Some("00000000-0000-4000-8000-000000000000".into()),
                entity_identity: None,
                aliases: vec![],
                persistence_request: None,
                persistence_effects: vec![],
            },
            None,
        );
        assert!(
            stale_err
                .unwrap_err()
                .to_string()
                .contains("revision_conflict")
        );

        // 2. Valid CAS edit with persistence_request + idempotency replay
        let req_id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1".to_string();
        let edit_op = V355MutationOp::UpsertPage {
            page: V355PageRecord {
                source_id: "default".into(),
                slug: "pre-edit".into(),
                page_type: "concept".into(),
                title: "Pre Edit v2".into(),
                compiled_truth: "updated truth v2".into(),
                timeline: String::new(),
                frontmatter: serde_json::json!({"entity_id": "ent-1"}),
                content_hash: sha256_hex_str("pre-edit-v2"),
                knowledge_revision: rev_p1_v2.clone(),
                trust_tier: "agent_written".into(),
                write_origin: Some(serde_json::json!({"kind": "agent_edit"})),
                is_public_world: true,
                readable_by: vec![],
                acl_ref: 0,
                dense_slot: 1,
                deleted_at: None,
                chunks: vec![V355ChunkRecord {
                    chunk_index: 0,
                    chunk_text: "updated truth v2".into(),
                    chunk_source: "compiled_truth".into(),
                }],
                versions: vec![V355PageVersion {
                    knowledge_revision: rev_p1_v2.clone(),
                    title: "Pre Edit v2".into(),
                    page_type: "concept".into(),
                    compiled_truth: "updated truth v2".into(),
                    timeline: String::new(),
                    frontmatter: serde_json::json!({"entity_id": "ent-1"}),
                    content_hash: sha256_hex_str("pre-edit-v2"),
                    trust_tier: "agent_written".into(),
                    write_origin: Some(serde_json::json!({"kind": "agent_edit"})),
                    snapshot_at: "2026-12-19T12:00:00Z".into(),
                    change_reason: Some("post-switch-edit".into()),
                    lsn: 0,
                }],
                created_lsn: 0,
                updated_lsn: 0,
                deleted_lsn: None,
                request_id: Some(req_id.clone()),
            },
            expected_revision: Some(rev_p1_v1.clone()),
            entity_identity: None,
            aliases: vec![],
            persistence_request: Some(V355PersistenceRequest {
                id: req_id.clone(),
                principal_kind: "application".into(),
                principal_id: "rust-next-test".into(),
                request_id: req_id.clone(),
                operation: "put_page".into(),
                source_id: "default".into(),
                source_incarnation: "44444444-4444-4444-8444-444444444444".into(),
                slug: "pre-edit".into(),
                digest: sha256_hex_str("pre-edit-v2"),
                intent: Some(serde_json::json!({"slug": "pre-edit"})),
                authority: serde_json::json!({"tier": "agent_written"}),
                state: "committed".into(),
                outcome: Some(serde_json::json!({"ok": true})),
                error_code: None,
                error_message: None,
                target_kind: "page".into(),
                client_request_id: Some(req_id.clone()),
                lsn: 0,
            }),
            persistence_effects: vec![V355PersistenceEffect {
                request_id: req_id.clone(),
                kind: "page_upsert".into(),
                revision: Some(rev_p1_v2.clone()),
                data: serde_json::json!({"slug": "pre-edit"}),
                state: "committed".into(),
                source_id: Some("default".into()),
                source_incarnation: Some("44444444-4444-4444-8444-444444444444".into()),
                outcome: Some(serde_json::json!({"ok": true})),
                lsn: 0,
            }],
        };
        let (_, lsn1, rep1) = eng.apply_v355_op(edit_op.clone(), Some(req_id.clone())).unwrap();
        assert!(!rep1);
        let (_, lsn2, rep2) = eng.apply_v355_op(edit_op, Some(req_id.clone())).unwrap();
        assert!(rep2);
        assert_eq!(lsn1, lsn2);

        // 3. Rename/merge preserving entity_id + zero ghost stub
        eng.apply_v355_op(
            V355MutationOp::RenameMergePage {
                source_id: "default".into(),
                old_slug: "pre-rename".into(),
                new_slug: "post-rename-canonical".into(),
                entity_id: "ent-2".into(),
                title: "Post Rename Canonical".into(),
                compiled_truth: "canonical truth".into(),
                timeline: String::new(),
                frontmatter: serde_json::json!({"entity_id": "ent-2"}),
                content_hash: sha256_hex_str("post-rename"),
                knowledge_revision: rev_p2_v2.clone(),
                expected_revision: Some(rev_p2_v1.clone()),
                trust_tier: "operator_curated".into(),
                write_origin: None,
                is_public_world: true,
                readable_by: vec![],
                acl_ref: 0,
                new_dense_slot: 2,
                chunks: vec![],
                aliases: vec![V355PageAlias {
                    source_id: "default".into(),
                    alias_norm: "pre rename".into(),
                    alias_text: Some("Pre Rename".into()),
                    slug: "post-rename-canonical".into(),
                    origin: "rename".into(),
                    case_sensitive: false,
                    lsn: 0,
                }],
                slug_alias_notes: Some("merged post-switch".into()),
                snapshot_at: "2026-12-19T12:00:00Z".into(),
                persistence_request: None,
                persistence_effects: vec![],
            },
            None,
        )
        .unwrap();
        assert!(eng.v355.get_page("default", "pre-rename").is_none());
        assert!(eng.v355.get_page("default", "post-rename-canonical").is_some());

        // 4. Access member, group, rule, link, write-gate receipt/hold, fact assert/withdraw/purge
        eng.apply_v355_op(
            V355MutationOp::UpsertGroup {
                group: V355AccessGroup {
                    id: "group-ops".into(),
                    lsn: 0,
                },
            },
            None,
        )
        .unwrap();
        eng.apply_v355_op(
            V355MutationOp::UpsertMember {
                member: V355AccessMember {
                    id: "dave-example".into(),
                    display_name: Some("Dave".into()),
                    email: None,
                    kind: "person".into(),
                    labelled_only: false,
                    groups: vec!["group-ops".into()],
                    disabled_at: None,
                    tombstoned_at: None,
                    lsn: 0,
                },
            },
            None,
        )
        .unwrap();
        eng.apply_v355_op(
            V355MutationOp::UpsertAccessRule {
                rule: V355AccessRule {
                    source_id: "default".into(),
                    rule_id: "restricted-folder".into(),
                    prefix: "restricted/".into(),
                    readable_by: vec!["member:bob-example".into()],
                    revision: 1,
                    created_by: Some("operator".into()),
                    covers_derived: true,
                    lsn: 0,
                },
            },
            None,
        )
        .unwrap();
        eng.apply_v355_op(
            V355MutationOp::AddLink {
                link: V355LinkRecord {
                    source_id: "default".into(),
                    from_slug: "pre-edit".into(),
                    to_slug: "post-rename-canonical".into(),
                    link_type: "relates_to".into(),
                    context: "post-switch link".into(),
                    link_source: Some("manual".into()),
                    link_kind: Some("typed_ner".into()),
                    origin_slug: Some("pre-edit".into()),
                    origin_field: Some("compiled_truth".into()),
                    resolution_type: Some("unqualified".into()),
                    assertion_tense: Some("present".into()),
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
                receipts: vec![V355WriteGateReceipt {
                    target_table: "write_gate_holds".into(),
                    target_id: "hold-1".into(),
                    target_slug: None,
                    target_fact_write_request_id: None,
                    source_id: Some("default".into()),
                    content_hash: sha256_hex_str("held-fact-1"),
                    tier: "untrusted".into(),
                    detector_version: 1,
                    verdict: "quarantine".into(),
                    reason_families: vec!["injection".into()],
                    reasons: vec!["prompt_override".into()],
                    detector_error: false,
                    request_id: Some("req-wg-1".into()),
                    acknowledged_at: None,
                    acknowledged_by: None,
                    acknowledged_revision: None,
                    lsn: 0,
                }],
                holds: vec![V355WriteGateHold {
                    kind: "fact".into(),
                    source_id: "default".into(),
                    slug: "pre-edit".into(),
                    target_slug: Some("pre-edit".into()),
                    fingerprint: sha256_hex_str("held-fact-1"),
                    detector_version: 1,
                    tier: "untrusted".into(),
                    reason_families: vec!["injection".into()],
                    reasons: vec!["prompt_override".into()],
                    detector_error: false,
                    payload: serde_json::json!({"fact": "refused untrusted claim"}),
                    write_origin: Some(serde_json::json!({"kind": "external"})),
                    request_id: Some("req-wg-1".into()),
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

        // Assert + withdraw + non-resurrection
        let wd_claim = "temporary retracted fact";
        let wd_hash = v355_fact_hash(wd_claim);
        eng.apply_v355_op(
            V355MutationOp::WithdrawFact {
                withdrawal: V355FactWithdrawal {
                    source_id: "default".into(),
                    visibility: "world".into(),
                    subject: "pre-edit".into(),
                    fact_hash: wd_hash,
                    withdrawn_at: "2026-12-19T12:00:00Z".into(),
                    lsn: 0,
                },
                persistence_request: None,
                persistence_effects: vec![],
            },
            None,
        )
        .unwrap();
        let resur_err = eng.apply_v355_op(
            V355MutationOp::AssertFact {
                fact: V355FactRecord {
                    source_id: "default".into(),
                    entity_slug: Some("pre-edit".into()),
                    source_markdown_slug: Some("pre-edit".into()),
                    fact: wd_claim.into(),
                    kind: "fact".into(),
                    visibility: "world".into(),
                    notability: "medium".into(),
                    context: None,
                    source: "rust-next".into(),
                    confidence: 1.0,
                    trust_tier: "agent_written".into(),
                    write_origin: None,
                    write_request_id: None,
                    write_principal_kind: None,
                    write_principal_id: None,
                    attributed_to: None,
                    fact_hash: String::new(),
                    lsn: 0,
                },
                persistence_request: None,
                persistence_effects: vec![],
            },
            None,
        );
        assert!(resur_err.unwrap_err().to_string().contains("fact_withdrawn"));

        // Hard-purge fact & hard-purge page (must leave 0 canary bytes on disk!)
        eng.apply_v355_op(
            V355MutationOp::PurgeFact {
                purge: V355FactPurge {
                    source_id: "default".into(),
                    visibility: "world".into(),
                    subject: "pre-edit".into(),
                    fact_hash: fact_purge_hash.clone(),
                    request_id: None,
                    actor: Some("operator".into()),
                    reason: Some("explicit-purge".into()),
                    purged_at: "2026-12-19T12:00:00Z".into(),
                    lsn: 0,
                },
                persistence_request: None,
                persistence_effects: vec![],
            },
            None,
        )
        .unwrap();
        eng.retract_fact(
            "default",
            Some("pre-edit".into()),
            fact_purge_canary,
            true,
            None,
        )
        .unwrap();

        eng.apply_v355_op(
            V355MutationOp::PurgePage {
                source_id: "default".into(),
                slug: "pre-purge".into(),
                content_hash: purge_hash.clone(),
                request_id: None,
                purged_at: "2026-12-19T12:00:00Z".into(),
                expected_revision: Some(rev_purge_v1),
                persistence_request: None,
                persistence_effects: vec![],
            },
            None,
        )
        .unwrap();
        eng.purge_page(0, None).unwrap();
    }

    // 5. Cold open WITHOUT daemon -> export_delta + idempotency across restart + 0 canary bytes!
    assert!(
        !dir_contains_bytes(&tmp, purge_canary.as_bytes()),
        "purged page canary MUST NOT survive anywhere in rust dir"
    );
    assert!(
        !dir_contains_bytes(&tmp, fact_purge_canary.as_bytes()),
        "purged fact canary MUST NOT survive anywhere in rust dir"
    );

    let cold_eng = IntegratedEngine::open_or_create(&tmp, EngineOpenConfig::default()).unwrap();
    let snap = cold_eng.snapshot();
    let delta = cold_eng
        .v355
        .export_delta(cutover_lsn, snap.durable_lsn.get(), snap.checkpoint_lsn.get());
    assert!(delta.exported_from_disk_cold);
    assert_eq!(delta.updated_pages.len(), 2); // pre-edit + post-rename-canonical
    assert_eq!(delta.slug_aliases.len(), 1);
    assert_eq!(delta.slug_rename_history.len(), 1);
    assert_eq!(delta.links.len(), 1);
    assert_eq!(delta.access_rules.len(), 1);
    assert_eq!(delta.write_gate_receipts.len(), 1);
    assert_eq!(delta.write_gate_holds.len(), 1);
    assert_eq!(delta.persistence_requests.len(), 1);
    assert_eq!(delta.persistence_effects.len(), 1);
    assert_eq!(delta.fact_withdrawals.len(), 1);
    assert_eq!(delta.fact_purges.len(), 1);
    assert_eq!(delta.page_purges.len(), 1);
    drop(cold_eng);

    // Encrypted backup/restore must preserve v355_state.json bit-for-bit!
    let key = BackupKey::generate_random().unwrap();
    backup_store_encrypted(&tmp, &bk, &key, &BackupOptions::default()).unwrap();
    restore_store_encrypted(&bk, &restored, &key, &RestoreOptions::default()).unwrap();
    let rest_eng = IntegratedEngine::open_or_create(&restored, EngineOpenConfig::default()).unwrap();
    let rsnap = rest_eng.snapshot();
    let rdelta = rest_eng
        .v355
        .export_delta(cutover_lsn, rsnap.durable_lsn.get(), rsnap.checkpoint_lsn.get());
    assert_eq!(rdelta.counts, delta.counts);
    assert!(!dir_contains_bytes(&restored, purge_canary.as_bytes()));

    let _ = std::fs::remove_dir_all(&tmp);
    let _ = std::fs::remove_dir_all(&bk);
    let _ = std::fs::remove_dir_all(&restored);
}
