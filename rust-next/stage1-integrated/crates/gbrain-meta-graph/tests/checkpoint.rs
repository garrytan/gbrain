#![forbid(unsafe_code)]

use gbrain_contract::{ConsistentSnapshot, LinkKind, Lsn, WalOp, WalPolicyOverride};
use gbrain_meta_graph::*;
use gbrain_wal::{SimDiskFs, WalConfig, WalEngine};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

struct Dir(PathBuf);

impl Dir {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!(
            "checkpoint-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&path).unwrap();
        Self(path)
    }

    fn contains(&self, value: &str) -> bool {
        fs::read_dir(&self.0).unwrap().any(|e| {
            fs::read(e.unwrap().path())
                .unwrap()
                .windows(value.len())
                .any(|b| b == value.as_bytes())
        })
    }
}

impl Drop for Dir {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

fn put(id: u64, slot: u32, revision: u64, public: bool) -> WalOp {
    WalOp::PutPage {
        page_id: id,
        dense_slot: slot,
        revision,
        source_id: "default".into(),
        slug: format!("notes/{id}-{revision}"),
        title: "note".into(),
        page_type: "note".into(),
        body: format!("content-{id}-{revision}"),
        acl_ref: 7,
        is_public_world: public,
        member_owner_id: None,
        effective_date_us: 42,
        chunks: vec![gbrain_contract::WalChunkPayload {
            chunk_id: 12,
            section_id: 0,
            emb_state: 0,
            text: format!("text-{id}-{revision}"),
        }],
        edge_deltas: vec![],
        request_id: None,
        payload_sha256: None,
    }
}

fn policy(public: bool, slots: Vec<u32>) -> WalOp {
    WalOp::UpdatePolicy {
        acl_ref: 7,
        is_public_world: public,
        policy_json: "{}".into(),
        affected_slots: slots,
        new_policy_epoch: 1,
    }
}

fn purge() -> WalOp {
    WalOp::PurgePage {
        page_id: 1,
        dense_slot: 0,
        purged_at_us: 10,
        request_id: None,
    }
}

fn snap() -> ConsistentSnapshot {
    ConsistentSnapshot {
        checkpoint_lsn: Lsn::ZERO,
        durable_lsn: Lsn(1),
        policy_epoch: 0,
        caller_grant_epoch: 0,
        wal_tail_mask: Default::default(),
    }
}

fn snapshot(wal: &WalEngine) -> ConsistentSnapshot {
    let (checkpoint_lsn, durable_lsn, policy_epoch, caller_grant_epoch, wal_tail_mask) =
        wal.snapshot_coords();
    ConsistentSnapshot {
        checkpoint_lsn,
        durable_lsn,
        policy_epoch,
        caller_grant_epoch,
        wal_tail_mask,
    }
}

#[test]
fn page_versions_fence_reads_across_edit_reuse_and_reopen() {
    for (id, rev) in [(1, 2), (2, 1)] {
        let dir = Dir::new();
        let sim = Arc::new(SimDiskFs::new());
        let (wal, _) =
            WalEngine::open_or_create(sim.clone(), WalConfig::default(), [1; 16]).unwrap();
        let m = DemandMetaStore::open_or_empty(&dir.0).unwrap();
        let r = DemandRoaringIndex::open_or_empty(&dir.0).unwrap();
        let a = Policy5AclCache::new();
        let f = FactStore::open_or_empty(&dir.0).unwrap();
        let apply = |op: WalOp| {
            wal.commit_op(op.clone()).unwrap();
            m.apply_wal_op(&op);
            r.apply_wal_op(&op, Some(1), Some(1)).unwrap();
            a.apply_wal_op(&op);
            f.apply_wal_op(&op);
        };
        apply(policy(true, vec![]));
        apply(put(1, 0, 1, true));
        let old = snapshot(&wal);
        let allowed = a.allowed_pages(Some("reader"), &r, &old).unwrap();
        assert!(allowed.contains(0));
        assert!(m.get_page_by_slot(0, &old).unwrap().is_some());
        if id != 1 {
            apply(purge());
        }
        apply(put(id, 0, rev, false));
        f.insert_fact(1, "default", None, None, Some(0), "claim", 0, 0);
        let check = |m: &DemandMetaStore, r: &DemandRoaringIndex, f: &FactStore| {
            assert!(
                !a.allowed_pages(Some("reader"), r, &old)
                    .unwrap()
                    .contains(0)
            );
            assert!(m.get_page_by_slot(0, &old).unwrap().is_none());
            assert!(f.lexical_search("claim", &old, Some(&allowed)).is_empty());
            assert!(m.get_page_by_slot(0, &snapshot(&wal)).unwrap().is_some());
            assert_eq!(f.lexical_search("claim", &snapshot(&wal), None).len(), 1);
        };
        check(&m, &r, &f);
        m.checkpoint_flush(&*sim).unwrap();
        r.persist_acl_and_live_updates().unwrap();
        f.persist().unwrap();
        check(
            &DemandMetaStore::open_or_empty(&dir.0).unwrap(),
            &DemandRoaringIndex::open_or_empty(&dir.0).unwrap(),
            &FactStore::open_or_empty(&dir.0).unwrap(),
        );
    }
}

#[test]
fn unbound_override_cannot_authorize_a_slot() {
    let dir = Dir::new();
    let m = DemandMetaStore::open_or_empty(&dir.0).unwrap();
    let r = DemandRoaringIndex::open_or_empty(&dir.0).unwrap();
    let op = put(1, 0, 1, false);
    m.apply_wal_op(&op);
    r.apply_wal_op(&op, None, None).unwrap();
    let mut s = snap();
    s.wal_tail_mask.policy_overrides.insert(
        0,
        WalPolicyOverride {
            acl_ref: 0,
            is_public_world: true,
            lsn: Lsn(1),
        },
    );
    assert!(r.live_pages(&s).unwrap().is_empty());
    assert!(m.get_page_by_slot(0, &s).unwrap().is_none());
}

#[test]
fn page_privacy_and_rule_clamp_are_independent_across_replay_and_checkpoint() {
    for slots in [vec![], vec![0, 1]] {
        let dir = Dir::new();
        let sim = Arc::new(SimDiskFs::new());
        let open = || {
            WalEngine::open_or_create(sim.clone(), WalConfig::default(), [2; 16])
                .unwrap()
                .0
        };
        let wal = open();
        let m = DemandMetaStore::open_or_empty(&dir.0).unwrap();
        let r = DemandRoaringIndex::open_or_empty(&dir.0).unwrap();
        let a = Policy5AclCache::open_or_empty(&dir.0).unwrap();
        let apply = |wal: &WalEngine, op: WalOp| {
            wal.commit_op(op.clone()).unwrap();
            m.apply_wal_op(&op);
            r.apply_wal_op(&op, None, None).unwrap();
            a.apply_wal_op(&op);
        };
        let check = |m: &DemandMetaStore,
                     r: &DemandRoaringIndex,
                     a: &Policy5AclCache,
                     wal: &WalEngine,
                     expected: bool| {
            let s = snapshot(wal);
            for (slot, public) in [(0, false), (1, expected)] {
                if s.checkpoint_lsn == Lsn::ZERO {
                    assert_eq!(
                        s.wal_tail_mask
                            .resolve_policy_override(slot, 7)
                            .map(|(rule, flag, _)| (rule, flag)),
                        Some((7, public))
                    );
                }
                assert_eq!(
                    m.get_page_by_slot(slot, &s)
                        .unwrap()
                        .unwrap()
                        .is_public_world,
                    public
                );
                assert_eq!(
                    r.public_pages_for_snapshot(&s).unwrap().contains(slot),
                    public
                );
                assert_eq!(
                    a.allowed_pages(Some("reader"), r, &s)
                        .unwrap()
                        .contains(slot),
                    public
                );
            }
        };
        apply(&wal, policy(true, vec![]));
        apply(&wal, put(1, 0, 1, false));
        apply(&wal, put(2, 1, 1, true));
        apply(&wal, policy(true, slots.clone()));
        check(&m, &r, &a, &wal, true);
        drop(wal);
        let wal = open();
        check(&m, &r, &a, &wal, true);
        apply(&wal, policy(false, slots.clone()));
        check(&m, &r, &a, &wal, false);
        m.checkpoint_flush(&*sim).unwrap();
        r.persist_acl_and_live_updates().unwrap();
        a.persist(snapshot(&wal).policy_epoch, 0).unwrap();
        wal.mark_checkpointed(snapshot(&wal).durable_lsn, 1)
            .unwrap();
        let m = DemandMetaStore::open_or_empty(&dir.0).unwrap();
        let r = DemandRoaringIndex::open_or_empty(&dir.0).unwrap();
        let a = Policy5AclCache::open_or_empty(&dir.0).unwrap();
        check(&m, &r, &a, &wal, false);
        let restore = policy(true, slots);
        wal.commit_op(restore.clone()).unwrap();
        m.apply_wal_op(&restore);
        r.apply_wal_op(&restore, None, None).unwrap();
        a.apply_wal_op(&restore);
        check(&m, &r, &a, &wal, true);
        let mut publish = policy(true, vec![0]);
        if let WalOp::UpdatePolicy { acl_ref, .. } = &mut publish {
            *acl_ref = 0;
        }
        let mut own = put(1, 0, 2, false);
        if let WalOp::PutPage { acl_ref, .. } = &mut own {
            *acl_ref = 0;
        }
        for op in [own, publish] {
            wal.commit_op(op.clone()).unwrap();
            m.apply_wal_op(&op);
            r.apply_wal_op(&op, None, None).unwrap();
            a.apply_wal_op(&op);
        }
        let published = |m: &DemandMetaStore,
                         r: &DemandRoaringIndex,
                         a: &Policy5AclCache,
                         wal: &WalEngine,
                         in_tail: bool| {
            let s = snapshot(wal);
            assert_eq!(
                s.wal_tail_mask.resolve_policy_override(0, 0),
                in_tail.then_some((0, true, None))
            );
            assert!(m.get_page_by_slot(0, &s).unwrap().unwrap().is_public_world);
            assert!(r.public_pages_for_snapshot(&s).unwrap().contains(0));
            assert!(a.allowed_pages(Some("reader"), r, &s).unwrap().contains(0));
        };
        published(&m, &r, &a, &wal, true);
        drop(wal);
        let wal = open();
        published(&m, &r, &a, &wal, true);
        m.checkpoint_flush(&*sim).unwrap();
        r.persist_acl_and_live_updates().unwrap();
        a.persist(snapshot(&wal).policy_epoch, 0).unwrap();
        wal.mark_checkpointed(snapshot(&wal).durable_lsn, 2)
            .unwrap();
        published(
            &DemandMetaStore::open_or_empty(&dir.0).unwrap(),
            &DemandRoaringIndex::open_or_empty(&dir.0).unwrap(),
            &Policy5AclCache::open_or_empty(&dir.0).unwrap(),
            &wal,
            false,
        );
    }
}

#[test]
fn purge_removes_tags_and_slot_metadata_before_and_after_reuse() {
    for checkpoint in [false, true] {
        let dir = Dir::new();
        let m = DemandMetaStore::open_or_empty(&dir.0).unwrap();
        let mut input = RoaringBuildInput::default();
        input.live_pages.extend([0, 1]);
        input.by_tag.entry(8).or_default().extend([0, 1]);
        input.by_acl.entry(7).or_default().insert(0);
        input.by_type.entry(4).or_default().insert(0);
        input.by_source.entry(3).or_default().insert(0);
        input.page_chunk_ranges = vec![PageChunkRange {
            first_chunk_id: 12,
            chunk_count: 1,
            flags: 0,
        }];
        input.emb_states[0].extend([12, 13]);
        let r = DemandRoaringIndex::build(&dir.0, &input).unwrap();
        let sim = SimDiskFs::new();
        let apply = |op: WalOp| {
            m.apply_wal_op(&op);
            r.apply_wal_op(&op, Some(4), Some(3)).unwrap();
        };
        apply(put(1, 0, 1, false));
        m.checkpoint_flush(&sim).unwrap();
        assert!(r.by_tag(8).unwrap().contains(0));
        apply(purge());
        if checkpoint {
            m.checkpoint_flush(&sim).unwrap();
            r.persist_acl_and_live_updates().unwrap();
            let p = m.read_fixed_meta(0).unwrap().unwrap();
            assert_eq!(
                (
                    p.page_id,
                    p.acl_ref,
                    p.revision,
                    p.effective_date_us,
                    p.first_chunk_id,
                    p.chunk_count
                ),
                (0, 0, 0, 0, 0, 0)
            );
            for index in [&r, &DemandRoaringIndex::open_or_empty(&dir.0).unwrap()] {
                assert!(index.by_acl(7).unwrap().is_empty());
                assert!(index.by_type(4).unwrap().is_empty());
                assert!(index.by_source(3).unwrap().is_empty());
                assert_eq!(
                    index
                        .emb_state_chunks(0)
                        .unwrap()
                        .iter()
                        .collect::<Vec<_>>(),
                    [13]
                );
                assert!(
                    index
                        .page_chunk_range(0)
                        .unwrap()
                        .is_none_or(|p| p.chunk_count == 0)
                );
            }
        }
        apply(put(2, 0, 1, true));
        m.checkpoint_flush(&sim).unwrap();
        r.persist_acl_and_live_updates().unwrap();
        assert_eq!(r.by_tag(8).unwrap().iter().collect::<Vec<_>>(), [1]);
        assert!(
            !DemandRoaringIndex::open_or_empty(&dir.0)
                .unwrap()
                .by_tag(8)
                .unwrap()
                .contains(0)
        );
        input.by_tag = DemandRoaringIndex::load_authoritative_tags(&dir.0)
            .unwrap()
            .into_iter()
            .collect();
        assert_eq!(
            DemandRoaringIndex::build(&dir.0, &input)
                .unwrap()
                .by_tag(8)
                .unwrap()
                .iter()
                .collect::<Vec<_>>(),
            [1]
        );
    }
}

#[test]
fn rename_moves_fact_origins_and_withdrawals_then_purge_cascades_by_source() {
    let dir = Dir::new();
    let f = FactStore::open_or_empty(&dir.0).unwrap();
    f.apply_wal_op(&put(1, 0, 1, false));
    for (id, source, slot) in [
        (1, "default", Some(0)),
        (2, "default", None),
        (3, "other", None),
    ] {
        f.insert_fact(
            id,
            source,
            None,
            Some("notes/1-1".into()),
            slot,
            "claim",
            0,
            0,
        );
    }
    f.insert_fact(4, "default", None, None, Some(0), "unscoped", 0, 0);
    f.apply_wal_op(&WalOp::WithdrawFact {
        source_id: "default".into(),
        subject: Some("notes/1-1".into()),
        fingerprint_v1: fact_fingerprint_v1("claim"),
        fingerprint_v2: fact_fingerprint_v2("claim"),
        legacy_prefix_16hex: Some("0123456789abcdef".into()),
        withdrawn_at_us: 2,
        request_id: None,
    });
    f.apply_wal_op(&put(1, 0, 2, false));
    f.persist().unwrap();
    let f = FactStore::open_or_empty(&dir.0).unwrap();
    assert_eq!(f.counts().0, 4);
    assert_eq!(f.lexical_search("claim", &snap(), None).len(), 1);
    f.apply_wal_op(&purge());
    f.persist().unwrap();
    assert_eq!(f.counts().0, 1);
    assert_eq!(
        f.lexical_search("claim", &snap(), None)[0].source_id,
        "other"
    );
    assert!(!dir.contains("notes/1-2"));
    assert!(!dir.contains("0123456789abcdef"));
}

#[test]
fn purge_wal_removes_slotless_claim_and_scoped_keys_without_caller_lookup() {
    let dir = Dir::new();
    let f = FactStore::open_or_empty(&dir.0).unwrap();
    f.apply_wal_op(&put(1, 0, 1, true));
    f.insert_fact(
        1,
        "default",
        None,
        Some("notes/1-1".into()),
        None,
        "claim",
        0,
        0,
    );
    f.apply_wal_op(&WalOp::PurgeFact {
        source_id: "default".into(),
        subject: Some("notes/1-1".into()),
        fingerprint_v2: fact_fingerprint_v2("another"),
        fingerprint_v1: Some(fact_fingerprint_v1("another")),
        legacy_prefix_16hex: Some("0123456789abcdef".into()),
        purged_at_us: 1,
        request_id: None,
    });
    f.persist().unwrap();
    let f = FactStore::open_or_empty(&dir.0).unwrap();
    f.apply_wal_op(&purge());
    f.persist().unwrap();
    assert!(!dir.contains("notes/1-1"));
    assert_eq!(f.counts().0, 0);
}

#[test]
fn recovery_removes_retired_generations_and_owned_temps_only() {
    let dir = Dir::new();
    let sim = SimDiskFs::new();
    let m = DemandMetaStore::open_or_empty(&dir.0).unwrap();
    m.apply_wal_op(&put(1, 0, 1, true));
    m.checkpoint_flush(&sim).unwrap();
    let old = ["bodies.bin", "slug_pool.bin", "chunks_auth.json"]
        .map(|n| fs::read(dir.0.join(n)).unwrap());
    m.apply_wal_op(&purge());
    m.apply_wal_op(&put(2, 0, 1, true));
    m.checkpoint_flush(&sim).unwrap();
    drop(m);
    for (name, data) in [
        "bodies.bin",
        "slug_pool.bin",
        "chunks_auth.json.tmp.123.00000000deadbeef",
    ]
    .into_iter()
    .zip(old)
    {
        fs::write(dir.0.join(name), data).unwrap();
    }
    fs::write(dir.0.join("other.bin.tmp.123.00000000deadbeef"), "unowned").unwrap();
    let m = DemandMetaStore::open_or_empty(&dir.0).unwrap();
    assert_eq!(m.lookup_slug("notes/2-1").unwrap(), Some(0));
    for needle in ["content-1-1", "notes/1-1", "text-1-1"] {
        assert!(!dir.contains(needle), "{needle}");
    }
    assert!(dir.contains("unowned"));
}

#[test]
fn checkpoint_rejects_missing_or_short_files_including_whole_records() {
    let dir = Dir::new();
    let m =
        DemandMetaStore::build_from_entries(&dir.0, &[], &Default::default(), &Default::default())
            .unwrap();
    let r = DemandRoaringIndex::build(&dir.0, &Default::default()).unwrap();
    let a = Policy5AclCache::open_or_empty(&dir.0).unwrap();
    let f = FactStore::open_or_empty(&dir.0).unwrap();
    let g = PackedCsrGraph::build(&dir.0, 3, &[(1, 2, LinkKind::WikiLink)]).unwrap();
    for op in [
        put(1, 0, 1, true),
        put(2, 1, 1, false),
        policy(false, vec![]),
    ] {
        m.apply_wal_op(&op);
        r.apply_wal_op(&op, Some(1), Some(1)).unwrap();
        a.apply_wal_op(&op);
        f.apply_wal_op(&op);
    }
    g.mark_slot_purged(2);
    m.checkpoint_flush(&SimDiskFs::new()).unwrap();
    r.persist_acl_and_live_updates().unwrap();
    a.persist(1, 0).unwrap();
    f.persist().unwrap();
    g.persist_deltas().unwrap();
    let open = |p: &Path| -> std::io::Result<()> {
        DemandMetaStore::open_or_empty(p)?;
        DemandRoaringIndex::open_or_empty(p)?;
        Policy5AclCache::open_or_empty(p)?;
        FactStore::open_or_empty(p)?;
        PackedCsrGraph::open_or_empty(p)?;
        Ok(())
    };
    open(&dir.0).unwrap();
    let mut accepted = vec![];
    for e in fs::read_dir(&dir.0).unwrap() {
        let p = e.unwrap().path();
        let bytes = fs::read(&p).unwrap();
        fs::remove_file(&p).unwrap();
        if open(&dir.0).is_ok() {
            accepted.push(p.clone());
        }
        if !bytes.is_empty() {
            fs::write(
                &p,
                &bytes[..if p.ends_with("meta_fixed.gen0.bin") {
                    64
                } else {
                    0
                }],
            )
            .unwrap();
            if open(&dir.0).is_ok() {
                accepted.push(p.clone());
            }
        }
        fs::write(&p, bytes).unwrap();
    }
    assert!(accepted.is_empty(), "{accepted:?}");
}

#[test]
fn graph_rejects_stale_writer_and_compaction_finishes_physical_purge() {
    let dir = Dir::new();
    let g = PackedCsrGraph::build(&dir.0, 40, &[(17, 34, LinkKind::Supersedes)]).unwrap();
    let previous = PackedCsrGraph::open_or_empty(&dir.0).unwrap();
    g.compact_contraction(40).unwrap();
    previous.mark_slot_purged(34);
    assert!(previous.persist_deltas().is_err());
    let bytes = CsrEdge {
        neighbor: 34,
        kind: LinkKind::Supersedes,
    }
    .encode();
    let present = || {
        fs::read_dir(&dir.0).unwrap().any(|e| {
            fs::read(e.unwrap().path())
                .unwrap()
                .windows(bytes.len())
                .any(|b| b == bytes)
        })
    };
    assert!(present());
    g.mark_slot_purged(34);
    g.compact_contraction(40).unwrap();
    assert!(!present());
    assert!(
        PackedCsrGraph::open_or_empty(&dir.0)
            .unwrap()
            .outlinks(17, None, &snap())
            .unwrap()
            .is_empty()
    );
}

#[test]
fn pinned_readers_keep_consistent_bytes_during_purge() {
    use std::io::Read;
    let dir = Dir::new();
    let sim = SimDiskFs::new();
    let m = DemandMetaStore::open_or_empty(&dir.0).unwrap();
    m.apply_wal_op(&put(1, 0, 1, false));
    m.checkpoint_flush(&sim).unwrap();
    let (_, slug, body) = meta::active_meta_paths(&dir.0).unwrap();
    let pinned =
        [slug, body].map(|path| (fs::File::open(&path).unwrap(), fs::read(&path).unwrap()));
    m.physical_purge_slot(0).unwrap();
    for (mut reader, before) in pinned {
        let mut after = Vec::new();
        reader.read_to_end(&mut after).unwrap();
        assert_eq!(before, after);
    }
    assert!(!dir.contains("notes/1-1"));
    assert!(!dir.contains("content-1-1"));
}

#[cfg(target_os = "linux")]
fn trace_checkpoint(test: &str, operation: &str, pointer: &str) {
    use std::process::Command;
    let dir = Dir::new();
    let trace = dir.0.join("io.log");
    let run = |injection: Option<String>| {
        let mut cmd = Command::new("strace");
        cmd.args(["-f", "-e", "trace=fsync,rename,unlink", "-o"])
            .arg(&trace);
        if let Some(injection) = injection {
            cmd.args(["-e", &injection]);
            cmd.env("GBRAIN_TEST_CHECKPOINT_IO", "error");
        } else {
            cmd.env("GBRAIN_TEST_CHECKPOINT_IO", "sample");
        }
        let out = cmd
            .arg(std::env::current_exe().unwrap())
            .args(["--exact", test, "--nocapture"])
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        fs::read_to_string(&trace).unwrap()
    };
    let sample = run(None);
    let lines: Vec<_> = sample.lines().collect();
    let swap = lines
        .iter()
        .rposition(|l| l.contains("rename(") && l.contains(&format!("/{pointer}\")")))
        .unwrap();
    let nth = lines[..=swap]
        .iter()
        .filter(|l| l.contains(&format!("{operation}(")))
        .count()
        + 1;
    let injected = run(Some(format!("inject={operation}:error=EIO:when={nth}")));
    assert!(
        injected
            .lines()
            .any(|line| line.contains("EIO") && line.contains("INJECTED"))
    );
}

#[cfg(target_os = "linux")]
#[test]
fn graph_sync_error_cannot_detach_later_purge() {
    let Ok(mode) = std::env::var("GBRAIN_TEST_CHECKPOINT_IO") else {
        return trace_checkpoint(
            "graph_sync_error_cannot_detach_later_purge",
            "fsync",
            "csr_gen.json",
        );
    };
    let dir = Dir::new();
    let g = PackedCsrGraph::build(&dir.0, 3, &[(0, 1, LinkKind::WikiLink)]).unwrap();
    assert_eq!(g.compact_contraction(3).is_err(), mode == "error");
    g.mark_slot_purged(1);
    g.persist_deltas().unwrap();
    assert!(
        PackedCsrGraph::open_or_empty(&dir.0)
            .unwrap()
            .outlinks(0, None, &snap())
            .unwrap()
            .is_empty()
    );
}

#[cfg(target_os = "linux")]
#[test]
fn purge_reports_removal_error_and_recovery_retries_cleanup() {
    let Ok(mode) = std::env::var("GBRAIN_TEST_CHECKPOINT_IO") else {
        return trace_checkpoint(
            "purge_reports_removal_error_and_recovery_retries_cleanup",
            "unlink",
            "meta_gen.json",
        );
    };
    let dir = Dir::new();
    let m = DemandMetaStore::open_or_empty(&dir.0).unwrap();
    m.apply_wal_op(&put(1, 0, 1, false));
    m.checkpoint_flush(&SimDiskFs::new()).unwrap();
    assert_eq!(m.physical_purge_slot(0).is_err(), mode == "error");
    let reopened = DemandMetaStore::open_or_empty(&dir.0).unwrap();
    assert!(reopened.get_page_by_slot(0, &snap()).unwrap().is_none());
    assert!(!dir.contains("notes/1-1"));
    assert!(!dir.contains("content-1-1"));
}
