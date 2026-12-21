#![forbid(unsafe_code)]

use gbrain_contract::{
    EdgeDeltaOp, LinkKind, PackedEdgeDelta, WAL_BATCH_HEADER_BYTES, WAL_SEGMENT_HEADER_BYTES,
    WalBatchHeader, WriteRequestStatus,
};
use gbrain_meta_graph::{AclPolicyRule, EMB_READY};
use gbrain_stage1::backup::{
    BackupKey, BackupOptions, RestoreOptions, backup_store_encrypted, restore_store_encrypted,
};
use gbrain_stage1::engine::{
    BulkBuildPage, BulkBuildChunk, EngineOpenConfig, IntegratedEngine, PutPageInput, QueryMode,
    QueryRequest, make_unit_fp16_vector,
};
use gbrain_vector::IvfPqBuildConfig;
use std::collections::{BTreeSet, HashMap};
use std::fs::OpenOptions;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

static TEST_SEQ: AtomicU64 = AtomicU64::new(1);

fn temp_dir(tag: &str) -> PathBuf {
    let n = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
    let p = std::env::temp_dir().join(format!(
        "gbrain_r1_reg_{tag}_{}_{}",
        std::process::id(),
        n
    ));
    let _ = std::fs::remove_dir_all(&p);
    std::fs::create_dir_all(&p).unwrap();
    p
}

fn dir_contains_bytes(root: &Path, needle: &[u8]) -> bool {
    fn walk(cur: &Path, needle: &[u8]) -> bool {
        let Ok(entries) = std::fs::read_dir(cur) else {
            return false;
        };
        for e in entries.flatten() {
            let p = e.path();
            if p.is_dir() {
                if walk(&p, needle) {
                    return true;
                }
            } else if let Ok(raw) = std::fs::read(&p)
                && raw.windows(needle.len()).any(|w| w == needle)
            {
                return true;
            }
        }
        false
    }
    walk(root, needle)
}

#[test]
fn r1_01_exclusive_store_owner_lock_rejects_second_writer_and_allows_readonly() {
    let dir = temp_dir("owner_lock");
    let writer1 = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();

    let err = match IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()) {
        Ok(_) => panic!("second writable open on same store MUST fail closed"),
        Err(e) => e.to_string(),
    };
    assert!(
        err.contains("store_lock_busy"),
        "expected store_lock_busy error, got: {err}"
    );

    let mut ro_cfg = EngineOpenConfig::default();
    ro_cfg.wal.read_only = true;
    let reader = IntegratedEngine::open_or_create(&dir, ro_cfg).unwrap();
    drop(reader);
    drop(writer1);

    let writer2 = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
    drop(writer2);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn r1_02_readonly_open_never_mutates_torn_wal_tail_bytes() {
    let dir = temp_dir("ro_torn_wal");
    {
        let eng = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
        eng.put_page(PutPageInput {
            dense_slot: Some(0),
            page_id: Some(1),
            source_id: "default".into(),
            slug: "doc/one".into(),
            title: "Doc One".into(),
            page_type: "concept".into(),
            body: "committed alpha payload".into(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![(1, 0, EMB_READY, "committed alpha payload".into(), None)],
            edge_deltas: vec![],
            request_id: None,
        })
        .unwrap();
    }

    let wal_seg = std::fs::read_dir(dir.join("wal"))
        .unwrap()
        .flatten()
        .map(|e| e.path())
        .find(|p| p.extension().and_then(|s| s.to_str()) == Some("log"))
        .expect("expected active WAL segment");
    // Advance past all committed frames using exact WalBatchHeader framing, then write a torn tail frame!
    let mut raw_before = std::fs::read(&wal_seg).unwrap();
    let mut torn_off = WAL_SEGMENT_HEADER_BYTES;
    while torn_off + WAL_BATCH_HEADER_BYTES <= raw_before.len() {
        let arr: [u8; WAL_BATCH_HEADER_BYTES] = raw_before
            [torn_off..torn_off + WAL_BATCH_HEADER_BYTES]
            .try_into()
            .unwrap();
        match WalBatchHeader::decode(&arr).unwrap() {
            Some(bh) => torn_off += WalBatchHeader::aligned_frame_bytes(bh.payload_len),
            None => break,
        }
    }
    assert!(torn_off + 64 <= raw_before.len());
    {
        let mut f = OpenOptions::new().read(true).write(true).open(&wal_seg).unwrap();
        f.seek(SeekFrom::Start(torn_off as u64)).unwrap();
        f.write_all(&[0xDE, 0xAD, 0xBE, 0xEF, 0x11, 0x22, 0x33, 0x44])
            .unwrap();
        f.sync_all().unwrap();
    }
    raw_before.clear();
    OpenOptions::new()
        .read(true)
        .open(&wal_seg)
        .unwrap()
        .read_to_end(&mut raw_before)
        .unwrap();

    let mut ro_cfg = EngineOpenConfig::default();
    ro_cfg.wal.read_only = true;
    let ro = IntegratedEngine::open_or_create(&dir, ro_cfg).unwrap();
    let p = ro.get_page("doc/one", None).unwrap().unwrap();
    assert_eq!(p.body, "committed alpha payload");
    drop(ro);

    let raw_after = std::fs::read(&wal_seg).unwrap();
    assert_eq!(
        raw_before, raw_after,
        "read-only open MUST NOT overwrite or zero active WAL segment bytes"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn r1_03_concurrent_writers_preserve_wal_commit_order_across_checkpoint() {
    let dir = temp_dir("commit_order");
    let expected_body;
    {
        let eng = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
        let handles: Vec<_> = (0..4)
            .map(|t| {
                let e = eng.clone();
                std::thread::spawn(move || {
                    let mut last = (0_u64, String::new());
                    for i in 0..15 {
                        let body = format!("writer-{t}-iter-{i}-token-{t}_{i}");
                        let (_, rec) = e
                            .put_page(PutPageInput {
                                dense_slot: Some(0),
                                page_id: Some(1),
                                source_id: "default".into(),
                                slug: "shared/hot-slot".into(),
                                title: format!("T{t}-{i}"),
                                page_type: "concept".into(),
                                body: body.clone(),
                                acl_ref: 0,
                                is_public_world: true,
                                member_owner_id: None,
                                chunks: vec![(1, 0, EMB_READY, body.clone(), None)],
                                edge_deltas: vec![],
                                request_id: None,
                            })
                            .unwrap();
                        if rec.lsn.get() > last.0 {
                            last = (rec.lsn.get(), body);
                        }
                    }
                    last
                })
            })
            .collect();
        let winner = handles
            .into_iter()
            .map(|h| h.join().unwrap())
            .max_by_key(|(lsn, _)| *lsn)
            .unwrap();
        expected_body = winner.1;
        eng.compact_and_checkpoint(true).unwrap();
        let live_p = eng.get_page("shared/hot-slot", None).unwrap().unwrap();
        assert_eq!(live_p.body, expected_body);
    }

    let reopened = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
    let p = reopened.get_page("shared/hot-slot", None).unwrap().unwrap();
    assert_eq!(
        p.body, expected_body,
        "checkpointed derived state MUST match highest committed WAL LSN"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn r1_04_multi_source_identical_slug_allocates_distinct_slots() {
    let dir = temp_dir("multi_source");
    {
        let eng = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
        let (slot_a, _) = eng
            .put_page(PutPageInput {
                dense_slot: None,
                page_id: None,
                source_id: "source-a".into(),
                slug: "notes/foo".into(),
                title: "Source A".into(),
                page_type: "concept".into(),
                body: "payload exclusively from source alpha".into(),
                acl_ref: 0,
                is_public_world: true,
                member_owner_id: None,
                chunks: vec![(0, 0, EMB_READY, "payload exclusively from source alpha".into(), None)],
                edge_deltas: vec![],
                request_id: None,
            })
            .unwrap();
        let (slot_b, _) = eng
            .put_page(PutPageInput {
                dense_slot: None,
                page_id: None,
                source_id: "source-b".into(),
                slug: "notes/foo".into(),
                title: "Source B".into(),
                page_type: "concept".into(),
                body: "payload exclusively from source beta".into(),
                acl_ref: 0,
                is_public_world: true,
                member_owner_id: None,
                chunks: vec![(0, 0, EMB_READY, "payload exclusively from source beta".into(), None)],
                edge_deltas: vec![],
                request_id: None,
            })
            .unwrap();
        assert_ne!(slot_a, slot_b, "distinct sources MUST NOT collide on slug");
        eng.compact_and_checkpoint(true).unwrap();
    }

    let reopened = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
    let pa = reopened
        .get_page_in_source("source-a", "notes/foo", None)
        .unwrap()
        .expect("source-a page must survive");
    let pb = reopened
        .get_page_in_source("source-b", "notes/foo", None)
        .unwrap()
        .expect("source-b page must survive");
    assert_eq!(pa.body, "payload exclusively from source alpha");
    assert_eq!(pb.body, "payload exclusively from source beta");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn r1_05_private_page_on_acl_ref_zero_stays_hidden_after_checkpoint_and_reopen() {
    let dir = temp_dir("acl_ref_zero");
    {
        let eng = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
        eng.put_page(PutPageInput {
            dense_slot: Some(0),
            page_id: Some(1),
            source_id: "default".into(),
            slug: "private/ref-zero".into(),
            title: "Private Ref Zero".into(),
            page_type: "concept".into(),
            body: "topsecret_refzero_canary_token".into(),
            acl_ref: 0,
            is_public_world: false,
            member_owner_id: None,
            chunks: vec![(1, 0, EMB_READY, "topsecret_refzero_canary_token".into(), None)],
            edge_deltas: vec![],
            request_id: None,
        })
        .unwrap();
        eng.compact_and_checkpoint(true).unwrap();

        assert!(
            eng.get_page("private/ref-zero", Some("__world__"))
                .unwrap()
                .is_none(),
            "private acl_ref=0 page MUST NOT leak to __world__ after checkpoint"
        );
        let q = eng
            .query(&QueryRequest {
                mode: QueryMode::Lexical,
                text: Some("topsecret_refzero_canary_token".into()),
                vector: None,
                caller_id: Some("__world__".into()),
                top_k: 5,
                ..Default::default()
            })
            .unwrap();
        assert!(q.hits.is_empty());
    }

    let reopened = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
    assert!(
        reopened
            .get_page("private/ref-zero", Some("__world__"))
            .unwrap()
            .is_none(),
        "private acl_ref=0 page MUST remain hidden after cold reopen"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn r1_06_physical_purge_scrubs_earlier_checkpointed_extents_and_backups() {
    let dir = temp_dir("purge_hist");
    let bk = temp_dir("purge_hist_bk");
    let _ = std::fs::remove_dir_all(&bk);
    let old_canary = "OLDER_CHECKPOINTED_SECRET_CANARY_991827";
    let new_canary = "LATEST_CHECKPOINTED_SECRET_CANARY_445566";
    {
        let eng = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
        eng.put_page(PutPageInput {
            dense_slot: Some(0),
            page_id: Some(1),
            source_id: "default".into(),
            slug: "keep/survivor".into(),
            title: "Survivor".into(),
            page_type: "concept".into(),
            body: "survivor page stays intact".into(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![(1, 0, EMB_READY, "survivor page stays intact".into(), None)],
            edge_deltas: vec![],
            request_id: None,
        })
        .unwrap();
        eng.put_page(PutPageInput {
            dense_slot: Some(1),
            page_id: Some(2),
            source_id: "default".into(),
            slug: "purge/v1-slug-canary".into(),
            title: "Purge V1".into(),
            page_type: "concept".into(),
            body: old_canary.into(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![(2, 0, EMB_READY, old_canary.into(), None)],
            edge_deltas: vec![],
            request_id: None,
        })
        .unwrap();
        eng.compact_and_checkpoint(true).unwrap();

        // Edit and checkpoint a second time so bodies.bin & slug_pool.bin hold BOTH historical & latest extents!
        eng.put_page(PutPageInput {
            dense_slot: Some(1),
            page_id: Some(2),
            source_id: "default".into(),
            slug: "purge/v2-slug-canary".into(),
            title: "Purge V2".into(),
            page_type: "concept".into(),
            body: new_canary.into(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![(2, 0, EMB_READY, new_canary.into(), None)],
            edge_deltas: vec![],
            request_id: None,
        })
        .unwrap();
        eng.compact_and_checkpoint(true).unwrap();

        eng.purge_page(1, None).unwrap();
    }

    assert!(!dir_contains_bytes(&dir, old_canary.as_bytes()));
    assert!(!dir_contains_bytes(&dir, new_canary.as_bytes()));
    assert!(!dir_contains_bytes(&dir, b"v1-slug-canary"));
    assert!(!dir_contains_bytes(&dir, b"v2-slug-canary"));

    let key = BackupKey::generate_random().unwrap();
    backup_store_encrypted(&dir, &bk, &key, &BackupOptions::default()).unwrap();
    let reopened = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
    assert_eq!(
        reopened.get_page("keep/survivor", None).unwrap().unwrap().body,
        "survivor page stays intact"
    );
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&bk);
}

#[test]
fn r1_07_checkpointed_soft_delete_stays_excluded_from_vector_and_backlinks() {
    let dir = temp_dir("del_vec_bl");
    let (vec0, b0) = make_unit_fp16_vector(7);
    let (_vec1, b1) = make_unit_fp16_vector(19);

    let mut types = HashMap::new();
    types.insert("concept".to_string(), 0);
    let mut sources = HashMap::new();
    sources.insert("default".to_string(), 0);

    let pages = vec![
        BulkBuildPage {
            dense_slot: 0,
            page_id: 1,
            slug: "doc/to-delete".into(),
            title: "To Delete".into(),
            body: "deleted vector source".into(),
            acl_ref: 0,
            type_id: 0,
            source_id: 0,
            is_public_world: true,
            is_deleted: false,
            is_quarantined: false,
            is_oversized: false,
            tags: vec![],
            chunks: vec![BulkBuildChunk {
                chunk_id: 10,
                section_id: 0,
                emb_state: EMB_READY,
                text: "deleted vector source".into(),
                fp16_vec: Some(b0),
            }],
        },
        BulkBuildPage {
            dense_slot: 1,
            page_id: 2,
            slug: "doc/target".into(),
            title: "Target".into(),
            body: "live target page".into(),
            acl_ref: 0,
            type_id: 0,
            source_id: 0,
            is_public_world: true,
            is_deleted: false,
            is_quarantined: false,
            is_oversized: false,
            tags: vec![],
            chunks: vec![BulkBuildChunk {
                chunk_id: 20,
                section_id: 0,
                emb_state: EMB_READY,
                text: "live target page".into(),
                fp16_vec: Some(b1),
            }],
        },
    ];
    let edges = vec![(0_u32, 1_u32, LinkKind::Mention)];
    {
        let eng = IntegratedEngine::build_bulk(
            &dir,
            &pages,
            &edges,
            &types,
            &sources,
            &IvfPqBuildConfig::default(),
            EngineOpenConfig::default(),
        )
        .unwrap();
        eng.delete_page(0, None).unwrap();
        eng.compact_and_checkpoint(true).unwrap();
    }

    let reopened = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
    let vres = reopened
        .query(&QueryRequest {
            mode: QueryMode::Vector,
            text: None,
            vector: Some(vec0),
            caller_id: None,
            top_k: 5,
            ..Default::default()
        })
        .unwrap();
    assert!(
        vres.hits.iter().all(|h| h.dense_slot != 0),
        "checkpointed deleted slot 0 MUST NOT reappear in unfiltered vector search: {:?}",
        vres.hits
    );
    let bl = reopened.backlinks(1, None, None).unwrap();
    assert!(
        bl.iter().all(|e| e.neighbor != 0),
        "checkpointed deleted slot 0 MUST NOT reappear in unfiltered backlinks: {:?}",
        bl
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn r1_08_wal_idempotency_receipts_survive_purge_scrub_and_reopen() {
    let dir = temp_dir("idem_persist");
    let orig_lsn;
    {
        let eng = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
        let (_, rec0) = eng
            .put_page(PutPageInput {
                dense_slot: Some(0),
                page_id: Some(1),
                source_id: "default".into(),
                slug: "doc/keep".into(),
                title: "Keep V1".into(),
                page_type: "concept".into(),
                body: "version 1 body".into(),
                acl_ref: 0,
                is_public_world: true,
                member_owner_id: None,
                chunks: vec![(1, 0, EMB_READY, "version 1 body".into(), None)],
                edge_deltas: vec![],
                request_id: Some("req-keep-v1".into()),
            })
            .unwrap();
        orig_lsn = rec0.lsn;

        // Later edit overwrites slot 0
        eng.put_page(PutPageInput {
            dense_slot: Some(0),
            page_id: Some(1),
            source_id: "default".into(),
            slug: "doc/keep".into(),
            title: "Keep V2".into(),
            page_type: "concept".into(),
            body: "version 2 newer body".into(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![(1, 0, EMB_READY, "version 2 newer body".into(), None)],
            edge_deltas: vec![],
            request_id: Some("req-keep-v2".into()),
        })
        .unwrap();

        // Unrelated page purged -> triggers physical_scrub_wal!
        eng.put_page(PutPageInput {
            dense_slot: Some(1),
            page_id: Some(2),
            source_id: "default".into(),
            slug: "doc/other".into(),
            title: "Other".into(),
            page_type: "concept".into(),
            body: "purge me".into(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![(2, 0, EMB_READY, "purge me".into(), None)],
            edge_deltas: vec![],
            request_id: None,
        })
        .unwrap();
        eng.purge_page(1, None).unwrap();
    }

    let reopened = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
    let rec = reopened.wal.get_write_request("req-keep-v1");
    assert_eq!(rec.status, WriteRequestStatus::Committed);
    assert_eq!(rec.lsn, Some(orig_lsn));

    // Replaying req-keep-v1 MUST return idempotent replay and MUST NOT overwrite V2!
    let (_, replay) = reopened
        .put_page(PutPageInput {
            dense_slot: Some(0),
            page_id: Some(1),
            source_id: "default".into(),
            slug: "doc/keep".into(),
            title: "Keep V1".into(),
            page_type: "concept".into(),
            body: "version 1 body".into(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![(1, 0, EMB_READY, "version 1 body".into(), None)],
            edge_deltas: vec![],
            request_id: Some("req-keep-v1".into()),
        })
        .unwrap();
    assert!(replay.idempotent_replay);
    assert_eq!(replay.lsn, orig_lsn);
    assert_eq!(
        reopened.get_page("doc/keep", None).unwrap().unwrap().body,
        "version 2 newer body"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn r1_09_and_10_supersedes_rejects_long_cycles_and_same_batch_cycles() {
    let dir = temp_dir("sup_cycles");
    let eng = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();

    // 1. Reject same-batch 2-cycle in mutate_edges_packed (0->1 and 1->0)
    let err_batch = eng.mutate_edges_packed(
        vec![
            PackedEdgeDelta {
                src_slot: 0,
                dst_slot: 1,
                kind: LinkKind::Supersedes,
                op: EdgeDeltaOp::Add,
            },
            PackedEdgeDelta {
                src_slot: 1,
                dst_slot: 0,
                kind: LinkKind::Supersedes,
                op: EdgeDeltaOp::Add,
            },
        ],
        None,
    );
    assert!(err_batch.is_err(), "same-batch Supersedes cycle MUST fail closed");

    // 2. Build 10-node chain 0->1->2->...->9 (beyond MAX_SUPERSESSION_HOPS=8) and reject 9->0!
    let chain: Vec<PackedEdgeDelta> = (0..9_u32)
        .map(|i| PackedEdgeDelta {
            src_slot: i,
            dst_slot: i + 1,
            kind: LinkKind::Supersedes,
            op: EdgeDeltaOp::Add,
        })
        .collect();
    eng.mutate_edges_packed(chain, None).unwrap();

    let err_long = eng.mutate_edges_packed(
        vec![PackedEdgeDelta {
            src_slot: 9,
            dst_slot: 0,
            kind: LinkKind::Supersedes,
            op: EdgeDeltaOp::Add,
        }],
        None,
    );
    assert!(
        err_long.is_err(),
        "10-hop Supersedes cycle 9->0 MUST be rejected (not accepted past hop 8)"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn r1_11_rebuild_indexes_preserves_exact_authoritative_chunks() {
    let dir = temp_dir("auth_chunks_src");
    let bk = temp_dir("auth_chunks_bk");
    let rest = temp_dir("auth_chunks_rest");
    let _ = std::fs::remove_dir_all(&bk);
    let _ = std::fs::remove_dir_all(&rest);

    let (_v0, b0) = make_unit_fp16_vector(42);
    {
        let eng = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
        // Deliberately non-contiguous chunk_ids (100, 777), non-ordinal section_ids (3, 9),
        // and chunk-only token absent from page body!
        eng.put_page(PutPageInput {
            dense_slot: Some(0),
            page_id: Some(1),
            source_id: "default".into(),
            slug: "doc/custom-chunks".into(),
            title: "Custom Chunks".into(),
            page_type: "concept".into(),
            body: "plain body text without secret marker".into(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![
                (100, 3, EMB_READY, "first chunk alpha".into(), Some(b0)),
                (777, 9, EMB_READY, "second chunk xyzzynonbodytoken".into(), None),
            ],
            edge_deltas: vec![],
            request_id: None,
        })
        .unwrap();
        let mut allowed = BTreeSet::new();
        allowed.insert("alice".to_string());
        eng.update_policy(
            1,
            AclPolicyRule {
                acl_ref: 1,
                is_public_world: false,
                allowed_principals: allowed,
            },
            vec![],
        )
        .unwrap();
        eng.compact_and_checkpoint(true).unwrap();
    }

    let key = BackupKey::generate_random().unwrap();
    backup_store_encrypted(&dir, &bk, &key, &BackupOptions::default()).unwrap();
    restore_store_encrypted(
        &bk,
        &rest,
        &key,
        &RestoreOptions {
            rebuild_indexes: true,
            ..Default::default()
        },
    )
    .unwrap();

    let restored = IntegratedEngine::open_or_create(&rest, EngineOpenConfig::default()).unwrap();
    let q = restored
        .query(&QueryRequest {
            mode: QueryMode::Lexical,
            text: Some("xyzzynonbodytoken".into()),
            vector: None,
            caller_id: None,
            top_k: 5,
            ..Default::default()
        })
        .unwrap();
    assert_eq!(
        q.hits.len(),
        1,
        "chunk-only token MUST survive --rebuild-indexes restore"
    );
    assert_eq!(q.hits[0].chunk_id, 777);
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&bk);
    let _ = std::fs::remove_dir_all(&rest);
}

#[test]
fn workspace_manifest_lockfile_and_toolchain_pins_are_valid() {
    let repo_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../..")
        .canonicalize()
        .expect("repo root");
    let manifest = std::fs::read_to_string(repo_root.join("rust-next/stage1-integrated/Cargo.toml"))
        .expect("read workspace Cargo.toml");
    assert!(manifest.contains(r#"unsafe_code = "forbid""#));
    for member in [
        "crates/gbrain-contract",
        "crates/gbrain-wal",
        "crates/gbrain-meta-graph",
        "crates/gbrain-bm25",
        "crates/gbrain-vector",
        "crates/gbrain-stage1",
    ] {
        assert!(manifest.contains(member), "missing workspace member {member}");
    }

    let lockfile = std::fs::read_to_string(repo_root.join("rust-next/stage1-integrated/Cargo.lock"))
        .expect("read workspace Cargo.lock");
    assert!(lockfile.contains(r#"name = "gbrain-stage1""#));
    assert!(lockfile.contains(r#"name = "rustix""#));

    let toolchain = std::fs::read_to_string(repo_root.join("rust-next/stage1-integrated/rust-toolchain.toml"))
        .expect("read workspace rust-toolchain.toml");
    assert!(toolchain.contains(r#"channel = "1.99.0""#));
}
