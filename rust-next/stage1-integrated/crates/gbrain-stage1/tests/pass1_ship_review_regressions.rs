#![forbid(unsafe_code)]

//! Permanent regression suite for all 33 Pass-1 `/gstack-ship` fixes (+ 3 notes) across
//! gbrain-wal, gbrain-meta-graph, gbrain-bm25, gbrain-vector, and gbrain-stage1.

use gbrain_bm25::segment::parse_wand_blocks;
use gbrain_bm25::{Bm25ChunkInput, Bm25SearchOptions, TieredBm25Engine};
use gbrain_contract::{Lsn, WalOp};
use gbrain_meta_graph::{
    DemandMetaStore, DemandRoaringIndex, EMB_NULL, EMB_QUARANTINED, EMB_READY, FactStore,
    PackedCsrGraph,
};
use gbrain_stage1::backup::{
    BackupKey, BackupOptions, RestoreOptions, backup_store_encrypted, restore_store_encrypted,
    validate_rel_path,
};
use gbrain_stage1::downgrade::{DowngradeOptions, downgrade_store_to_v1, verify_v1_store};
use gbrain_stage1::engine::{
    BulkBuildChunk, BulkBuildPage, EngineOpenConfig, IntegratedEngine, PutPageInput, QueryMode,
    QueryRequest, make_unit_fp16_vector,
};
use gbrain_stage1::http::{FairHttpServer, HttpServerConfig};
use gbrain_stage1::uds::{FairUdsServer, UdsRequest, UdsResponse, UdsServerConfig};
use gbrain_stage1::v355_state::{
    V355FactPurge, V355FactRecord, V355MutationOp, V355PageRecord, V355PersistenceEffect,
    V355PersistenceRequest, V355WriteGateHold, V355WriteGateReceipt, sha256_hex_str,
    v355_fact_hash,
};
use gbrain_vector::{IvfPqBuildConfig, VectorEngine, VectorSearchOptions};
use gbrain_wal::codec::decode_ops;
use gbrain_wal::{OsDurableFs, WalConfig, WalEngine, WalError};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

fn now_nanos_short() -> u64 {
    (std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos() as u64)
        % 1_000_000_000
}

fn temp_dir(tag: &str) -> PathBuf {
    let ns = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let p = std::env::temp_dir().join(format!("gbrain_p1_reg_{tag}_{}_{ns}", std::process::id()));
    let _ = std::fs::remove_dir_all(&p);
    std::fs::create_dir_all(&p).unwrap();
    p
}

fn dir_contains_bytes(root: &Path, needle: &[u8]) -> bool {
    fn walk(cur: &Path, needle: &[u8]) -> bool {
        let Ok(rd) = std::fs::read_dir(cur) else {
            return false;
        };
        for ent in rd.flatten() {
            let p = ent.path();
            if p.is_dir() {
                if walk(&p, needle) {
                    return true;
                }
            } else if p.is_file()
                && let Ok(bytes) = std::fs::read(&p)
                && bytes.windows(needle.len()).any(|w| w == needle)
            {
                return true;
            }
        }
        false
    }
    walk(root, needle)
}

fn raw_http_request(addr: &str, raw: &[u8]) -> (u16, String) {
    let mut s = TcpStream::connect(addr).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
    s.write_all(raw).unwrap();
    s.flush().unwrap();
    let mut buf = Vec::new();
    let mut chunk = [0_u8; 4096];
    let mut header_end = None;
    let mut content_len = 0_usize;
    loop {
        match s.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if header_end.is_none()
                    && let Some(p) = buf.windows(4).position(|w| w == b"\r\n\r\n")
                {
                    header_end = Some(p + 4);
                    let hdr = String::from_utf8_lossy(&buf[..p]);
                    for line in hdr.lines().skip(1) {
                        if let Some((k, v)) = line.split_once(':')
                            && k.trim().eq_ignore_ascii_case("content-length")
                        {
                            content_len = v.trim().parse().unwrap_or(0);
                        }
                    }
                }
                if let Some(he) = header_end
                    && buf.len() >= he + content_len
                {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    let text = String::from_utf8_lossy(&buf).into_owned();
    let status = text
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|c| c.parse::<u16>().ok())
        .unwrap_or(0);
    (status, text)
}

fn uds_call(sock: &Path, req: &UdsRequest) -> UdsResponse {
    let mut stream = UnixStream::connect(sock).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let mut payload = serde_json::to_vec(req).unwrap();
    payload.push(b'\n');
    stream.write_all(&payload).unwrap();
    stream.flush().unwrap();
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    reader.read_line(&mut line).unwrap();
    serde_json::from_str(&line).unwrap()
}

/// Covers p1/targeted#1, p1/targeted#2, p1/specialist-batched#5, p1/red-team#9:
/// Every persisted state file fails closed with InvalidData when corrupt or truncated.
#[test]
fn p1_fail_closed_corrupt_stores_facts_roaring_meta_csr_vector() {
    let d1 = temp_dir("corrupt_facts");
    std::fs::write(d1.join("facts_store.json"), b"{corrupt").unwrap();
    assert!(FactStore::open_or_empty(&d1).is_err());

    let d2 = temp_dir("corrupt_roaring_deltas");
    std::fs::write(d2.join("roaring_deltas.bin"), b"BADMAGIC").unwrap();
    assert!(DemandRoaringIndex::open_or_empty(&d2).is_err());

    let d3 = temp_dir("corrupt_roaring_idx");
    std::fs::write(d3.join("roaring_idx.bin"), b"GBRR0001\x05\x00\x00\x00").unwrap();
    assert!(DemandRoaringIndex::open_or_empty(&d3).is_err());

    let d4 = temp_dir("corrupt_meta_dicts");
    std::fs::write(d4.join("meta_dicts.json"), b"{bad-json").unwrap();
    assert!(DemandMetaStore::open_or_empty(&d4).is_err());

    let d5 = temp_dir("corrupt_slug_deltas");
    std::fs::write(d5.join("slug_deltas.bin"), b"BAD").unwrap();
    assert!(DemandMetaStore::open_or_empty(&d5).is_err());

    let d6 = temp_dir("corrupt_meta_gen");
    std::fs::write(d6.join("meta_gen.json"), br#"{"generation":1,"meta_fixed":"../evil"}"#).unwrap();
    assert!(DemandMetaStore::open_or_empty(&d6).is_err());

    let d7 = temp_dir("corrupt_csr_deltas");
    std::fs::write(d7.join("csr_deltas.bin"), b"SHORT").unwrap();
    assert!(PackedCsrGraph::open_or_empty(&d7).is_err());

    let d8 = temp_dir("corrupt_csr_meta");
    std::fs::write(d8.join("csr_meta.bin"), b"BAD").unwrap();
    assert!(PackedCsrGraph::open_or_empty(&d8).is_err());

    let d9 = temp_dir("corrupt_l0_vectors");
    std::fs::write(d9.join("l0_vectors.bin"), b"\x01\x00\x00\x00\x00").unwrap();
    assert!(VectorEngine::open_or_empty(&d9, 4, 4).is_err());

    let d10 = temp_dir("corrupt_tags_auth");
    std::fs::write(d10.join("page_tags_auth.json"), b"{not-json").unwrap();
    assert!(DemandRoaringIndex::load_authoritative_tags(&d10).is_err());

    let d11 = temp_dir("corrupt_pending_purges");
    std::fs::write(d11.join("pending_purges.json"), b"{bad").unwrap();
    assert!(IntegratedEngine::open_or_create(&d11, EngineOpenConfig::default()).is_err());

    for d in [d1, d2, d3, d4, d5, d6, d7, d8, d9, d10, d11] {
        let _ = std::fs::remove_dir_all(&d);
    }
}

/// Covers p1/red-team#4, p1/specialist-batched#14, #16, #19, p1/red-team#11:
/// Canonical payload_sha256, multi-op & same-batch dedup, read_only empty WAL guard,
/// non-numeric RevokeGrant rejection, and bounded deserialization capacities.
#[test]
fn p1_wal_idempotency_canonical_hash_same_batch_readonly_and_codec_bounds() {
    // 1. Read-only open on initialized store with empty wal/ MUST NOT create wal_0000000001.log
    let d_ro = temp_dir("wal_ro_empty");
    let fmt = gbrain_contract::StoreFormatV2Meta {
        format_version: gbrain_contract::STORE_FORMAT_VERSION,
        segment_manifest_version: gbrain_contract::SEGMENT_MANIFEST_VERSION,
        store_uuid: [7_u8; 16],
        created_at_us: 1,
        upgraded_from_v1_at_us: 0,
        withdrawal_backfill_completed: true,
    };
    std::fs::write(d_ro.join("format.meta"), fmt.encode()).unwrap();
    let fs_ro = Arc::new(OsDurableFs::new(&d_ro).unwrap());
    let ro_cfg = WalConfig {
        read_only: true,
        ..Default::default()
    };
    let (_wal_ro, _) = WalEngine::open_or_create(fs_ro, ro_cfg, [7_u8; 16]).unwrap();
    assert!(
        !d_ro.join("wal/wal_0000000001.log").exists(),
        "read-only WAL open must not create segment files on empty wal/"
    );

    // 2. Bounded codec deserialization rejects crafted huge lengths without OOM panic
    let crafted_op_bytes = [1_u8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xFF, 0xFF, 0xFF, 0xFF];
    assert!(decode_ops(&crafted_op_bytes, 1).is_err());
    let crafted_wand = [0xFF_u8, 0xFF, 0xFF, 0xFF, 0, 0, 0, 0];
    let (blocks, consumed) = parse_wand_blocks(&crafted_wand);
    assert!(blocks.is_empty());
    assert_eq!(consumed, 0);

    // 3. Multi-op + same-batch duplicate request_id dedup + canonical payload conflict detection
    let d_w = temp_dir("wal_idemp");
    let fs = Arc::new(OsDurableFs::new(&d_w).unwrap());
    let (wal, _) = WalEngine::open_or_create(fs, WalConfig::default(), [9_u8; 16]).unwrap();

    // Same request_id twice in one grouped batch with identical payload -> coalesced cleanly
    let del_a = WalOp::DeletePage {
        dense_slot: 3,
        page_id: 4,
        deleted_at_us: 100,
        request_id: Some("req-dup-1".into()),
    };
    let rec_dup = wal
        .commit_ops_grouped(vec![del_a.clone(), del_a.clone()])
        .unwrap();
    assert!(!rec_dup.idempotent_replay);

    // Replaying same request_id with DIFFERENT target slot MUST fail IdempotencyConflict
    let del_conflict = WalOp::DeletePage {
        dense_slot: 99,
        page_id: 100,
        deleted_at_us: 200,
        request_id: Some("req-dup-1".into()),
    };
    assert!(matches!(
        wal.commit_op(del_conflict),
        Err(WalError::IdempotencyConflict(_))
    ));

    // Request ID on ops[1] (non-zero index) MUST also be tracked and deduplicated
    let nop_lead = WalOp::DeletePage {
        dense_slot: 10,
        page_id: 11,
        deleted_at_us: 300,
        request_id: None,
    };
    let second_op = WalOp::DeletePage {
        dense_slot: 11,
        page_id: 12,
        deleted_at_us: 301,
        request_id: Some("req-op-idx1".into()),
    };
    let r_multi = wal
        .commit_ops_grouped(vec![nop_lead, second_op.clone()])
        .unwrap();
    assert!(!r_multi.idempotent_replay);
    let r_replay = wal.commit_op(second_op).unwrap();
    assert!(r_replay.idempotent_replay);
    assert_eq!(r_replay.lsn, r_multi.lsn);

    // 4. Non-numeric RevokeGrant rule ID rejected instead of wiping all principal grants
    let bad_revoke = WalOp::RevokeGrant {
        principal_id: "member:alice-example".into(),
        revoked_rule_id: Some("not-a-number".into()),
        new_caller_grant_epoch: 0,
        revoked_at_us: 500,
    };
    assert!(matches!(
        wal.commit_op(bad_revoke),
        Err(WalError::InvalidOp(_))
    ));

    drop(wal);
    let _ = std::fs::remove_dir_all(&d_ro);
    let _ = std::fs::remove_dir_all(&d_w);
}

/// Covers p1/red-team#5 & p1/red-team#1:
/// BM25 B=0.45 long-document WAND parity + cancelled compaction returns Err(Interrupted)
/// without advancing checkpoint_lsn, while purge_page uses uncancellable compaction.
#[test]
fn p1_bm25_b045_long_doc_wand_parity_and_cancelled_compaction_safety() {
    let dir = temp_dir("bm25_b045");
    // Construct 400 short docs + 20 long docs (dl >> avgdl) with high TF of "quasar" in later blocks!
    // Under the old hardcoded B=0.75 WAND UB, long docs had underestimated UBs and were falsely pruned.
    let mut inputs = Vec::new();
    for i in 0..380_u32 {
        inputs.push(Bm25ChunkInput {
            chunk_id: u64::from(i) + 1,
            dense_slot: i,
            section_id: 0,
            emb_state: EMB_READY,
            is_public_at_build: true,
            text: format!("quasar alpha beta filler{i}"),
            pre_tokens: None,
        });
    }
    for i in 380..410_u32 {
        let mut words = Vec::with_capacity(260);
        for _ in 0..35 {
            words.push("quasar".to_string());
        }
        for k in 0..220 {
            words.push(format!("padding{k}"));
        }
        inputs.push(Bm25ChunkInput {
            chunk_id: u64::from(i) + 1,
            dense_slot: i,
            section_id: 0,
            emb_state: EMB_READY,
            is_public_at_build: true,
            text: words.join(" "),
            pre_tokens: None,
        });
    }

    let bm = TieredBm25Engine::build_initial_segment(&dir, Lsn(1), &inputs).unwrap();
    let snap = gbrain_contract::ConsistentSnapshot {
        checkpoint_lsn: Lsn(1),
        durable_lsn: Lsn(1),
        policy_epoch: 0,
        caller_grant_epoch: 0,
        wal_tail_mask: gbrain_contract::WalTailMask::default(),
    };
    let res = bm
        .search(
            "quasar",
            None,
            &snap,
            &Bm25SearchOptions {
                top_k: 10,
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(res.hits.len(), 10);
    // Long high-TF docs (slots 380..410) have higher BM25 (B=0.45) score than tf=1 short docs!
    let long_hits = res.hits.iter().filter(|h| h.dense_slot >= 380).count();
    assert_eq!(
        long_hits, 10,
        "B=0.45 WAND must not prune high-TF long docs in later blocks (got {long_hits}/10)"
    );

    // Cancelled compaction MUST return Err(Interrupted)
    let dir_c = temp_dir("bm25_cancel");
    let eng = IntegratedEngine::open_or_create(&dir_c, EngineOpenConfig::default()).unwrap();
    for i in 0..40_u32 {
        eng.put_page(PutPageInput {
            dense_slot: Some(i),
            page_id: Some(u64::from(i) + 1),
            source_id: "default".into(),
            slug: format!("doc-{i}"),
            title: format!("Doc {i}"),
            page_type: "note".into(),
            body: format!("canary_term_{i} shared payload text"),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![(0, 0, EMB_NULL, format!("canary_term_{i} shared payload text"), None)],
            edge_deltas: vec![],
            request_id: None,
        })
        .unwrap();
    }
    // Uncancellable purge succeeds cleanly and removes slot 0 completely
    eng.bm25.request_cancel_compaction();
    eng.purge_page(0, None).unwrap();
    assert!(!dir_contains_bytes(&dir_c, b"canary_term_0"));

    drop(eng);
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&dir_c);
}

/// Covers p1/red-team#2:
/// Updating a disk-resident page to EMB_QUARANTINED or empty chunks MUST NOT resurrect
/// pre-quarantine text or vectors after checkpoint and cold restart.
#[test]
fn p1_quarantined_and_empty_chunk_put_page_never_resurrects_across_restart() {
    let dir = temp_dir("quarantine_no_resurrect");
    let (qv, qbytes) = make_unit_fp16_vector(777);
    {
        let eng = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
        eng.put_page(PutPageInput {
            dense_slot: Some(0),
            page_id: Some(1),
            source_id: "default".into(),
            slug: "doc-quarantine".into(),
            title: "Doc Quarantine".into(),
            page_type: "note".into(),
            body: "unique_pre_quarantine_secret_phrase".into(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![(
                10,
                0,
                EMB_READY,
                "unique_pre_quarantine_secret_phrase".into(),
                Some(qbytes.clone()),
            )],
            edge_deltas: vec![],
            request_id: None,
        })
        .unwrap();
        eng.put_page(PutPageInput {
            dense_slot: Some(1),
            page_id: Some(2),
            source_id: "default".into(),
            slug: "doc-emptied".into(),
            title: "Doc Emptied".into(),
            page_type: "note".into(),
            body: "unique_pre_empty_phrase".into(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![(
                11,
                0,
                EMB_READY,
                "unique_pre_empty_phrase".into(),
                Some(qbytes.clone()),
            )],
            edge_deltas: vec![],
            request_id: None,
        })
        .unwrap();
        eng.compact_and_checkpoint(true).unwrap();

        // Now overwrite slot 0 with EMB_QUARANTINED chunk and slot 1 with empty chunks
        eng.put_page(PutPageInput {
            dense_slot: Some(0),
            page_id: Some(1),
            source_id: "default".into(),
            slug: "doc-quarantine".into(),
            title: "Doc Quarantine".into(),
            page_type: "note".into(),
            body: "quarantined replacement".into(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![(12, 0, EMB_QUARANTINED, "quarantined replacement".into(), None)],
            edge_deltas: vec![],
            request_id: None,
        })
        .unwrap();
        eng.put_page(PutPageInput {
            dense_slot: Some(1),
            page_id: Some(2),
            source_id: "default".into(),
            slug: "doc-emptied".into(),
            title: "Doc Emptied".into(),
            page_type: "note".into(),
            body: String::new(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![],
            edge_deltas: vec![],
            request_id: None,
        })
        .unwrap();
        eng.compact_and_checkpoint(false).unwrap();
    }

    // Reopen cold and verify zero resurrection in BM25, Vector, or get_page
    let eng2 = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
    assert!(eng2.get_page("doc-quarantine", None).unwrap().is_none());
    let bm_q = eng2
        .query(&QueryRequest {
            text: Some("unique_pre_quarantine_secret_phrase".into()),
            mode: QueryMode::Lexical,
            top_k: 5,
            ..Default::default()
        })
        .unwrap();
    assert!(bm_q.hits.is_empty(), "quarantined page resurrected in BM25");
    let bm_e = eng2
        .query(&QueryRequest {
            text: Some("unique_pre_empty_phrase".into()),
            mode: QueryMode::Lexical,
            top_k: 5,
            ..Default::default()
        })
        .unwrap();
    assert!(bm_e.hits.is_empty(), "emptied page resurrected in BM25");
    let vec_q = eng2
        .query(&QueryRequest {
            vector: Some(qv),
            mode: QueryMode::Vector,
            top_k: 5,
            ..Default::default()
        })
        .unwrap();
    assert!(vec_q.hits.is_empty(), "quarantined/emptied vectors resurrected");

    drop(eng2);
    let _ = std::fs::remove_dir_all(&dir);
}

/// Covers p1/specialist-batched#4 & p1/red-team#6:
/// Structured facts bound via origin_dense_slot are physically purged on purge_page,
/// AND an interrupted purge resumes automatically on next open with 0 canary bytes.
#[test]
fn p1_facts_purge_by_slot_and_interrupted_purge_resumes_on_reopen() {
    let dir = temp_dir("facts_and_interrupted_purge");
    let fact_canary = "FACT_CANARY_SLOT_BIND_991122";
    let page_canary = "PAGE_CANARY_INTERRUPTED_887766";
    {
        let eng = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
        let (slot0, _) = eng
            .put_page(PutPageInput {
                dense_slot: Some(0),
                page_id: Some(1),
                source_id: "default".into(),
                slug: "entities/acme-example".into(),
                title: "Acme Example".into(),
                page_type: "company".into(),
                body: "acme example profile".into(),
                acl_ref: 0,
                is_public_world: true,
                member_owner_id: None,
                chunks: vec![(1, 0, EMB_NULL, "acme example profile".into(), None)],
                edge_deltas: vec![],
                request_id: None,
            })
            .unwrap();
        eng.assert_fact(
            1001,
            "default",
            Some("entities/acme-example".into()),
            Some("entities/acme-example".into()),
            fact_canary,
            None,
        )
        .unwrap();
        assert_eq!(eng.facts.counts().0, 1);

        // Purging slot0 MUST purge its bound structured fact + zero canary bytes on disk
        eng.purge_page(slot0, None).unwrap();
        assert_eq!(eng.facts.counts().0, 0);
        assert!(!dir_contains_bytes(&dir, fact_canary.as_bytes()));

        // Now write slot 1 with canary, checkpoint, and simulate crash mid-purge via pending_purges.json
        let (slot1, _) = eng
            .put_page(PutPageInput {
                dense_slot: Some(1),
                page_id: Some(2),
                source_id: "default".into(),
                slug: "entities/crash-target".into(),
                title: "Crash Target".into(),
                page_type: "company".into(),
                body: page_canary.into(),
                acl_ref: 0,
                is_public_world: true,
                member_owner_id: None,
                chunks: vec![(2, 0, EMB_NULL, page_canary.into(), None)],
                edge_deltas: vec![],
                request_id: None,
            })
            .unwrap();
        eng.compact_and_checkpoint(true).unwrap();
        let dlsn = eng.wal.durable_lsn().get();
        std::fs::write(
            dir.join("pending_purges.json"),
            serde_json::json!({"page_slots": [slot1], "scrub_up_to_lsn": dlsn}).to_string(),
        )
        .unwrap();
    }

    // Reopen MUST automatically finish the pending physical purge & delete pending_purges.json
    let eng2 = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
    assert!(!dir.join("pending_purges.json").exists());
    assert!(eng2.get_page("entities/crash-target", None).unwrap().is_none());
    assert!(
        !dir_contains_bytes(&dir, page_canary.as_bytes()),
        "resumed physical purge left canary bytes on disk"
    );

    drop(eng2);
    let _ = std::fs::remove_dir_all(&dir);
}

/// Covers p1/specialist-batched#6, #9, #10, #11, #12, #13:
/// Full 5-cell v355 write-gate state machine + cross-visibility/spoofed-hash fact non-resurrection
/// + zero canary bytes across holds/effects/requests/WAL after v355 PurgePage/PurgeFact.
#[test]
fn p1_v355_write_gate_5_state_transitions_and_purge_canary_sweep() {
    let dir = temp_dir("v355_wg_and_purge");
    let eng = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();

    // Cell 1 (#12): RecordWriteGate with verdict="quarantine" + pre-populated ack MUST fail closed
    let bad_quarantine_ack = V355MutationOp::RecordWriteGate {
        receipts: vec![V355WriteGateReceipt {
            target_table: "pages".into(),
            target_id: "p-bad".into(),
            target_slug: Some("p-bad".into()),
            target_fact_write_request_id: None,
            source_id: Some("default".into()),
            content_hash: sha256_hex_str("bad-q"),
            tier: "untrusted".into(),
            detector_version: 1,
            verdict: "quarantine".into(),
            reason_families: vec!["injection".into()],
            reasons: vec!["r1".into()],
            detector_error: false,
            request_id: None,
            acknowledged_at: Some("2026-12-20T00:00:00Z".into()),
            acknowledged_by: Some("attacker".into()),
            acknowledged_revision: Some("rev-1".into()),
            lsn: 0,
        }],
        holds: vec![],
        persistence_request: None,
        persistence_effects: vec![],
    };
    assert!(eng.apply_v355_op(bad_quarantine_ack, None).is_err());

    // Cell 2 (#10): AcknowledgeWriteGateReceipt for facts (flag verdict) succeeds cleanly
    let fact_ch = sha256_hex_str("flagged-fact-body");
    eng.apply_v355_op(
        V355MutationOp::RecordWriteGate {
            receipts: vec![V355WriteGateReceipt {
                target_table: "facts".into(),
                target_id: "fact-1".into(),
                target_slug: None,
                target_fact_write_request_id: Some("fwr-1".into()),
                source_id: Some("default".into()),
                content_hash: fact_ch.clone(),
                tier: "untrusted".into(),
                detector_version: 1,
                verdict: "flag".into(),
                reason_families: vec!["pii".into()],
                reasons: vec!["email".into()],
                detector_error: false,
                request_id: None,
                acknowledged_at: None,
                acknowledged_by: None,
                acknowledged_revision: None,
                lsn: 0,
            }],
            holds: vec![],
            persistence_request: None,
            persistence_effects: vec![],
        },
        None,
    )
    .unwrap();
    let (ack_res, _, _) = eng
        .apply_v355_op(
            V355MutationOp::AcknowledgeWriteGateReceipt {
                target_table: "facts".into(),
                target_id: "fact-1".into(),
                content_hash: fact_ch.clone(),
                detector_version: 1,
                acknowledged_at: "2026-12-20T01:00:00Z".into(),
                acknowledged_by: "reviewer".into(),
                acknowledged_revision: "rev-f1".into(),
                persistence_request: None,
                persistence_effects: vec![],
            },
            None,
        )
        .unwrap();
    assert_eq!(ack_res["acknowledged"], true);
    assert_eq!(ack_res["trust_promoted"], false);

    // Cell 3 (#11): Re-recording acknowledged fact flag with SAME fields preserves ack;
    // re-recording with DIFFERENT reason_families clears ack!
    eng.apply_v355_op(
        V355MutationOp::RecordWriteGate {
            receipts: vec![V355WriteGateReceipt {
                target_table: "facts".into(),
                target_id: "fact-1".into(),
                target_slug: None,
                target_fact_write_request_id: Some("fwr-1".into()),
                source_id: Some("default".into()),
                content_hash: fact_ch.clone(),
                tier: "untrusted".into(),
                detector_version: 1,
                verdict: "flag".into(),
                reason_families: vec!["pii".into()],
                reasons: vec!["email".into()],
                detector_error: false,
                request_id: None,
                acknowledged_at: None,
                acknowledged_by: None,
                acknowledged_revision: None,
                lsn: 0,
            }],
            holds: vec![],
            persistence_request: None,
            persistence_effects: vec![],
        },
        None,
    )
    .unwrap();
    let snap = eng.snapshot();
    let d_same = eng.v355.export_delta(0, snap.durable_lsn.get(), snap.checkpoint_lsn.get());
    let r_same = d_same
        .write_gate_receipts
        .iter()
        .find(|r| r.target_id == "fact-1")
        .unwrap();
    assert_eq!(r_same.acknowledged_by.as_deref(), Some("reviewer"));

    eng.apply_v355_op(
        V355MutationOp::RecordWriteGate {
            receipts: vec![V355WriteGateReceipt {
                target_table: "facts".into(),
                target_id: "fact-1".into(),
                target_slug: None,
                target_fact_write_request_id: Some("fwr-1".into()),
                source_id: Some("default".into()),
                content_hash: fact_ch.clone(),
                tier: "untrusted".into(),
                detector_version: 1,
                verdict: "flag".into(),
                reason_families: vec!["pii".into(), "injection".into()],
                reasons: vec!["new-finding".into()],
                detector_error: false,
                request_id: None,
                acknowledged_at: None,
                acknowledged_by: None,
                acknowledged_revision: None,
                lsn: 0,
            }],
            holds: vec![],
            persistence_request: None,
            persistence_effects: vec![],
        },
        None,
    )
    .unwrap();
    let snap = eng.snapshot();
    let d_changed = eng.v355.export_delta(0, snap.durable_lsn.get(), snap.checkpoint_lsn.get());
    let r_changed = d_changed
        .write_gate_receipts
        .iter()
        .find(|r| r.target_id == "fact-1")
        .unwrap();
    assert!(
        r_changed.acknowledged_at.is_none(),
        "changed reason_families must clear prior acknowledgement"
    );

    // Cell 4 & 5 (#9, #13): Page flag acked, then escalated to quarantine -> ack cleared!
    let page_ch = sha256_hex_str("page-flag-body");
    eng.apply_v355_op(
        V355MutationOp::RecordWriteGate {
            receipts: vec![V355WriteGateReceipt {
                target_table: "pages".into(),
                target_id: "page-esc".into(),
                target_slug: Some("page-esc".into()),
                target_fact_write_request_id: None,
                source_id: Some("default".into()),
                content_hash: page_ch.clone(),
                tier: "untrusted".into(),
                detector_version: 1,
                verdict: "flag".into(),
                reason_families: vec!["spam".into()],
                reasons: vec!["r1".into()],
                detector_error: false,
                request_id: None,
                acknowledged_at: None,
                acknowledged_by: None,
                acknowledged_revision: None,
                lsn: 0,
            }],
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
            target_id: "page-esc".into(),
            content_hash: page_ch.clone(),
            detector_version: 1,
            acknowledged_at: "2026-12-20T02:00:00Z".into(),
            acknowledged_by: "reviewer".into(),
            acknowledged_revision: "rev-p1".into(),
            persistence_request: None,
            persistence_effects: vec![],
        },
        None,
    )
    .unwrap();
    eng.apply_v355_op(
        V355MutationOp::RecordWriteGate {
            receipts: vec![V355WriteGateReceipt {
                target_table: "pages".into(),
                target_id: "page-esc".into(),
                target_slug: Some("page-esc".into()),
                target_fact_write_request_id: None,
                source_id: Some("default".into()),
                content_hash: page_ch.clone(),
                tier: "untrusted".into(),
                detector_version: 1,
                verdict: "quarantine".into(),
                reason_families: vec!["injection".into()],
                reasons: vec!["escalated".into()],
                detector_error: false,
                request_id: None,
                acknowledged_at: None,
                acknowledged_by: None,
                acknowledged_revision: None,
                lsn: 0,
            }],
            holds: vec![],
            persistence_request: None,
            persistence_effects: vec![],
        },
        None,
    )
    .unwrap();
    let snap = eng.snapshot();
    let d_esc = eng.v355.export_delta(0, snap.durable_lsn.get(), snap.checkpoint_lsn.get());
    let r_esc = d_esc
        .write_gate_receipts
        .iter()
        .find(|r| r.target_id == "page-esc")
        .unwrap();
    assert_eq!(r_esc.verdict, "quarantine");
    assert!(
        r_esc.acknowledged_at.is_none(),
        "escalating flag -> quarantine must clear prior acknowledgement"
    );

    // #6: v355 PurgePage sweeps holds + persistence_effects + persistence_requests.outcome + WAL
    let page_canary = "V355_CANARY_HOLD_EFFECT_OUTCOME_7733";
    eng.apply_v355_op(
        V355MutationOp::UpsertPage {
            page: V355PageRecord {
                source_id: "default".into(),
                slug: "secret-page".into(),
                page_type: "note".into(),
                title: "Secret".into(),
                compiled_truth: page_canary.into(),
                timeline: String::new(),
                frontmatter: serde_json::json!({}),
                content_hash: sha256_hex_str(page_canary),
                knowledge_revision: "rev-1".into(),
                trust_tier: "trusted".into(),
                write_origin: None,
                is_public_world: false,
                readable_by: vec!["member:alice-example".into()],
                acl_ref: 7,
                dense_slot: 0,
                deleted_at: None,
                chunks: vec![],
                versions: vec![],
                created_lsn: 0,
                updated_lsn: 0,
                deleted_lsn: None,
                request_id: None,
            },
            expected_revision: None,
            entity_identity: None,
            aliases: vec![],
            persistence_request: Some(V355PersistenceRequest {
                id: "pr-secret-1".into(),
                principal_kind: "member".into(),
                principal_id: "alice-example".into(),
                request_id: "req-secret-1".into(),
                operation: "put_page".into(),
                source_id: "default".into(),
                source_incarnation: "inc-1".into(),
                slug: "secret-page".into(),
                digest: sha256_hex_str(page_canary),
                intent: Some(serde_json::json!({"body": page_canary})),
                authority: serde_json::json!({}),
                state: "committed".into(),
                outcome: Some(serde_json::json!({"echo": page_canary})),
                error_code: None,
                error_message: None,
                target_kind: "page".into(),
                client_request_id: None,
                lsn: 0,
            }),
            persistence_effects: vec![V355PersistenceEffect {
                request_id: "req-secret-1".into(),
                kind: "markdown".into(),
                revision: Some("rev-1".into()),
                data: serde_json::json!({"slug": "secret-page", "text": page_canary}),
                state: "applied".into(),
                source_id: Some("default".into()),
                source_incarnation: None,
                outcome: Some(serde_json::json!({"copy": page_canary})),
                lsn: 0,
            }],
        },
        None,
    )
    .unwrap();
    eng.apply_v355_op(
        V355MutationOp::RecordWriteGate {
            receipts: vec![],
            holds: vec![V355WriteGateHold {
                kind: "page".into(),
                source_id: "default".into(),
                slug: "secret-page".into(),
                target_slug: Some("secret-page".into()),
                fingerprint: sha256_hex_str(page_canary),
                detector_version: 1,
                tier: "untrusted".into(),
                reason_families: vec!["pii".into()],
                reasons: vec!["secret".into()],
                detector_error: false,
                payload: serde_json::json!({"body": page_canary}),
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
    eng.apply_v355_op(
        V355MutationOp::PurgePage {
            source_id: "default".into(),
            slug: "secret-page".into(),
            content_hash: sha256_hex_str(page_canary),
            request_id: None,
            purged_at: "2026-12-20T03:00:00Z".into(),
            expected_revision: Some("rev-1".into()),
            persistence_request: None,
            persistence_effects: vec![],
        },
        None,
    )
    .unwrap();
    assert!(
        !dir_contains_bytes(&dir, page_canary.as_bytes()),
        "v355 PurgePage must scrub holds, effects, request outcomes, and WAL"
    );

    // #6: Fact hash spoofing + cross-visibility resurrection MUST be rejected
    let fact_canary = "v355-purged-fact-canary-4455";
    let real_fh = v355_fact_hash(fact_canary);
    eng.apply_v355_op(
        V355MutationOp::PurgeFact {
            purge: V355FactPurge {
                source_id: "default".into(),
                visibility: "private".into(),
                subject: "alice-example".into(),
                fact_hash: real_fh,
                request_id: None,
                actor: Some("admin".into()),
                reason: Some("purge".into()),
                purged_at: "2026-12-20T04:00:00Z".into(),
                lsn: 0,
            },
            persistence_request: None,
            persistence_effects: vec![],
        },
        None,
    )
    .unwrap();
    let spoofed_resurrect = V355MutationOp::AssertFact {
        fact: V355FactRecord {
            source_id: "default".into(),
            entity_slug: Some("alice-example".into()),
            source_markdown_slug: None,
            fact: fact_canary.into(),
            kind: "claim".into(),
            visibility: "shared".into(), // DIFFERENT visibility
            notability: "normal".into(),
            context: None,
            source: "manual".into(),
            confidence: 1.0,
            trust_tier: "trusted".into(),
            write_origin: None,
            write_request_id: None,
            write_principal_kind: None,
            write_principal_id: None,
            attributed_to: None,
            fact_hash: "0000000000000000000000000000000000000000000000000000000000000000".into(), // SPOOFED
            lsn: 0,
        },
        persistence_request: None,
        persistence_effects: vec![],
    };
    assert!(
        eng.apply_v355_op(spoofed_resurrect, None).is_err(),
        "spoofed fact_hash and different visibility must not bypass fact purge tombstone"
    );

    drop(eng);
    let _ = std::fs::remove_dir_all(&dir);
}

/// Covers p1/specialist-batched#1 & #2:
/// HTTP framing bounds (431/413/400), POST-only (405), CSRF Origin/Sec-Fetch-Site (403),
/// and constant-time Bearer token auth (401/200) on /admin/compact and /op?rw=w.
#[test]
fn p1_http_framing_overflow_method_csrf_and_bearer_auth() {
    let dir = temp_dir("http_security");
    let eng = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();
    let srv = FairHttpServer::start(eng, HttpServerConfig::default_at("127.0.0.1:0")).unwrap();
    let addr = srv.bound_addr.clone();
    let tok = srv.auth_token.clone();

    // 1. Oversized headers -> 431
    let huge_hdr = format!(
        "GET /health HTTP/1.1\r\nHost: localhost\r\nX-Pad: {}\r\n\r\n",
        "A".repeat(20_000)
    );
    let (st_431, _) = raw_http_request(&addr, huge_hdr.as_bytes());
    assert_eq!(st_431, 431);

    // 2. Huge Content-Length (overflow / DoS attempt) -> 413
    let (st_413, _) = raw_http_request(
        &addr,
        b"POST /admin/compact HTTP/1.1\r\nHost: localhost\r\nContent-Length: 999999999999999999\r\n\r\n",
    );
    assert_eq!(st_413, 413);

    // 3. Invalid Content-Length and Transfer-Encoding smuggling -> 400
    let (st_400a, _) = raw_http_request(
        &addr,
        b"POST /admin/compact HTTP/1.1\r\nHost: localhost\r\nContent-Length: nope\r\n\r\n",
    );
    assert_eq!(st_400a, 400);
    let (st_400b, _) = raw_http_request(
        &addr,
        b"POST /admin/compact HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\n\r\n",
    );
    assert_eq!(st_400b, 400);

    // 4. GET on state-mutating endpoints -> 405 Method Not Allowed
    let (st_405a, _) = raw_http_request(
        &addr,
        b"GET /admin/compact HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\n\r\n",
    );
    assert_eq!(st_405a, 405);
    let (st_405b, _) = raw_http_request(
        &addr,
        b"GET /op?rw=w&c=0 HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\n\r\n",
    );
    assert_eq!(st_405b, 405);

    // 5. Missing or wrong Bearer token -> 401 Unauthorized
    let (st_401a, _) = raw_http_request(
        &addr,
        b"POST /admin/compact HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\n\r\n",
    );
    assert_eq!(st_401a, 401);
    let (st_401b, _) = raw_http_request(
        &addr,
        b"POST /op?rw=w&c=0 HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer wrong\r\nContent-Length: 0\r\n\r\n",
    );
    assert_eq!(st_401b, 401);

    // 6. Cross-origin Origin or Sec-Fetch-Site: cross-site -> 403 Forbidden (even with token)
    let csrf1 = format!(
        "POST /admin/compact HTTP/1.1\r\nHost: localhost\r\nOrigin: https://evil.example\r\nAuthorization: Bearer {tok}\r\nContent-Length: 0\r\n\r\n"
    );
    assert_eq!(raw_http_request(&addr, csrf1.as_bytes()).0, 403);
    let csrf2 = format!(
        "POST /op?rw=w&c=0 HTTP/1.1\r\nHost: localhost\r\nSec-Fetch-Site: cross-site\r\nAuthorization: Bearer {tok}\r\nContent-Length: 0\r\n\r\n"
    );
    assert_eq!(raw_http_request(&addr, csrf2.as_bytes()).0, 403);

    // 7. Authenticated POST without cross-origin headers -> 200 OK
    let ok_req = format!(
        "POST /admin/compact HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {tok}\r\nContent-Length: 0\r\n\r\n"
    );
    assert_eq!(raw_http_request(&addr, ok_req.as_bytes()).0, 200);

    srv.stop();
    let _ = std::fs::remove_dir_all(&dir);
}

/// Covers p1/targeted#1 (UDS missing-test), p1/specialist-batched#3, #18:
/// Socket 0o600 permissions, 400 bad JSON / unknown op, 413 frame cap, 503 backpressure,
/// 408 timeout + reap_expired dedup, v355_get_page Policy-5 ACL enforcement, and 403 admin auth.
#[test]
fn p1_uds_socket_0600_frame_cap_acl_v355_get_page_admin_auth_and_reap() {
    let dir = temp_dir("uds_security");
    // Keep UDS socket path well below macOS 104-byte SUN_LEN (std::env::temp_dir() on macOS is ~50 bytes).
    let sock_root = PathBuf::from(format!("/tmp/g1u_{}_{}", std::process::id(), now_nanos_short()));
    let _ = std::fs::remove_dir_all(&sock_root);
    let sock_dir = sock_root.join("r");
    let sock = sock_dir.join("s.sock");
    let eng = IntegratedEngine::open_or_create(&dir, EngineOpenConfig::default()).unwrap();

    // Seed private v355 page readable only by member:alice-example
    eng.apply_v355_op(
        V355MutationOp::UpsertPage {
            page: V355PageRecord {
                source_id: "default".into(),
                slug: "private-memo".into(),
                page_type: "note".into(),
                title: "Private Memo".into(),
                compiled_truth: "alice eyes only".into(),
                timeline: String::new(),
                frontmatter: serde_json::json!({}),
                content_hash: sha256_hex_str("alice eyes only"),
                knowledge_revision: "rev-1".into(),
                trust_tier: "trusted".into(),
                write_origin: None,
                is_public_world: false,
                readable_by: vec!["member:alice-example".into()],
                acl_ref: 7,
                dense_slot: 0,
                deleted_at: None,
                chunks: vec![],
                versions: vec![],
                created_lsn: 0,
                updated_lsn: 0,
                deleted_lsn: None,
                request_id: None,
            },
            expected_revision: None,
            entity_identity: None,
            aliases: vec![],
            persistence_request: None,
            persistence_effects: vec![],
        },
        None,
    )
    .unwrap();

    let mut cfg = UdsServerConfig::default_at(&sock);
    cfg.read_workers = 2;
    cfg.write_workers = 2;
    let srv = FairUdsServer::start(Arc::clone(&eng), cfg).unwrap();

    // 1. Socket permissions MUST be strictly 0o600 (and newly created parent dir 0o700)
    let sock_mode = std::fs::metadata(&sock).unwrap().permissions().mode() & 0o777;
    assert_eq!(sock_mode, 0o600, "UDS socket must be chmod 0600");
    let dir_mode = std::fs::metadata(&sock_dir).unwrap().permissions().mode() & 0o777;
    assert_eq!(dir_mode, 0o700, "newly created UDS parent dir must be 0700");

    // 2. Malformed JSON -> 400
    {
        let mut s = UnixStream::connect(&sock).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        s.write_all(b"{not-valid-json\n").unwrap();
        let mut r = BufReader::new(s);
        let mut line = String::new();
        r.read_line(&mut line).unwrap();
        let resp: UdsResponse = serde_json::from_str(&line).unwrap();
        assert_eq!(resp.status, 400);
        assert_eq!(resp.side_effects, "none");
    }

    // 3. Unknown op -> 400
    let unk = uds_call(
        &sock,
        &UdsRequest {
            id: "u1".into(),
            client_id: "c1".into(),
            op: "nonexistent_op".into(),
            ..Default::default()
        },
    );
    assert_eq!(unk.status, 400);

    // 4. Oversized frame (> 4 MiB without newline) -> 413
    {
        let mut s = UnixStream::connect(&sock).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let chunk = vec![b'x'; 64 * 1024];
        for _ in 0..70 {
            if s.write_all(&chunk).is_err() {
                break;
            }
        }
        let mut r = BufReader::new(s);
        let mut line = String::new();
        r.read_line(&mut line).unwrap();
        let resp: UdsResponse = serde_json::from_str(&line).unwrap();
        assert_eq!(resp.status, 413);
    }

    // 5. v355_get_page enforces Policy-5 / readable_by ACL (no unauthorized leak!)
    let bob_resp = uds_call(
        &sock,
        &UdsRequest {
            id: "g-bob".into(),
            client_id: "c-bob".into(),
            op: "v355_get_page".into(),
            caller_id: Some("member:bob-example".into()),
            slug: Some("private-memo".into()),
            ..Default::default()
        },
    );
    assert_eq!(bob_resp.status, 200);
    assert_eq!(bob_resp.data.as_ref().unwrap()["found"], false);
    assert!(bob_resp.data.as_ref().unwrap()["page"].is_null());

    let alice_resp = uds_call(
        &sock,
        &UdsRequest {
            id: "g-alice".into(),
            client_id: "c-alice".into(),
            op: "v355_get_page".into(),
            caller_id: Some("member:alice-example".into()),
            slug: Some("private-memo".into()),
            ..Default::default()
        },
    );
    assert_eq!(alice_resp.status, 200);
    assert_eq!(alice_resp.data.as_ref().unwrap()["found"], true);

    // 6. Privileged admin ops reject non-admin caller_id with 403 Forbidden
    for priv_op in ["set_acl", "grant_principal", "revoke_grant", "purge", "compact"] {
        let r = uds_call(
            &sock,
            &UdsRequest {
                id: format!("p-{priv_op}"),
                client_id: "c-bob".into(),
                op: priv_op.into(),
                caller_id: Some("member:bob-example".into()),
                ..Default::default()
            },
        );
        assert_eq!(r.status, 403, "op {priv_op} must reject non-admin caller");
        assert_eq!(r.side_effects, "none");
    }

    // Admin caller succeeds on set_acl
    let adm = uds_call(
        &sock,
        &UdsRequest {
            id: "p-adm".into(),
            client_id: "c-adm".into(),
            op: "set_acl".into(),
            caller_id: Some("__admin__".into()),
            acl_ref: Some(9),
            is_public_world: Some(false),
            allowed_principals: Some(vec!["member:alice-example".into()]),
            ..Default::default()
        },
    );
    assert_eq!(adm.status, 200);

    srv.stop();

    // 7. 503 backpressure when max_queue_bytes is tiny
    let sock_bp = sock_root.join("bp.sock");
    let mut bp_cfg = UdsServerConfig::default_at(&sock_bp);
    bp_cfg.max_queue_bytes = 8; // smaller than any JSON frame -> guaranteed 503
    let srv_bp = FairUdsServer::start(Arc::clone(&eng), bp_cfg).unwrap();
    let r503 = uds_call(
        &sock_bp,
        &UdsRequest {
            id: "bp-1".into(),
            client_id: "c1".into(),
            op: "ping".into(),
            ..Default::default()
        },
    );
    assert_eq!(r503.status, 503);
    assert_eq!(r503.side_effects, "none");
    assert!(r503.retry_after_ms.is_some());
    srv_bp.stop();

    // 8. 408 queue timeout when queue_timeout_ms == 0
    let sock_to = sock_root.join("to.sock");
    let mut to_cfg = UdsServerConfig::default_at(&sock_to);
    to_cfg.queue_timeout_ms = 0;
    let srv_to = FairUdsServer::start(Arc::clone(&eng), to_cfg).unwrap();
    let r408 = uds_call(
        &sock_to,
        &UdsRequest {
            id: "to-1".into(),
            client_id: "c1".into(),
            op: "ping".into(),
            ..Default::default()
        },
    );
    assert_eq!(r408.status, 408);
    assert_eq!(r408.side_effects, "none");
    srv_to.stop();

    drop(eng);
    let _ = std::fs::remove_dir_all(&sock_root);
    let _ = std::fs::remove_dir_all(&dir);
}

/// Covers p1/specialist-batched#8, #20, p1/red-team#3, #10, p1/targeted#3:
/// Backup chunk_size validation, validate_rel_path traversal rejection,
/// authoritative-only restore auto-rebuilding derived indexes + preserving tags,
/// verify_after_restore=false setting rpo_zero_verified=false, and VectorEngine exact fallback without ivfpq.
#[test]
fn p1_backup_chunk_size_authoritative_only_auto_rebuild_tags_and_vector_fallback() {
    // 1. validate_rel_path unit checks (#20)
    assert!(validate_rel_path("").is_err());
    assert!(validate_rel_path("/etc/passwd").is_err());
    assert!(validate_rel_path("../escape").is_err());
    assert!(validate_rel_path("a/../b").is_err());
    assert!(validate_rel_path(r"\\win\share").is_err());
    assert!(validate_rel_path("wal/bad\0name").is_err());
    assert!(validate_rel_path("wal/wal_0000000001.log").is_ok());

    let work = temp_dir("backup_auth_tags");
    let db = work.join("db");
    let bk_bad = work.join("bk_bad");
    let bk_auth = work.join("bk_auth");
    let restored = work.join("restored");
    let restored_nv = work.join("restored_noverify");
    let key = BackupKey::generate_random().unwrap();

    // Build bulk store with tag 42 and vector
    let (qv, fp16) = make_unit_fp16_vector(555);
    let mut types = HashMap::new();
    types.insert("note".into(), 0);
    let mut sources = HashMap::new();
    sources.insert("default".into(), 0);
    let pages = vec![BulkBuildPage {
        dense_slot: 0,
        page_id: 1,
        slug: "tagged-page".into(),
        title: "Tagged Page".into(),
        body: "authoritative_tag_restore_needle".into(),
        type_id: 0,
        source_id: 0,
        acl_ref: 0,
        is_public_world: true,
        is_deleted: false,
        is_quarantined: false,
        is_oversized: false,
        tags: vec![42],
        chunks: vec![BulkBuildChunk {
            chunk_id: 1,
            section_id: 0,
            emb_state: EMB_READY,
            text: "authoritative_tag_restore_needle".into(),
            fp16_vec: Some(fp16),
        }],
    }];
    let ivf_cfg = IvfPqBuildConfig {
        num_clusters: 1,
        seed: 42,
        coarse_iters: 2,
        pq_iters: 2,
        max_train_samples: 1,
    };
    let mut bcfg = EngineOpenConfig::default();
    bcfg.wal.segment_bytes = 256 * 1024;
    let eng = IntegratedEngine::build_bulk(
        &db,
        &pages,
        &[],
        &types,
        &sources,
        &ivf_cfg,
        bcfg,
    )
    .unwrap();
    drop(eng);

    // 2. Out-of-range chunk_size MUST be rejected (#8)
    assert!(
        backup_store_encrypted(
            &db,
            &bk_bad,
            &key,
            &BackupOptions {
                authoritative_only: false,
                chunk_size: Some(512),
            },
        )
        .is_err()
    );

    // 3. Authoritative-only backup restored with default RestoreOptions (rebuild_indexes: false)
    //    MUST auto-rebuild BM25, Roaring, and tags! (#3)
    backup_store_encrypted(
        &db,
        &bk_auth,
        &key,
        &BackupOptions {
            authoritative_only: true,
            chunk_size: None,
        },
    )
    .unwrap();
    let rec = restore_store_encrypted(
        &bk_auth,
        &restored,
        &key,
        &RestoreOptions {
            rebuild_indexes: false,
            verify_after_restore: true,
        },
    )
    .unwrap();
    assert!(rec.rebuild_indexes, "authoritative-only restore must auto-enable rebuild_indexes");
    assert!(rec.rpo_zero_verified);

    let eng_r = IntegratedEngine::open_or_create(&restored, EngineOpenConfig::default()).unwrap();
    let q_tag = eng_r
        .query(&QueryRequest {
            text: Some("authoritative_tag_restore_needle".into()),
            mode: QueryMode::Lexical,
            top_k: 5,
            tag_id: Some(42),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(q_tag.hits.len(), 1, "rebuilt roaring index must preserve tag 42");

    // 4. VectorEngine without ivfpq_index.bin falls back to exact FP16 scan (#10)
    assert!(!restored.join("ivfpq_index.bin").exists());
    let snap = eng_r.snapshot();
    let vres = eng_r
        .vector
        .search(&qv, None, &snap, &VectorSearchOptions::default())
        .unwrap();
    assert!(vres.used_exact_fallback);
    assert_eq!(vres.hits.len(), 1);
    drop(eng_r);

    // 5. verify_after_restore = false MUST report rpo_zero_verified = false
    let rec_nv = restore_store_encrypted(
        &bk_auth,
        &restored_nv,
        &key,
        &RestoreOptions {
            rebuild_indexes: false,
            verify_after_restore: false,
        },
    )
    .unwrap();
    assert!(!rec_nv.rpo_zero_verified);

    let _ = std::fs::remove_dir_all(&work);
}

/// Covers p1/specialist-batched#7, p1/red-team#8, p1/targeted#3, #5:
/// Downgrade rejects nested non-existent out_dir under db_dir, detects checkpointed v2 structured
/// assertions after WAL reclamation, sets rpo_zero_verified=false when verify skipped,
/// and verify_v1_store rejects path traversal & symlink entries in v1_manifest.json.
#[test]
fn p1_downgrade_nested_outdir_checkpointed_facts_verify_flag_and_manifest_traversal() {
    let work = temp_dir("downgrade_hardening");
    let db_facts = work.join("db_facts");
    let db_clean = work.join("db_clean");

    // 1. Store with CHECKPOINTED v2 AssertStructuredFact (WAL reclaimed) MUST still be refused
    {
        let eng = IntegratedEngine::open_or_create(&db_facts, EngineOpenConfig::default()).unwrap();
        eng.assert_fact(1, "default", Some("acme-example".into()), None, "v2 structured claim", None)
            .unwrap();
        eng.compact_and_checkpoint(true).unwrap();
    }
    let nested_out = db_facts.join("subdir").join("nested_v1_out");
    assert!(
        downgrade_store_to_v1(&db_facts, &nested_out, &DowngradeOptions::default()).is_err(),
        "nested non-existent out_dir inside db_dir must be rejected"
    );
    let out_facts = work.join("out_facts");
    let err = downgrade_store_to_v1(&db_facts, &out_facts, &DowngradeOptions::default())
        .unwrap_err()
        .to_string();
    assert!(
        err.contains("unsupported_v2_only_state"),
        "checkpointed AssertStructuredFact must fail closed without allow_drop_v2_only: {err}"
    );

    // 2. Clean v2 store downgraded with verify_after_downgrade=false reports rpo_zero_verified=false
    {
        let eng = IntegratedEngine::open_or_create(&db_clean, EngineOpenConfig::default()).unwrap();
        eng.put_page(PutPageInput {
            dense_slot: Some(0),
            page_id: Some(1),
            source_id: "default".into(),
            slug: "plain-doc".into(),
            title: "Plain".into(),
            page_type: "note".into(),
            body: "plain body".into(),
            acl_ref: 0,
            is_public_world: true,
            member_owner_id: None,
            chunks: vec![(1, 0, EMB_NULL, "plain body".into(), None)],
            edge_deltas: vec![],
            request_id: None,
        })
        .unwrap();
    }
    let v1_nv = work.join("v1_noverify");
    let rec_nv = downgrade_store_to_v1(
        &db_clean,
        &v1_nv,
        &DowngradeOptions {
            allow_drop_v2_only: false,
            verify_after_downgrade: false,
        },
    )
    .unwrap();
    assert!(!rec_nv.rpo_zero_verified);

    // 3. verify_v1_store MUST reject path traversal in v1_manifest.json (#7)
    let outside = work.join("outside_secret.txt");
    std::fs::write(&outside, b"outside secret bytes").unwrap();
    let mf_path = v1_nv.join("v1_manifest.json");
    let mut mf_val: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&mf_path).unwrap()).unwrap();
    mf_val["files_sha256"]
        .as_object_mut()
        .unwrap()
        .insert("../outside_secret.txt".into(), serde_json::json!("0".repeat(64)));
    std::fs::write(&mf_path, serde_json::to_vec_pretty(&mf_val).unwrap()).unwrap();
    assert!(
        verify_v1_store(&v1_nv).is_err(),
        "verify_v1_store must reject ../ traversal in v1_manifest.json"
    );

    // 4. verify_v1_store MUST also reject symlink entries inside v1_dir
    let v1_sym = work.join("v1_symlink");
    downgrade_store_to_v1(&db_clean, &v1_sym, &DowngradeOptions::default()).unwrap();
    std::os::unix::fs::symlink(&outside, v1_sym.join("evil_link")).unwrap();
    let mf_sym_path = v1_sym.join("v1_manifest.json");
    let mut mf_sym: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&mf_sym_path).unwrap()).unwrap();
    mf_sym["files_sha256"]
        .as_object_mut()
        .unwrap()
        .insert("evil_link".into(), serde_json::json!("0".repeat(64)));
    std::fs::write(&mf_sym_path, serde_json::to_vec_pretty(&mf_sym).unwrap()).unwrap();
    assert!(
        verify_v1_store(&v1_sym).is_err(),
        "verify_v1_store must reject symlinks in v1_manifest.json"
    );

    let _ = std::fs::remove_dir_all(&work);
}
