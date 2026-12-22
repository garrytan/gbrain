//! Privacy, format, codec and concurrency invariants carried over from the retired first Rust
//! engine (tag `archive/legacy-rust-engine`). The id above each test names the invariant it keeps.

mod archived_support;

use archived_support::*;
use gbrain_contract::{
    ContractError, DerivedViewKind, DurableFs, IncompleteReason, Lsn, PredicateState,
    StoreFormatV1Meta, StoreFormatV2Meta, SupersedesEdgeOp, TwoAxisCompletenessHeader,
    WAL_SEGMENT_HEADER_BYTES, WalChunkPayload, WalConsumerKind, WalConsumerSlot, WalConsumerState,
    WalOp, WriteRequestStatus, crc32c,
};
use gbrain_wal::codec::{decode_ops, encode_ops};
use gbrain_wal::{OsDurableFs, SimDiskFs, WalConfig, WalEngine, WalError};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

// ---------------------------------------------------------------------------
// Privacy
// ---------------------------------------------------------------------------

/// A page and a fact that carry `text` in every free-text field.
fn private_ops(slot: u32, text: &str) -> Vec<WalOp> {
    let mut put = page(slot, None, text);
    if let WalOp::PutPage { title, chunks, .. } = &mut put {
        *title = text.into();
        chunks.push(WalChunkPayload {
            chunk_id: 1,
            section_id: 0,
            emb_state: 0,
            text: text.into(),
        });
    }
    vec![put, fact(9, text, None)]
}

fn purges(slot: u32) -> Vec<WalOp> {
    let page = WalOp::PurgePage {
        dense_slot: slot,
        page_id: u64::from(slot) + 1,
        purged_at_us: 8,
        request_id: None,
    };
    let fact = WalOp::PurgeFact {
        source_id: "default".into(),
        subject: Some("companies/acme-example".into()),
        fingerprint_v2: [2; 32],
        fingerprint_v1: Some([1; 32]),
        legacy_prefix_16hex: None,
        purged_at_us: 8,
        request_id: None,
    };
    vec![page, fact]
}

// P-017: access that was taken away stays taken away after a power loss, whichever of the two
// spellings of a member id was used.
#[test]
fn p017_a_revoked_grant_stays_revoked_after_a_power_loss() {
    const IDS: [&str; 2] = ["m-1", "member:m-1"];
    for revoked_id in IDS {
        for rule in [Some("7"), None] {
            let sim = Arc::new(SimDiskFs::new());
            let (wal, _) = open(sim.clone());
            wal.commit_op(grant("member:m-1", 7)).unwrap();
            wal.commit_op(revoke(revoked_id, rule)).unwrap();
            drop(wal);
            sim.crash_drop_unsynced();
            let (wal, _) = open(sim.clone());
            let (_, _, _, epoch, mask) = wal.snapshot_coords();
            assert_eq!(epoch, 2);
            for id in IDS {
                let what = format!("revoked {rule:?} for {revoked_id}, asked for {id}");
                assert!(mask.is_principal_revoked_since(id, 1), "{what}");
                assert!(mask.is_rule_grant_revoked_since(id, 7, 1), "{what}");
                let other_rule = mask.is_rule_grant_revoked_since(id, 8, 1);
                assert_eq!(other_rule, rule.is_none(), "{what}, other rule");
            }
            assert!(!mask.is_principal_revoked_since("m-2", 0));
            assert!(!mask.is_rule_grant_revoked_since("m-2", 7, 0));

            wal.commit_op(grant("m-1", 7)).unwrap();
            drop(wal);
            sim.crash_drop_unsynced();
            let mask = open(sim).0.snapshot_coords().4;
            for id in IDS {
                assert!(!mask.is_rule_grant_revoked_since(id, 7, 1), "granted again");
            }
        }
    }
}

// P-026: once a purge and a scrub report success, the purged text is in no file.
#[test]
fn p026_purged_text_is_gone_from_every_file_after_a_scrub() {
    const TEXT: &str = "PURGED-CLAIM-7f3a";
    let dir = TempDir::new("purge");
    let fs = Arc::new(OsDurableFs::new(&dir.0).unwrap());
    let (wal, _) = open(fs.clone());
    wal.commit_ops_atomic(private_ops(1, TEXT)).unwrap();
    assert!(
        !holding(&tree(&dir.0), TEXT).is_empty(),
        "the text was saved"
    );
    wal.commit_ops_atomic(purges(1)).unwrap();
    checkpoint_and_scrub(&wal).unwrap();
    assert_eq!(holding(&tree(&dir.0), TEXT), Vec::<String>::new());
    drop(wal);
    let (_, rec) = open(fs);
    assert_eq!(holding(&tree(&dir.0), TEXT), Vec::<String>::new());
    for (_, op) in &rec.recovered_ops {
        assert!(!contains(&encode_ops(std::slice::from_ref(op)), TEXT));
    }
}

// P-026: a scrub that failed must say so while the purged text is still in a file, and a later
// scrub must still be able to remove it.
#[test]
fn p026_a_scrub_that_leaves_purged_text_behind_reports_an_error() {
    const TEXT: &str = "PURGED-CLAIM-7f3a";
    let mut left_behind = 0;
    for only_one_call in [true, false] {
        for n in 0.. {
            let sim = Arc::new(SimDiskFs::new());
            let fs = FaultFs::new(sim.clone());
            let (wal, _) = open(fs.clone());
            wal.commit_ops_atomic(private_ops(1, TEXT)).unwrap();
            wal.commit_ops_atomic(purges(1)).unwrap();
            let calls = Arc::new(AtomicU64::new(0));
            let seen = Arc::clone(&calls);
            fs.on(move |io, _| {
                let i = if io == Io::Read {
                    u64::MAX
                } else {
                    seen.fetch_add(1, Ordering::SeqCst)
                };
                let hit = i == n || (i > n && !only_one_call && io != Io::Read);
                if hit { Act::Fail } else { Act::Pass }
            });
            let result = checkpoint_and_scrub(&wal);
            drop(wal);
            let what = format!("call {n} failed, only_one_call={only_one_call}: {result:?}");
            let left = holding(&files(&*sim), TEXT);
            assert!(result.is_err() || left.is_empty(), "{what}: {left:?}");
            left_behind += left.len();

            sim.crash_drop_unsynced();
            let _ = sim.remove_file(Path::new(POISON));
            sim.sync_dir(Path::new("")).unwrap();
            let (wal, _) = open(sim.clone());
            checkpoint_and_scrub(&wal).unwrap();
            assert_eq!(holding(&files(&*sim), TEXT), Vec::<String>::new(), "{what}");
            if calls.load(Ordering::SeqCst) <= n {
                break;
            }
        }
    }
    assert!(left_behind > 0, "no failure ever left the text behind");
}

// P-033: an error never repeats private text, because errors are logged and shown.
#[test]
fn p033_errors_never_repeat_private_text() {
    const TEXT: &str = "SECRET-9c1e";
    let mut errors: Vec<(String, WalError)> = Vec::new();
    let sim = Arc::new(SimDiskFs::new());
    let fs = FaultFs::new(sim.clone());
    let (wal, _) = open(fs.clone());
    let private = |change: &dyn Fn(&mut WalOp)| {
        let mut ops = private_ops(1, TEXT);
        ops.push(WalOp::UpdatePolicy {
            acl_ref: 3,
            policy_json: format!("{{\"who\":\"{TEXT}\"}}"),
            is_public_world: false,
            affected_slots: vec![],
            new_policy_epoch: 0,
        });
        if let WalOp::PutPage { slug, .. } = &mut ops[0] {
            *slug = format!("notes/{TEXT}");
        }
        ops.iter_mut().for_each(change);
        ops
    };
    let keep = |_: &mut WalOp| {};
    let bad_slug = |op: &mut WalOp| {
        if let WalOp::PutPage { slug, .. } = op {
            *slug = format!("../{TEXT}");
        }
    };
    let bad_id = |op: &mut WalOp| {
        if let WalOp::PutPage { page_id, .. } = op {
            *page_id = 0;
        }
    };
    let bad_dates = |op: &mut WalOp| {
        if let WalOp::AssertStructuredFact { record, .. } = op {
            (record.valid_from_us, record.valid_until_us) = (Some(2), Some(2));
        }
    };
    let bad_completeness = |op: &mut WalOp| {
        if let WalOp::AssertStructuredFact { record, .. } = op {
            record.completeness.structured_evidence_completeness = false;
        }
    };
    type Change<'a> = &'a dyn Fn(&mut WalOp);
    let changes: [(&str, Change); 4] = [
        ("slug", &bad_slug),
        ("page id", &bad_id),
        ("dates", &bad_dates),
        ("completeness", &bad_completeness),
    ];
    for (name, change) in changes {
        let err = wal.commit_ops_grouped(private(change)).unwrap_err();
        errors.push((format!("grouped, bad {name}"), err));
        let err = wal.commit_ops_atomic(private(change)).unwrap_err();
        errors.push((format!("atomic, bad {name}"), err));
    }
    wal.commit_ops_atomic(private(&keep)).unwrap();
    wal.commit_op(page(2, Some("r-1"), TEXT)).unwrap();
    let reused = page(2, Some("r-1"), &format!("{TEXT} again"));
    let err = wal.commit_op(reused.clone()).unwrap_err();
    assert!(matches!(err, WalError::IdempotencyConflict(_)), "{err}");
    errors.push(("reused request id".into(), err));
    let err = wal.commit_ops_atomic(vec![reused]).unwrap_err();
    errors.push(("reused request id, atomic".into(), err));
    let saved = files(&*sim);

    fs.on(|io, path| match io {
        Io::Write if is_log(path) => Act::Fail,
        _ => Act::Pass,
    });
    let err = wal.commit_ops_grouped(private(&keep)).unwrap_err();
    assert!(matches!(err, WalError::OutcomeUnknown { .. }), "{err}");
    errors.push(("failed write".into(), err));
    let err = wal.commit_ops_atomic(private(&keep)).unwrap_err();
    assert!(matches!(err, WalError::Poisoned(_)), "{err}");
    errors.push(("after a failed write".into(), err));
    assert!(sim.exists(Path::new(POISON)));
    assert!(!contains(&sim.read_all(Path::new(POISON)).unwrap(), TEXT));
    let err = refusal(sim, cfg(8192), "poisoned store");
    errors.push(("opening a poisoned store".into(), err));

    let bytes = encode_ops(&private(&keep));
    for len in 0..bytes.len() {
        let err = decode_ops(&bytes[..len], 3).unwrap_err();
        errors.push((format!("ops cut at {len}"), err.into()));
    }
    let first_text = saved[SEG1]
        .windows(TEXT.len())
        .position(|w| w == TEXT.as_bytes());
    for at in [70, first_text.unwrap()] {
        let mut damaged = saved.clone();
        damaged.get_mut(SEG1).unwrap()[at] ^= 1;
        let err = refusal(disk_with(&damaged), cfg(8192), "damaged log");
        errors.push((format!("log damaged at {at}"), err));
    }
    for (what, err) in errors {
        let shown = format!("{err} {err:?}");
        assert!(!shown.contains(TEXT), "{what}: {shown}");
    }
}

/// A saved store with three writes, and its files.
fn three_writes(uuid: [u8; 16]) -> Files {
    let sim = Arc::new(SimDiskFs::new());
    let (wal, _) = WalEngine::open_or_create(sim.clone(), cfg(4096), uuid).unwrap();
    for n in 1..=3 {
        wal.commit_op(page(n, Some(&format!("r-{n}")), "body"))
            .unwrap();
    }
    files(&*sim)
}

/// Opens a copy of `files` both ways. Both must refuse and change nothing.
fn refused_unchanged(what: &str, files_now: &Files) -> Vec<WalError> {
    let modes = [cfg(4096), read_only(4096)];
    let refuse = |config: WalConfig| {
        let what = format!("{what}, read_only={}", config.read_only);
        let sim = disk_with(files_now);
        let err = refusal(sim.clone(), config, &what);
        assert!(!matches!(err, WalError::Poisoned(_)), "{what}: {err}");
        assert_eq!(&files(&*sim), files_now, "{what}: files changed");
        err
    };
    modes.map(refuse).into()
}

fn changed(files: &Files, path: &str, change: impl FnOnce(&mut Vec<u8>)) -> Files {
    let mut files = files.clone();
    change(files.get_mut(path).unwrap());
    files
}

fn newer_only(errors: Vec<WalError>, what: &str) {
    for err in errors {
        let newer = matches!(
            err,
            WalError::Contract(ContractError::UnsupportedVersion { .. })
        );
        assert!(newer, "{what}: {err}");
    }
}

fn change_header(log: &mut [u8], change: impl FnOnce(&mut [u8])) {
    change(&mut log[..60]);
    let crc = crc32c(&log[..60]);
    log[60..64].copy_from_slice(&crc.to_le_bytes());
}

fn change_meta(meta: &mut [u8], change: impl FnOnce(&mut [u8])) {
    change(&mut meta[..64]);
    let crc = crc32c(&meta[..64]);
    meta[64..68].copy_from_slice(&crc.to_le_bytes());
}

// C-009: a store written by a newer version, or with a damaged header, is refused and left
// exactly as it was.
#[test]
fn c009_a_newer_or_damaged_store_is_refused_and_left_alone() {
    let good = three_writes(UUID);
    let newer = [
        changed(&good, META, |m| change_meta(m, |m| m[19] = b'3')),
        changed(&good, META, |m| change_meta(m, |m| m[20] = 3)),
        changed(&good, SEG1, |s| change_header(s, |h| h[8] = 3)),
    ];
    for (i, files) in newer.iter().enumerate() {
        let what = format!("newer version {i}");
        newer_only(refused_unchanged(&what, files), &what);
    }
    for (path, header) in [
        (META, StoreFormatV2Meta::ENCODED_BYTES),
        (SEG1, WAL_SEGMENT_HEADER_BYTES),
    ] {
        for at in 0..header {
            let what = format!("{path} with byte {at} changed");
            refused_unchanged(&what, &changed(&good, path, |b| b[at] ^= 0x20));
            let what = format!("{path} cut to {at} bytes");
            refused_unchanged(&what, &changed(&good, path, |b| b.truncate(at)));
        }
    }
    let (_, rec) = open(disk_with(&good));
    assert_eq!(rec.recovered_ops.len(), 3, "the untouched store opens");
}

// C-009: the version of the segment manifest and the segment flags count as well. A flag this
// version does not know may change what the bytes after it mean.
#[test]
fn c009_a_newer_segment_manifest_or_an_unknown_segment_flag_is_refused() {
    let good = three_writes(UUID);
    let manifest = changed(&good, META, |m| change_meta(m, |m| m[24] = 4));
    newer_only(
        refused_unchanged("segment manifest 4", &manifest),
        "segment manifest 4",
    );
    for bit in 1..32 {
        let flag = (1_u32 << bit).to_le_bytes();
        let flagged = changed(&good, SEG1, |s| {
            change_header(s, |h| (0..4).for_each(|i| h[52 + i] |= flag[i]));
        });
        refused_unchanged(&format!("segment flag bit {bit}"), &flagged);
    }
}

// C-010: a log or a header copied in from another store is refused, and a store keeps its own
// identity whatever the caller passes.
#[test]
fn c010_files_of_another_store_are_refused() {
    let (a, b) = (three_writes([1; 16]), three_writes([2; 16]));
    for path in [SEG1, META] {
        let mixed = changed(&a, path, |bytes| bytes.clone_from(&b[path]));
        for err in refused_unchanged(path, &mixed) {
            let foreign = matches!(err, WalError::Contract(ContractError::StoreUuidMismatch));
            assert!(foreign, "{path}: {err}");
        }
    }
    let sim = disk_with(&a);
    let (wal, rec) = WalEngine::open_or_create(sim.clone(), cfg(4096), [2; 16]).unwrap();
    assert_eq!(rec.format_meta.store_uuid, [1; 16]);
    assert_eq!(rec.recovered_ops.len(), 3);
    wal.commit_op(page(4, None, "four")).unwrap();
    assert_eq!(files(&*sim)[META], a[META], "the identity is not rewritten");
}

/// Every call that would write must be refused.
fn writes_refused(wal: &WalEngine) {
    let op = || vec![page(9, Some("late"), "late")];
    let results = [
        wal.commit_ops_grouped(op()).map(|_| ()),
        wal.commit_ops_atomic(op()).map(|_| ()),
        wal.mark_checkpointed(wal.durable_lsn(), 1).map(|_| ()),
        wal.physical_scrub_wal(wal.checkpoint_lsn()).map(|_| ()),
        wal.downgrade_to_v1(3).map(|_| ()),
    ];
    for (i, result) in results.iter().enumerate() {
        assert!(result.is_err(), "write call {i} was accepted");
    }
}

// C-011: a read-only open changes nothing on disk, however much there is to clean up.
#[test]
fn c011_a_read_only_open_changes_nothing() {
    let mut messy = three_writes(UUID);
    let log = messy.get_mut(SEG1).unwrap();
    let end = log_end(log);
    log[end..end + 40].fill(0xEE);
    messy.insert("wal/wal-tmp-9.log".into(), vec![7; 30]);

    let sim = disk_with(&messy);
    let fs = FaultFs::new(sim.clone());
    let changes = fs.power_off_at(u64::MAX);
    let synced = sim.sync_count();
    let (wal, rec) = try_open(fs, read_only(4096)).unwrap();
    assert!(rec.torn_tail_fenced);
    assert_eq!(rec.recovered_ops.len(), 3);
    writes_refused(&wal);
    assert_eq!(changes.load(Ordering::SeqCst), 0, "calls that change files");
    assert_eq!(sim.sync_count(), synced);
    assert_eq!(files(&*sim), messy);

    let dir = TempDir::new("read-only");
    let os = Arc::new(OsDurableFs::new(&dir.0).unwrap());
    for (path, bytes) in &messy {
        put_file(&*os, path, bytes);
    }
    let before = tree(&dir.0);
    let (wal, rec) = try_open(os, read_only(4096)).unwrap();
    assert_eq!(rec.recovered_ops.len(), 3);
    writes_refused(&wal);
    assert_eq!(tree(&dir.0), before);

    let empty = Arc::new(SimDiskFs::new());
    refusal(empty.clone(), read_only(4096), "empty disk");
    assert_eq!(files(&*empty), Files::new());

    let (_, rec) = try_open(sim.clone(), cfg(4096)).unwrap();
    assert_eq!(rec.recovered_ops.len(), 3);
    assert_ne!(files(&*sim), messy, "a normal open does clean up");
}

/// One or more ops of every kind, with the extreme values of each field, once with a request id
/// and once without.
fn every_op() -> Vec<WalOp> {
    let mut all = Vec::new();
    for id in [None, Some("id-ü-")] {
        let mut next = 0;
        let mut request_id = || {
            next += 1;
            id.map(|id| format!("{id}{next}"))
        };
        let some = id.is_some();
        let text = if some {
            "múlti-byte ✓ \0 \"text\"\n"
        } else {
            ""
        };
        let time = if some { i64::MAX } else { i64::MIN };
        let opt_text = some.then(|| text.to_string());
        let mut full = page(u32::MAX, None, text);
        if let WalOp::PutPage {
            page_id,
            title,
            page_type,
            is_public_world,
            member_owner_id,
            effective_date_us,
            revision,
            chunks,
            edge_deltas,
            request_id: request,
            payload_sha256,
            ..
        } = &mut full
        {
            *page_id = gbrain_contract::MAX_SAFE_INT;
            *title = text.into();
            *page_type = text.into();
            *is_public_world = some;
            member_owner_id.clone_from(&opt_text);
            *effective_date_us = time;
            *revision = u64::MAX;
            *request = request_id();
            *payload_sha256 = some.then(|| "ab".repeat(32));
            if some {
                let chunk = |chunk_id, emb_state, text: &str| WalChunkPayload {
                    chunk_id,
                    section_id: u16::MAX,
                    emb_state,
                    text: text.into(),
                };
                *chunks = vec![chunk(0, 0, ""), chunk(u64::MAX, u8::MAX, text)];
                if let WalOp::MutateEdgesPacked { deltas, .. } = edges(None) {
                    *edge_deltas = deltas;
                }
            }
        }
        all.push(full);
        let mut assertion = fact(gbrain_contract::MAX_SAFE_INT, text, None);
        let partial = TwoAxisCompletenessHeader {
            structured_evidence_completeness: false,
            incomplete_reasons: vec![
                IncompleteReason::InterruptedPagination,
                IncompleteReason::PolicyFailClosed,
            ],
            as_of_us: Some(time),
            batch_run_id: Some(u64::MAX),
            batches_completed: 1,
            batches_expected: u32::MAX,
            ..complete()
        };
        if let WalOp::AssertStructuredFact {
            record,
            request_id: r,
        } = &mut assertion
        {
            *r = request_id();
            if some {
                record.predicate_state = PredicateState::Conflicting;
                record.supersedes = Some(1);
                record.source_markdown_slug.clone_from(&opt_text);
                (record.valid_from_us, record.valid_until_us) = (Some(i64::MIN), Some(i64::MAX));
                record.completeness = partial.clone();
            } else {
                (record.entity_slug, record.origin_dense_slot) = (None, None);
            }
        }
        all.push(assertion);
        all.extend([
            WalOp::DeletePage {
                dense_slot: u32::MAX,
                page_id: 1,
                deleted_at_us: time,
                request_id: request_id(),
            },
            WalOp::PurgePage {
                dense_slot: 0,
                page_id: 1,
                purged_at_us: time,
                request_id: request_id(),
            },
            WalOp::UpdatePolicy {
                acl_ref: u32::MAX,
                policy_json: text.into(),
                is_public_world: some,
                affected_slots: if some { vec![0, u32::MAX] } else { vec![] },
                new_policy_epoch: 0,
            },
            revoke("m-1", some.then_some("4294967295")),
            grant("member:m-1", u32::MAX),
            WalOp::MutateEdgesPacked {
                deltas: vec![],
                request_id: request_id(),
            },
            edges(request_id().as_deref()),
            WalOp::UpsertVectorChunk {
                chunk_id: u64::MAX,
                dense_slot: 0,
                vector_space_id: u32::MAX,
                vector_bytes: some.then(|| (0..2048).map(|i| i as u8).collect()),
            },
            WalOp::AddSupersedesEdge {
                edge: SupersedesEdgeOp {
                    newer_fact_id: 2,
                    older_fact_id: 1,
                    recorded_at_us: time,
                    valid_from_us: some.then_some(time),
                    reason: text.into(),
                },
                request_id: request_id(),
            },
            WalOp::WithdrawFact {
                source_id: text.into(),
                subject: opt_text.clone(),
                fingerprint_v2: [0xFF; 32],
                fingerprint_v1: [0; 32],
                legacy_prefix_16hex: opt_text.clone(),
                withdrawn_at_us: time,
                request_id: request_id(),
            },
            WalOp::PurgeFact {
                source_id: text.into(),
                subject: opt_text.clone(),
                fingerprint_v2: [0xFF; 32],
                fingerprint_v1: some.then_some([0; 32]),
                legacy_prefix_16hex: opt_text.clone(),
                purged_at_us: time,
                request_id: request_id(),
            },
            WalOp::RecordCompletenessCheckpoint {
                source_id: text.into(),
                header: if some { partial } else { complete() },
            },
            marker(DerivedViewKind::MetadataBitmaps, Lsn(1), u64::MAX),
            marker(DerivedViewKind::StorageCheckpoint, Lsn(0), 0),
            WalOp::V355Mutation {
                request_id: request_id(),
                payload_json: text.into(),
            },
        ]);
    }
    let kinds: BTreeSet<usize> = all.iter().map(kind).collect();
    assert_eq!(kinds, (0..KINDS).collect(), "a kind of op is missing here");
    all
}

const KINDS: usize = 15;

/// Has no catch-all arm, so a new kind of op does not build until `every_op` covers it.
fn kind(op: &WalOp) -> usize {
    match op {
        WalOp::PutPage { .. } => 0,
        WalOp::DeletePage { .. } => 1,
        WalOp::PurgePage { .. } => 2,
        WalOp::UpdatePolicy { .. } => 3,
        WalOp::RevokeGrant { .. } => 4,
        WalOp::GrantPrincipal { .. } => 5,
        WalOp::MutateEdgesPacked { .. } => 6,
        WalOp::UpsertVectorChunk { .. } => 7,
        WalOp::AssertStructuredFact { .. } => 8,
        WalOp::AddSupersedesEdge { .. } => 9,
        WalOp::WithdrawFact { .. } => 10,
        WalOp::PurgeFact { .. } => 11,
        WalOp::RecordCompletenessCheckpoint { .. } => 12,
        WalOp::CheckpointMarker { .. } => 13,
        WalOp::V355Mutation { .. } => 14,
    }
}

// C-012: a damaged file beside the log is refused, never read as empty, and nothing is changed.
#[test]
fn c012_a_damaged_sidecar_is_refused_and_left_alone() {
    let sim = Arc::new(SimDiskFs::new());
    let (wal, _) = try_open(sim.clone(), cfg(400)).unwrap();
    wal.commit_op(policy(3)).unwrap();
    for n in 1..=6 {
        wal.commit_op(page(n, Some(&format!("r-{n}")), &"x".repeat(200)))
            .unwrap();
    }
    wal.mark_checkpointed(wal.durable_lsn(), 1).unwrap();
    drop(wal);
    let good = files(&*sim);
    assert!(!good.contains_key(SEG1), "the first segment was reclaimed");
    for path in [RECEIPTS, POLICIES] {
        let half = good[path].len() / 2;
        for bytes in [&good[path][..half], b"{", b"null", b"[]", b""] {
            let what = format!("{path}: {}", String::from_utf8_lossy(bytes));
            let damaged = changed(&good, path, |b| *b = bytes.to_vec());
            refused_unchanged(&what, &damaged);
        }
        let mut missing = good.clone();
        missing.remove(path);
        refused_unchanged(&format!("{path} is missing"), &missing);
    }
    let (wal, _) = open(disk_with(&good));
    assert_eq!(status(&wal, "r-1"), WriteRequestStatus::Committed);
}

// C-012: damaged op bytes give an error, never a panic or a huge allocation.
#[test]
fn c012_damaged_op_bytes_never_panic_or_ask_for_huge_memory() {
    let mut rng = Rng::new(12);
    for op in every_op() {
        let bytes = encode_ops(std::slice::from_ref(&op));
        assert_eq!(decode_ops(&bytes, 1).unwrap(), std::slice::from_ref(&op));
        for len in 0..bytes.len() {
            assert!(decode_ops(&bytes[..len], 1).is_err(), "{op:?} cut at {len}");
        }
        for count in [0, 2, 1 << 20, u32::MAX as usize, usize::MAX] {
            assert!(decode_ops(&bytes, count).is_err(), "{op:?} count {count}");
        }
        for at in 0..bytes.len().saturating_sub(3).min(300) {
            let mut huge = bytes.clone();
            huge[at..at + 4].fill(0xFF);
            let _ = decode_ops(&huge, 1);
        }
        for _ in 0..500 {
            let mut damaged = bytes.clone();
            damaged[rng.below(bytes.len() as u64) as usize] ^= 1 + rng.below(255) as u8;
            let _ = decode_ops(&damaged, 1);
        }
    }
}

// C-012: one changed byte anywhere in the log is refused, or harmless, or takes only the last
// frame, which looks the same as a write cut short. It never gives a wrong op.
#[test]
fn c012_one_changed_byte_in_the_log_never_gives_a_wrong_op() {
    let good = three_writes(UUID);
    let (_, want) = open(disk_with(&good));
    let want = canons(&want.recovered_ops);
    let end = log_end(&good[SEG1]) + 8;
    let mut refused = 0;
    for at in 0..end {
        for bit in [0x01, 0x80] {
            let damaged = changed(&good, SEG1, |s| s[at] ^= bit);
            match try_open(disk_with(&damaged), cfg(4096)) {
                Err(WalError::Contract(_)) => refused += 1,
                Err(e) => panic!("byte {at}: {e}"),
                Ok((_, rec)) => {
                    let got = canons(&rec.recovered_ops);
                    let cut = rec.torn_tail_fenced && got == want[..2];
                    assert!(got == want || cut, "byte {at}: {} ops", got.len());
                }
            }
        }
    }
    assert!(refused > end, "{refused} of {} were refused", 2 * end);
}

// C-013: a downgrade cut short at any call leaves the old store complete, or a whole version 1
// header that this version refuses.
#[test]
fn c013_an_interrupted_downgrade_leaves_one_whole_format() {
    let (mut kept, mut downgraded) = (0, 0);
    for n in 0.. {
        let mut calls = 0;
        for random_flush in [false, true] {
            let sim = Arc::new(SimDiskFs::new());
            let fs = FaultFs::new(sim.clone());
            let (wal, _) = open(fs.clone());
            wal.commit_op(policy(3)).unwrap();
            wal.commit_op(revoke("m-1", None)).unwrap();
            wal.commit_op(page(1, Some("r-1"), "one")).unwrap();
            wal.mark_checkpointed(wal.durable_lsn(), 1).unwrap();
            let meta = sim.read_all(Path::new(META)).unwrap();
            let want = canons(&open(disk_with(&files(&*sim))).1.recovered_ops);
            let seen = fs.power_off_at(n);
            let done = wal.downgrade_to_v1(1).is_ok();
            calls = seen.load(Ordering::SeqCst);
            drop(wal);
            if random_flush {
                sim.crash_flush_random_subset(n);
            }
            sim.crash_drop_unsynced();
            let what = format!("call {n}, random_flush={random_flush}, done={done}");
            let now = sim.read_all(Path::new(META)).unwrap();
            if now == meta {
                assert!(!done, "{what}: reported done");
                let (_, rec) = open(sim);
                assert_eq!(canons(&rec.recovered_ops), want, "{what}");
                assert_eq!((rec.policy_epoch, rec.caller_grant_epoch), (1, 1));
                kept += 1;
            } else {
                StoreFormatV1Meta::decode(&now).unwrap_or_else(|e| panic!("{what}: {e}"));
                newer_only(vec![refusal(sim, cfg(8192), &what)], &what);
                downgraded += 1;
            }
        }
        if calls <= n {
            break;
        }
    }
    assert!(kept > 2 && downgraded > 2, "{kept} kept, {downgraded} not");
}

// C-019: with many writers at once, the lsn in each receipt names exactly the caller's own
// write, also after a power loss.
#[test]
fn c019_every_receipt_names_its_own_write_under_concurrency() {
    let sim = Arc::new(SimDiskFs::new());
    let (wal, _) = try_open(sim.clone(), cfg(16384)).unwrap();
    // Keeps every segment, so that every write can be compared afterwards.
    wal.register_consumer(WalConsumerSlot {
        consumer_id: "reader".into(),
        kind: WalConsumerKind::ReadOnlyReader,
        state: WalConsumerState::Active {
            acked_lsn: Lsn::ZERO,
            last_heartbeat_us: 0,
        },
    });
    let done = AtomicBool::new(false);
    let (sent, markers) = std::thread::scope(|s| {
        let wal = &wal;
        let stop = StopOnDrop(&done);
        let write = |t: u32| {
            let mut sent = Vec::new();
            for i in 0..50 {
                let ids: Vec<_> = (0..1 + i % 3).map(|k| format!("w{t}-{i}-{k}")).collect();
                let ops: Vec<_> = ids
                    .iter()
                    .map(|id| page(t * 1000 + i, Some(id), &format!("body of {id}")))
                    .collect();
                let receipt = match (t + i) % 2 {
                    0 => wal.commit_ops_grouped(ops.clone()),
                    _ => wal.commit_ops_atomic(ops.clone()),
                };
                sent.push((ids, ops, receipt.unwrap().lsn));
            }
            sent
        };
        let writers: Vec<_> = (0..8).map(|t| s.spawn(move || write(t))).collect();
        let checkpoints = s.spawn(|| {
            let mut markers = 0;
            while !done.load(Ordering::SeqCst) {
                wal.mark_checkpointed(wal.durable_lsn(), 1).unwrap();
                markers += 1;
                std::thread::sleep(Duration::from_millis(1));
            }
            markers
        });
        let sent: Vec<_> = writers
            .into_iter()
            .flat_map(|w| w.join().unwrap())
            .collect();
        drop(stop);
        (sent, checkpoints.join().unwrap())
    });
    drop(wal);
    sim.crash_drop_unsynced();
    let (wal, rec) = try_open(sim, cfg(16384)).unwrap();
    let kept: BTreeMap<u64, Vec<u8>> = canons(&rec.recovered_ops).into_iter().collect();
    let mut lsns = BTreeSet::new();
    for (ids, ops, last) in sent {
        let first = last.get() + 1 - ops.len() as u64;
        for (lsn, op) in (first..).zip(&ops) {
            assert!(lsns.insert(lsn), "lsn {lsn} was given to two writes");
            assert_eq!(kept.get(&lsn), Some(&canon(op)), "lsn {lsn}");
        }
        for id in ids {
            let receipt = wal.get_write_request(&id);
            assert_eq!(receipt.status, WriteRequestStatus::Committed, "{id}");
            assert_eq!(receipt.lsn, Some(last), "{id}");
        }
    }
    let total = lsns.len() as u64 + markers;
    assert_eq!(total, rec.durable_lsn.get(), "an lsn was skipped");
}

// C-020: a snapshot is one moment in time. It never changes, and its parts agree with each other
// while writes, checkpoints and scrubs go on.
#[test]
fn c020_a_snapshot_never_changes_and_its_parts_agree() {
    type Snapshot = gbrain_wal::wal::WalTailSnapshot;
    let copy = |s: &Snapshot| {
        let tail: Vec<_> = s.5.iter().map(|e| (e.0.get(), canon(&e.1))).collect();
        (s.0, s.1, s.2, s.3, (*s.4).clone(), tail)
    };
    let agrees = |s: &Snapshot| {
        let lsns: Vec<_> = s.5.iter().map(|e| e.0.get()).collect();
        assert_eq!(lsns, (s.0.get() + 1..=s.1.get()).collect::<Vec<_>>());
        let (mut touched, mut gone) = (BTreeMap::new(), BTreeSet::new());
        let mut revoked = BTreeSet::new();
        for (lsn, op) in s.5.iter().map(|e| (e.0, &e.1)) {
            match op {
                WalOp::PutPage { dense_slot, .. } => {
                    touched.insert(*dense_slot, lsn);
                    gone.remove(dense_slot);
                }
                WalOp::PurgePage { dense_slot, .. } => {
                    touched.insert(*dense_slot, lsn);
                    gone.insert(*dense_slot);
                }
                WalOp::RevokeGrant { principal_id, .. } => {
                    revoked.extend([principal_id.clone(), format!("member:{principal_id}")]);
                }
                _ => {}
            }
        }
        assert_eq!(s.4.shadowed_slots, touched);
        assert_eq!(s.4.deleted_or_purged_slots, gone);
        let masked: BTreeSet<_> = s.4.revoked_principals.keys().cloned().collect();
        assert_eq!(masked, revoked);
    };
    let (wal, _) = try_open(Arc::new(SimDiskFs::new()), cfg(2048)).unwrap();
    for n in 0..10 {
        wal.commit_op(page(n, None, "first")).unwrap();
    }
    let held = wal.snapshot_with_tail_ops();
    let was = copy(&held);
    let (done, saw_changes) = (AtomicBool::new(false), AtomicU64::new(0));
    std::thread::scope(|s| {
        let stop = StopOnDrop(&done);
        let read = || {
            let mut distinct = BTreeSet::new();
            while !done.load(Ordering::SeqCst) {
                let now = wal.snapshot_with_tail_ops();
                agrees(&now);
                if distinct.insert((now.0, now.1)) && distinct.len() == 20 {
                    saw_changes.fetch_add(1, Ordering::SeqCst);
                }
            }
        };
        let readers: Vec<_> = (0..4).map(|_| s.spawn(read)).collect();
        for round in 0.. {
            for n in 0..5 {
                wal.commit_op(page(n, None, &format!("round {round}")))
                    .unwrap();
            }
            wal.commit_ops_atomic(purges(round % 10)).unwrap();
            wal.commit_op(policy(3)).unwrap();
            wal.commit_op(revoke("m-1", None)).unwrap();
            agrees(&wal.snapshot_with_tail_ops());
            if round % 5 == 4 {
                checkpoint_and_scrub(&wal).unwrap();
            }
            let all_saw_changes = saw_changes.load(Ordering::SeqCst) == 4;
            if round >= 60 && all_saw_changes || readers.iter().any(|r| r.is_finished()) {
                break;
            }
        }
        drop(stop);
        for reader in readers {
            reader.join().unwrap();
        }
    });
    assert!(copy(&held) == was, "a held snapshot changed");
    assert!(copy(&wal.snapshot_with_tail_ops()) != was);
}

// C-025: a batch with one bad op changes nothing at all.
#[test]
fn c025_a_refused_batch_changes_nothing() {
    let mut bad_slug = page(5, None, "bad");
    if let WalOp::PutPage { slug, .. } = &mut bad_slug {
        *slug = "../bad".into();
    }
    let mut bad_dates = fact(5, "bad", None);
    if let WalOp::AssertStructuredFact { record, .. } = &mut bad_dates {
        (record.valid_from_us, record.valid_until_us) = (Some(2), Some(1));
    }
    let sim = Arc::new(SimDiskFs::new());
    let (wal, _) = open(sim.clone());
    let replayed = page(1, Some("r-1"), "one");
    wal.commit_op(replayed.clone()).unwrap();
    wal.commit_op(page(2, None, "two")).unwrap();
    let state = |wal: &WalEngine| {
        let (cp, durable, policy, grants, mask, tail) = wal.snapshot_with_tail_ops();
        let lsns: Vec<_> = tail.iter().map(|e| e.0).collect();
        let coords = (cp, durable, policy, grants, wal.stats());
        (files(&*sim), coords, (*mask).clone(), lsns)
    };
    let before = state(&wal);
    let good = || page(4, Some("good"), "good");
    let bad: [(&str, Vec<WalOp>); 6] = [
        ("slug", vec![bad_slug]),
        ("dates", vec![bad_dates]),
        (
            "marker beyond the end",
            vec![marker(DerivedViewKind::StorageCheckpoint, Lsn(99), 1)],
        ),
        ("replayed id", vec![replayed]),
        ("reused id", vec![page(1, Some("r-1"), "other")]),
        (
            "two bodies for one id",
            vec![page(4, Some("good"), "other")],
        ),
    ];
    let refuse = |what: &str, ops: Vec<WalOp>| {
        for atomic in [false, true] {
            let result = if atomic {
                wal.commit_ops_atomic(ops.clone())
            } else {
                wal.commit_ops_grouped(ops.clone())
            };
            assert!(result.is_err(), "{what}, atomic={atomic}: {result:?}");
            assert!(state(&wal) == before, "{what}, atomic={atomic}: changed");
            assert_eq!(status(&wal, "good"), WriteRequestStatus::NotFound);
        }
    };
    refuse("empty", vec![]);
    for (what, bad) in bad {
        let start = vec![good(), policy(9), revoke("m-1", None)];
        refuse(what, [start, bad].concat());
    }
    assert_eq!(open(disk_with(&files(&*sim))).1.recovered_ops.len(), 2);
    assert_eq!(wal.commit_op(good()).unwrap().lsn, Lsn(3));
}

// C-027: every kind of op comes back from disk exactly as it was written.
#[test]
fn c027_every_kind_of_op_comes_back_unchanged() {
    let mut ops = every_op();
    ops.push(page(1, Some("big"), &"é".repeat(512 * 1024)));
    ops.push(page(2, None, "after the big one"));
    for run in 0..8 {
        let (preallocate, atomic, crash) = (run & 1 != 0, run & 2 != 0, run & 4 != 0);
        let config = WalConfig {
            preallocate,
            ..cfg(8192)
        };
        let sim = Arc::new(SimDiskFs::new());
        let (wal, _) = try_open(sim.clone(), config.clone()).unwrap();
        if atomic {
            wal.commit_ops_atomic(ops.clone()).unwrap();
        } else {
            for op in &ops {
                wal.commit_op(op.clone()).unwrap();
            }
        }
        drop(wal);
        if crash {
            sim.crash_drop_unsynced();
        }
        let (_, rec) = try_open(sim, config).unwrap();
        assert_eq!(rec.recovered_ops.len(), ops.len(), "run {run}");
        for (i, (lsn, op)) in rec.recovered_ops.iter().enumerate() {
            assert_eq!(lsn.get(), i as u64 + 1, "run {run}");
            assert!(canon(op) == canon(&ops[i]), "run {run}, op {i}");
        }
    }
}
