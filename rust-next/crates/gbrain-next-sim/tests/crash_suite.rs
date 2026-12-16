//! Deterministic crash, mandatory negative control, `fsyncgate` shared-page-cache `d33`,
//! and real Linux `SIGKILL` 5-boundary crash suite for `gbrain-next-sim` + `gbrain-next-storage`.

use std::collections::BTreeMap;
#[cfg(target_os = "linux")]
use std::io::{BufRead, BufReader};
#[cfg(target_os = "linux")]
use std::path::PathBuf;
#[cfg(target_os = "linux")]
use std::process::{Command, Stdio};

use gbrain_next_domain::{
    AccessScope, ChunkId, HandleTrustCeiling, LocalAuthority, PageId, PageSlug, PolicyCaps,
    RequestId, SafeText, SourceNamespace, TimestampUs,
};
#[cfg(target_os = "linux")]
use gbrain_next_domain::{PageReaders, Principal};
use gbrain_next_sim::{
    Class, Committed, CrashMode, FaultPlan, Model, Reopen, SimDisk, SimRng, check_recovery,
    repro_line, run_seeds,
};
#[cfg(target_os = "linux")]
use gbrain_next_storage::{BatchReceipt, BatchReceiptStatus};
use gbrain_next_storage::{
    ChunkWriteInput, DurabilityMode, LinkWriteInput, OpenOptions, PageWriteInput, PolicyKey,
    STORE_FILE_NAME, Storage, StorageError, WriteBatch, WriteOp,
};

fn src(s: &str) -> SourceNamespace {
    SourceNamespace::new(s).unwrap()
}
fn slug(s: &str) -> PageSlug {
    PageSlug::new(s).unwrap()
}
fn txt(s: &str) -> SafeText {
    SafeText::new(s).unwrap()
}
fn pid(n: u64) -> PageId {
    PageId::new(n).unwrap()
}
fn cid(n: u64) -> ChunkId {
    ChunkId::new(n).unwrap()
}
fn req(s: &str) -> RequestId {
    RequestId::new(s).unwrap()
}
fn ts(n: i64) -> TimestampUs {
    TimestampUs::new(n).unwrap()
}
fn local() -> AccessScope {
    let auth = LocalAuthority::from_ceiling(HandleTrustCeiling::LocalFull).unwrap();
    AccessScope::trusted_local(&auth, false, false, None, PolicyCaps::default())
}

fn mk_page(id: u64, ver: u64, body: &str) -> WriteOp {
    WriteOp::UpsertPage(Box::new(PageWriteInput {
        page_id: pid(id),
        source_id: src("notes"),
        slug: slug(&format!("doc/{id:03}")),
        title: txt(&format!("Doc {id} v{ver}")),
        member_owner_id: None,
        page_type: txt("note"),
        policy: PolicyKey::public_world(src("notes")),
        effective_date_us: ts(1_700_000_000_000_000 + (id * 100 + ver).cast_signed()),
        body: body.to_owned(),
        sections: Vec::new(),
        chunks: vec![ChunkWriteInput {
            chunk_id: cid(id * 1000 + ver),
            section_id: 0,
            byte_start: 0,
            byte_end: body.len() as u32,
            doc_len: 5,
        }],
        links: vec![LinkWriteInput {
            link_type: txt("cites"),
            to_source: src("notes"),
            to_slug: slug("doc/001"),
            created_at_us: ts(100),
        }],
        aliases: vec![txt(&format!("Alias {id} v{ver}"))],
    }))
}

fn snapshot_to_model(st: &Storage) -> (u64, Model) {
    let (epoch, rows) = st.snapshot_page_state().unwrap();
    let mut model = BTreeMap::new();
    for (id, (rev, sl, deleted)) in rows {
        if !deleted {
            model.insert(
                format!("p:{id}").into_bytes(),
                format!("{rev}:{sl}").into_bytes(),
            );
        }
    }
    (epoch, model)
}

#[test]
fn s01_seed_determinism_and_repro_line() {
    let run = |seed: u64| {
        let disk = SimDisk::new(seed, FaultPlan::none());
        let st = Storage::open_with_backend(
            disk.open_backend(STORE_FILE_NAME),
            disk.storage_hooks(STORE_FILE_NAME),
            OpenOptions::default(),
        )
        .unwrap();
        let mut rng = SimRng::new(seed);
        for i in 1_u64..=6 {
            let v = rng.next_u64() % 1000;
            st.commit(&WriteBatch::new(req(&format!("r-{i}"))).push(mk_page(
                i,
                1,
                &format!("payload-{v}"),
            )))
            .unwrap();
        }
        st.close().unwrap();
        (disk.stats(), disk.durable_bytes(STORE_FILE_NAME).len())
    };
    assert_eq!(run(42), run(42));
    assert_eq!(
        repro_line(42, "cargo test"),
        "GBRAIN_SIM_SEED=42 cargo test"
    );
}

#[test]
fn s02_mandatory_negative_control_unsynced_write_fails_checker() {
    // Negative control A: deliberately unsynced write (forgotten fsync) claimed as committed
    // MUST fail check_recovery with Class::Lost!
    let disk_unsynced = SimDisk::new(7, FaultPlan::none());
    let f = disk_unsynced.open("kv.bin");
    f.write_at(0, b"k1=v1").unwrap();
    // Deliberately omit f.sync()!
    let committed = vec![Committed {
        snapshot: 0,
        version: 1,
        writes: vec![(b"k1".to_vec(), Some(b"v1".to_vec()))],
    }];
    disk_unsynced.crash_power_loss();
    disk_unsynced.reboot();
    assert_eq!(disk_unsynced.durable_bytes("kv.bin").len(), 0);
    let verdict = check_recovery(
        &committed,
        &[],
        false,
        &Reopen::Opened {
            version: 0,
            state: BTreeMap::new(),
        },
    );
    assert!(
        !verdict.violations.is_empty(),
        "negative control MUST detect lost unsynced write"
    );
    assert!(verdict.violations.iter().any(|v| v.class == Class::Lost));

    // Negative control B: fsync lie (fsync_lie_pm = 1000) loses committed write and is flagged.
    let disk_lie = SimDisk::new(
        8,
        FaultPlan {
            fsync_lie_pm: 1000,
            ..FaultPlan::none()
        },
    );
    let f2 = disk_lie.open("kv.bin");
    f2.write_at(0, b"k1=v1").unwrap();
    f2.sync().unwrap();
    assert!(disk_lie.stats().fsync_lies >= 1);
    disk_lie.crash_power_loss();
    disk_lie.reboot();
    assert_eq!(disk_lie.durable_bytes("kv.bin").len(), 0);
    let verdict_lie = check_recovery(
        &committed,
        &[],
        true,
        &Reopen::Opened {
            version: 0,
            state: BTreeMap::new(),
        },
    );
    assert!(verdict_lie.lost_after_lie);
}

#[test]
fn s03_seeded_redb_power_loss_drop_tear_subset() {
    let modes = [
        CrashMode::DropUnsynced,
        CrashMode::TearLast,
        CrashMode::Subset,
    ];
    run_seeds(
        "cargo test -p gbrain-next-sim --test crash_suite s03",
        12,
        |seed| {
            let mode = modes[(seed as usize) % modes.len()];
            let disk = SimDisk::new(
                seed,
                FaultPlan {
                    crash_mode: mode,
                    ..FaultPlan::none()
                },
            );
            let st = Storage::open_with_backend(
                disk.open_backend(STORE_FILE_NAME),
                disk.storage_hooks(STORE_FILE_NAME),
                OpenOptions::default(),
            )
            .map_err(|e| format!("open: {e}"))?;

            let mut committed = Vec::new();
            let mut revs: BTreeMap<u64, u64> = BTreeMap::new();
            let mut prev_ep = 0_u64;
            for step in 1_u64..=5 {
                let id = (step % 3) + 1;
                let rev = revs.get(&id).copied().unwrap_or(0) + 1;
                let rec = st
                    .commit(&WriteBatch::new(req(&format!("c-{step}"))).push(mk_page(
                        id,
                        rev,
                        &format!("seed-{seed}-step-{step}"),
                    )))
                    .map_err(|e| format!("commit {step}: {e}"))?;
                revs.insert(id, rev);
                committed.push(Committed {
                    snapshot: prev_ep,
                    version: rec.epoch,
                    writes: vec![(
                        format!("p:{id}").into_bytes(),
                        Some(format!("{rev}:doc/{id:03}").into_bytes()),
                    )],
                });
                prev_ep = rec.epoch;
            }

            // Arm mid-transaction power loss on the 6th write!
            let base_ops = disk.stats().io_ops;
            let crash_offset = 1 + (SimRng::new(seed).next_u64() % 4);
            disk.set_plan(FaultPlan {
                crash_at_op: Some(base_ops + crash_offset),
                crash_mode: mode,
                ..FaultPlan::none()
            });
            let inflight_id = 4_u64;
            let inflight_writes = vec![(
                format!("p:{inflight_id}").into_bytes(),
                Some(format!("1:doc/{inflight_id:03}").into_bytes()),
            )];
            let res6 = st.commit(&WriteBatch::new(req("c-6")).push(mk_page(
                inflight_id,
                1,
                "in-flight-crash-write",
            )));
            let mut in_doubt = Vec::new();
            match res6 {
                Ok(rec) => {
                    committed.push(Committed {
                        snapshot: prev_ep,
                        version: rec.epoch,
                        writes: inflight_writes,
                    });
                }
                Err(_) => {
                    in_doubt.push(Committed {
                        snapshot: prev_ep,
                        version: prev_ep + 1,
                        writes: inflight_writes,
                    });
                }
            }
            drop(st);
            if !disk.is_crashed() {
                disk.crash_power_loss_with(mode);
            }
            disk.reboot();

            // Reopen and verify crash consistency + structural integrity!
            let st2 = Storage::open_with_backend(
                disk.open_backend(STORE_FILE_NAME),
                disk.storage_hooks(STORE_FILE_NAME),
                OpenOptions::default(),
            )
            .map_err(|e| format!("reopen: {e}"))?;
            st2.verify_integrity()
                .map_err(|e| format!("integrity: {e}"))?;
            let (ep, state) = snapshot_to_model(&st2);
            let verdict = check_recovery(
                &committed,
                &in_doubt,
                false,
                &Reopen::Opened { version: ep, state },
            );
            if !verdict.violations.is_empty() {
                return Err(format!("violations: {:?}", verdict.violations));
            }
            st2.close().map_err(|e| format!("close: {e}"))?;
            Ok(())
        },
    );
}

#[test]
fn s04_fsyncgate_eio_poisoning_never_exits_and_d33_page_cache_eviction() {
    let disk = SimDisk::new(99, FaultPlan::none());
    let st = Storage::open_with_backend(
        disk.open_backend(STORE_FILE_NAME),
        disk.storage_hooks(STORE_FILE_NAME),
        OpenOptions::default(),
    )
    .unwrap();

    // Commit epoch 1 cleanly.
    let r1 = st
        .commit(&WriteBatch::new(req("ep1")).push(mk_page(1, 1, "durable-epoch-1")))
        .unwrap();
    assert_eq!(r1.epoch, 1);

    // Trigger Linux fsyncgate: fsync returns EIO while stale epoch-2 dirty pages remain in OS page_cache!
    disk.set_plan(FaultPlan {
        fsync_error_pm: 1000,
        fsyncgate_clear_dirty_on_eio: true,
        ..FaultPlan::none()
    });
    let err = st
        .commit(&WriteBatch::new(req("ep2")).push(mk_page(2, 1, "phantom-epoch-2")))
        .unwrap_err();
    assert!(
        matches!(err, StorageError::KernelPoisoned { .. }),
        "expected KernelPoisoned, got {err:?}"
    );
    assert!(
        st.is_poisoned(),
        "handle must transition to Poisoned without exiting process"
    );
    assert!(
        disk.has_poison_marker(),
        "poison.marker must be written on CommitError/EIO"
    );
    assert_eq!(disk.poison_records().len(), 1);

    // Poisoned handle refuses all further reads & writes fail-closed.
    assert!(matches!(
        st.get_page_meta(pid(1), &local()),
        Err(StorageError::KernelPoisoned { .. })
    ));
    assert!(matches!(
        st.commit(&WriteBatch::new(req("ep3")).push(mk_page(3, 1, "x"))),
        Err(StorageError::KernelPoisoned { .. })
    ));

    // Confirm fsyncgate hazard: page_cache diverged from durable!
    assert_ne!(
        disk.page_cache_bytes(STORE_FILE_NAME),
        disk.durable_bytes(STORE_FILE_NAME)
    );
    drop(st);

    // Process exits while OS page_cache survives!
    disk.crash_process_keep_page_cache();
    assert_ne!(
        disk.page_cache_bytes(STORE_FILE_NAME),
        disk.durable_bytes(STORE_FILE_NAME)
    );

    // Reopen runs d33 fadvise(DontNeed) cache eviction + integrity check + clears poison.marker!
    let st2 = Storage::open_with_backend(
        disk.open_backend(STORE_FILE_NAME),
        disk.storage_hooks(STORE_FILE_NAME),
        OpenOptions::default(),
    )
    .unwrap();
    let h = st2.health().unwrap();
    assert!(h.recovery_barrier_ran);
    assert!(h.cleared_poison_marker);
    assert!(!disk.has_poison_marker());
    assert!(disk.stats().page_cache_evictions >= 1);
    assert_eq!(h.epoch, 1);
    assert!(st2.get_page_meta(pid(1), &local()).is_ok());
    assert_eq!(
        st2.get_page_meta(pid(2), &local()),
        Err(StorageError::NotFound),
        "phantom epoch-2 MUST NOT survive d33 eviction"
    );

    // Store continues committing cleanly after recovery.
    let r3 = st2
        .commit(&WriteBatch::new(req("ep3-after-recover")).push(mk_page(3, 1, "recovered-ok")))
        .unwrap();
    assert_eq!(r3.epoch, 2);
    st2.verify_integrity().unwrap();
    st2.close().unwrap();
}

#[cfg(target_os = "linux")]
struct SigkillChildGuard(Option<std::process::Child>);

#[cfg(target_os = "linux")]
impl Drop for SigkillChildGuard {
    fn drop(&mut self) {
        if let Some(mut c) = self.0.take() {
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

#[cfg(target_os = "linux")]
#[test]
fn s05_linux_real_sigkill_five_boundaries() {
    if let Ok(boundary) = std::env::var("GBRAIN_SIGKILL_BOUNDARY") {
        let dir = PathBuf::from(std::env::var("GBRAIN_SIGKILL_DIR").unwrap());
        let st = Storage::open(&dir, OpenOptions::default()).unwrap();
        match boundary.as_str() {
            "1" => {
                // Boundary 1: single-page upsert commit, then spin waiting for SIGKILL.
                st.commit(&WriteBatch::new(req("sk-b1")).push(mk_page(1, 1, "boundary-1-durable")))
                    .unwrap();
            }
            "2" => {
                // Boundary 2: multi-op WriteOverlay (upsert + links + aliases + chunks).
                let b = WriteBatch::new(req("sk-b2"))
                    .push(mk_page(2, 1, "b2-a"))
                    .push(mk_page(3, 1, "b2-b"));
                st.commit(&b).unwrap();
            }
            "3" => {
                // Boundary 3: soft-delete + ACL update.
                let mut restricted = PolicyKey::public_world(src("notes"));
                restricted.page_readers =
                    PageReaders::AllowList(vec![Principal::new("member:alice").unwrap()]);
                let mut p3 = PageWriteInput {
                    page_id: pid(3),
                    source_id: src("notes"),
                    slug: slug("doc/003"),
                    title: txt("Restricted"),
                    member_owner_id: None,
                    page_type: txt("note"),
                    policy: restricted,
                    effective_date_us: ts(500),
                    body: "secret-after-b3".into(),
                    sections: Vec::new(),
                    chunks: Vec::new(),
                    links: Vec::new(),
                    aliases: Vec::new(),
                };
                p3.chunks = vec![ChunkWriteInput {
                    chunk_id: cid(3099),
                    section_id: 0,
                    byte_start: 0,
                    byte_end: 15,
                    doc_len: 2,
                }];
                let b = WriteBatch::new(req("sk-b3"))
                    .push(WriteOp::SoftDeletePage {
                        page_id: pid(2),
                        deleted_at_us: ts(600),
                    })
                    .push(WriteOp::UpsertPage(Box::new(p3)));
                st.commit(&b).unwrap();
            }
            "4" => {
                // Boundary 4: W34 101-mention multi-batch interrupted by SIGKILL after batch 0 of 3!
                let b = WriteBatch::new(req("sk-b4-0")).push(WriteOp::RecordBatchReceipt(
                    BatchReceipt {
                        source_id: src("mentions"),
                        run_id: txt("run-101-kill"),
                        batch_index: 0,
                        expected_batches: 3,
                        item_count: 50,
                        status: BatchReceiptStatus::Committed,
                        recorded_at_us: ts(700),
                    },
                ));
                st.commit(&b).unwrap();
            }
            _ => unreachable!(),
        }
        println!("\nGBRAIN_SIGKILL_READY");
        let _ = std::io::Write::flush(&mut std::io::stdout());
        loop {
            std::thread::sleep(std::time::Duration::from_secs(60));
        }
    }

    let dir = std::env::temp_dir().join(format!("gbrain-next-sigkill-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let exe = std::env::current_exe().unwrap();

    for boundary in ["1", "2", "3", "4"] {
        let mut guard = SigkillChildGuard(Some(
            Command::new(&exe)
                .args([
                    "--exact",
                    "s05_linux_real_sigkill_five_boundaries",
                    "--nocapture",
                ])
                .env("GBRAIN_SIGKILL_BOUNDARY", boundary)
                .env("GBRAIN_SIGKILL_DIR", &dir)
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .expect("spawn sigkill worker"),
        ));
        let stdout = guard.0.as_mut().unwrap().stdout.take().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let reader_handle = std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut line = String::new();
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) | Err(_) => {
                        let _ = tx.send(false);
                        break;
                    }
                    Ok(_) if line.contains("GBRAIN_SIGKILL_READY") => {
                        let _ = tx.send(true);
                        break;
                    }
                    Ok(_) => {}
                }
            }
        });
        let ready = rx
            .recv_timeout(std::time::Duration::from_secs(15))
            .unwrap_or_else(|_| panic!("worker timed out before READY on boundary {boundary}"));
        assert!(ready, "worker exited before READY on boundary {boundary}");
        // Send real OS SIGKILL!
        let mut child = guard.0.take().unwrap();
        child.kill().unwrap();
        let status = child.wait().unwrap();
        let _ = reader_handle.join();
        assert!(
            !status.success(),
            "child must terminate via SIGKILL on boundary {boundary}"
        );

        // Reopen immediately after SIGKILL: d33 barrier MUST run and integrity MUST hold!
        let st = Storage::open(&dir, OpenOptions::default()).unwrap();
        assert!(
            st.health().unwrap().recovery_barrier_ran,
            "d33 barrier must run after SIGKILL boundary {boundary}"
        );
        st.verify_integrity().unwrap();
        if boundary == "4" {
            // W34: interrupted 101-mention run MUST remain incomplete!
            let axes = st.compute_completeness(&[src("mentions")]).unwrap();
            assert!(
                !axes.structured_index_complete,
                "W34 interrupted run must stay incomplete after SIGKILL"
            );
        }
        st.close().unwrap();
    }

    // Boundary 5: post-crash reopen + continued commits + clean close!
    let st = Storage::open(&dir, OpenOptions::default()).unwrap();
    let r = st
        .commit(&WriteBatch::new(req("sk-b5")).push(mk_page(5, 1, "post-sigkill-continued")))
        .unwrap();
    assert_eq!(r.epoch, 5);
    assert!(st.get_page_meta(pid(1), &local()).is_ok());
    assert_eq!(
        st.get_page_meta(pid(2), &local()),
        Err(StorageError::NotFound),
        "page 2 remains soft-deleted"
    );
    assert!(st.get_page_meta(pid(5), &local()).is_ok());
    st.verify_integrity().unwrap();
    st.close().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

#[derive(Debug)]
struct UnsupportedSyncBackend {
    inner: gbrain_next_sim::SimStorageBackend,
    fail_kind: u8,
}
impl redb::StorageBackend for UnsupportedSyncBackend {
    fn len(&self) -> Result<u64, redb::BackendError> {
        self.inner.len()
    }
    fn read(&self, o: u64, out: &mut [u8]) -> Result<(), redb::BackendError> {
        self.inner.read(o, out)
    }
    fn set_len(&self, l: u64) -> Result<(), redb::BackendError> {
        self.inner.set_len(l)
    }
    fn write(&self, o: u64, d: &[u8]) -> Result<(), redb::BackendError> {
        self.inner.write(o, d)
    }
    fn sync_data(&self) -> Result<(), redb::BackendError> {
        match self.fail_kind {
            0 => Err(redb::BackendError::Unsupported),
            _ => Err(redb::BackendError::Io(std::io::Error::new(
                std::io::ErrorKind::Unsupported,
                "ENOTSUP",
            ))),
        }
    }
}

#[test]
fn s06_compact_close_drop_eio_and_init_crash_and_barrier_backend() {
    // 1. compact() EIO unconditionally poisons handle and triggers d33 barrier on reopen!
    let disk = SimDisk::new(201, FaultPlan::none());
    let st = Storage::open_with_backend(
        disk.open_backend(STORE_FILE_NAME),
        disk.storage_hooks(STORE_FILE_NAME),
        OpenOptions::default(),
    )
    .unwrap();
    let mut prng = 0x9e37_79b9_7f4a_7c15_u64;
    let mut make_incompressible = |len: usize| -> String {
        (0..len)
            .map(|_| {
                prng ^= prng << 13;
                prng ^= prng >> 7;
                prng ^= prng << 17;
                (b'!' + (prng % 90) as u8) as char
            })
            .collect()
    };
    for i in 1_u64..=24 {
        let body = make_incompressible(8192);
        st.commit(&WriteBatch::new(req(&format!("cm-{i}"))).push(mk_page(i, 1, &body)))
            .unwrap();
    }
    let mut purge_batch = WriteBatch::new(req("cm-purge"));
    for i in 1_u64..=20 {
        purge_batch = purge_batch.push(WriteOp::PurgePage { page_id: pid(i) });
    }
    st.commit(&purge_batch).unwrap();
    disk.set_plan(FaultPlan {
        fsync_error_pm: 1000,
        fsyncgate_clear_dirty_on_eio: true,
        ..FaultPlan::none()
    });
    let err = st.compact().unwrap_err();
    assert!(matches!(err, StorageError::KernelPoisoned { .. }));
    assert!(st.is_poisoned());
    assert!(disk.has_poison_marker());
    let records_before_drop = disk.poison_records().len();
    assert_eq!(records_before_drop, 1);
    drop(st);
    // Drop on already-poisoned handle preserves original poison correlation ID!
    assert_eq!(disk.poison_records().len(), 1);
    disk.crash_process_keep_page_cache();
    let st2 = Storage::open_with_backend(
        disk.open_backend(STORE_FILE_NAME),
        disk.storage_hooks(STORE_FILE_NAME),
        OpenOptions::default(),
    )
    .unwrap();
    assert!(st2.health().unwrap().recovery_barrier_ran);
    assert!(st2.health().unwrap().cleared_poison_marker);
    st2.verify_integrity().unwrap();
    st2.close().unwrap();

    // 2. close() EIO poisons handle and preserves d33 barrier on reopen!
    let disk_c = SimDisk::new(202, FaultPlan::none());
    let stc = Storage::open_with_backend(
        disk_c.open_backend(STORE_FILE_NAME),
        disk_c.storage_hooks(STORE_FILE_NAME),
        OpenOptions::default(),
    )
    .unwrap();
    stc.commit(&WriteBatch::new(req("cl-1")).push(mk_page(1, 1, "body")))
        .unwrap();
    disk_c.set_plan(FaultPlan {
        fsync_error_pm: 1000,
        ..FaultPlan::none()
    });
    let close_err = stc.close().unwrap_err();
    assert!(matches!(close_err, StorageError::KernelPoisoned { .. }));
    assert!(disk_c.has_poison_marker());
    disk_c.crash_process_keep_page_cache();
    let reopened_close = Storage::open_with_backend(
        disk_c.open_backend(STORE_FILE_NAME),
        disk_c.storage_hooks(STORE_FILE_NAME),
        OpenOptions::default(),
    )
    .unwrap();
    assert!(reopened_close.health().unwrap().recovery_barrier_ran);
    assert!(reopened_close.health().unwrap().cleared_poison_marker);
    reopened_close.close().unwrap();

    // 3. Drop without close() on EIO preserves poison.marker & d33 barrier!
    let disk_d = SimDisk::new(203, FaultPlan::none());
    let std_h = Storage::open_with_backend(
        disk_d.open_backend(STORE_FILE_NAME),
        disk_d.storage_hooks(STORE_FILE_NAME),
        OpenOptions::default(),
    )
    .unwrap();
    std_h
        .commit(&WriteBatch::new(req("dr-1")).push(mk_page(1, 1, "body")))
        .unwrap();
    disk_d.set_plan(FaultPlan {
        fsync_error_pm: 1000,
        ..FaultPlan::none()
    });
    drop(std_h);
    assert!(disk_d.has_poison_marker());
    disk_d.crash_process_keep_page_cache();
    let std_h2 = Storage::open_with_backend(
        disk_d.open_backend(STORE_FILE_NAME),
        disk_d.storage_hooks(STORE_FILE_NAME),
        OpenOptions::default(),
    )
    .unwrap();
    assert!(std_h2.health().unwrap().recovery_barrier_ran);
    std_h2.close().unwrap();

    // 4. Crash mid-initial store creation NEVER bricks subsequent open_with_backend!
    for crash_op in 1_u64..=6 {
        let disk_i = SimDisk::new(
            210 + crash_op,
            FaultPlan {
                crash_at_op: Some(crash_op),
                ..FaultPlan::none()
            },
        );
        let _ = Storage::open_with_backend(
            disk_i.open_backend(STORE_FILE_NAME),
            disk_i.storage_hooks(STORE_FILE_NAME),
            OpenOptions::default(),
        );
        if !disk_i.is_crashed() {
            disk_i.crash_power_loss();
        }
        disk_i.reboot();
        let recovered = Storage::open_with_backend(
            disk_i.open_backend(STORE_FILE_NAME),
            disk_i.storage_hooks(STORE_FILE_NAME),
            OpenOptions::default(),
        )
        .unwrap();
        recovered
            .commit(&WriteBatch::new(req("post-init")).push(mk_page(1, 1, "ok")))
            .unwrap();
        recovered.verify_integrity().unwrap();
        recovered.close().unwrap();
    }

    // 5. BarrierBackend on open_with_backend propagates EIO as KernelPoisoned while stamping durable=false!
    let disk_b = SimDisk::new(220, FaultPlan::none());
    let stb = Storage::open_with_backend(
        disk_b.open_backend(STORE_FILE_NAME),
        disk_b.storage_hooks(STORE_FILE_NAME),
        OpenOptions {
            durability: DurabilityMode::Barrier,
            ..OpenOptions::default()
        },
    )
    .unwrap();
    let r = stb
        .commit(&WriteBatch::new(req("bar-1")).push(mk_page(1, 1, "barrier")))
        .unwrap();
    assert!(!r.durable);
    disk_b.set_plan(FaultPlan {
        fsync_error_pm: 1000,
        ..FaultPlan::none()
    });
    assert!(matches!(
        stb.commit(&WriteBatch::new(req("bar-2")).push(mk_page(2, 1, "eio"))),
        Err(StorageError::KernelPoisoned { .. })
    ));
    assert!(stb.is_poisoned());
    drop(stb);

    // 6. Zeroing the first 9 magic bytes of a populated store returns StoreCorrupt (NEVER wipes!).
    let disk_z = SimDisk::new(221, FaultPlan::none());
    let stz = Storage::open_with_backend(
        disk_z.open_backend(STORE_FILE_NAME),
        disk_z.storage_hooks(STORE_FILE_NAME),
        OpenOptions::default(),
    )
    .unwrap();
    stz.commit(&WriteBatch::new(req("z-1")).push(mk_page(1, 1, "precious data")))
        .unwrap();
    stz.close().unwrap();
    let f = disk_z.open(STORE_FILE_NAME);
    f.write_at(0, &[0_u8; 9]).unwrap();
    f.sync().unwrap();
    let z_err = Storage::open_with_backend(
        disk_z.open_backend(STORE_FILE_NAME),
        disk_z.storage_hooks(STORE_FILE_NAME),
        OpenOptions::default(),
    )
    .unwrap_err();
    assert!(
        matches!(z_err, StorageError::StoreCorrupt { .. }),
        "expected StoreCorrupt, got {z_err:?}"
    );
    // Durable file must NOT have been truncated to 0!
    assert!(disk_z.durable_bytes(STORE_FILE_NAME).len() > 9);

    // 7. BarrierBackend suppresses BackendError::Unsupported and ENOTSUP while propagating EIO!
    for fail_kind in [0_u8, 1_u8] {
        let du = SimDisk::new(230 + u64::from(fail_kind), FaultPlan::none());
        let stu = Storage::open_with_backend(
            UnsupportedSyncBackend {
                inner: du.open_backend(STORE_FILE_NAME),
                fail_kind,
            },
            du.storage_hooks(STORE_FILE_NAME),
            OpenOptions {
                durability: DurabilityMode::Barrier,
                ..OpenOptions::default()
            },
        )
        .unwrap();
        let rc = stu
            .commit(&WriteBatch::new(req("unsup-1")).push(mk_page(1, 1, "barrier ok")))
            .unwrap();
        assert!(!rc.durable);
        assert!(!stu.is_poisoned());
        stu.close().unwrap();
    }
}

#[test]
fn s07_mid_init_crash_recovery_barrier_unsupported_and_verify_on_open() {
    // (a) Mid-init crash + reopen on Barrier backend whose raw sync_data returns Unsupported/ENOTSUP.
    for fail_kind in [0_u8, 1_u8] {
        for crash_op in 1_u64..=6 {
            let disk = SimDisk::new(
                300 + u64::from(fail_kind) * 20 + crash_op,
                FaultPlan {
                    crash_at_op: Some(crash_op),
                    probe_returns_enotsup: true,
                    ..FaultPlan::none()
                },
            );
            let opts = OpenOptions {
                durability: DurabilityMode::Barrier,
                ..OpenOptions::default()
            };
            let _ = Storage::open_with_backend(
                UnsupportedSyncBackend {
                    inner: disk.open_backend(STORE_FILE_NAME),
                    fail_kind,
                },
                disk.storage_hooks(STORE_FILE_NAME),
                opts,
            );
            if !disk.is_crashed() {
                disk.crash_power_loss();
            }
            disk.reboot();
            let mut recover_plan = FaultPlan::none();
            recover_plan.probe_returns_enotsup = true;
            disk.set_plan(recover_plan);
            let recovered = Storage::open_with_backend(
                UnsupportedSyncBackend {
                    inner: disk.open_backend(STORE_FILE_NAME),
                    fail_kind,
                },
                disk.storage_hooks(STORE_FILE_NAME),
                opts,
            )
            .expect(
                "Barrier mid-init crash must recover even when raw sync_data returns Unsupported",
            );
            let rc = recovered
                .commit(&WriteBatch::new(req("post-bar-init")).push(mk_page(1, 1, "recovered")))
                .unwrap();
            assert!(!rc.durable);
            recovered.verify_integrity().unwrap();
            recovered.close().unwrap();
        }
    }
}

#[test]
fn s07b_mid_init_crash_verify_integrity_on_open_recovers() {
    // (b) Mid-init crash + reopen with verify_integrity_on_open=true must still recover cleanly!
    for crash_op in 1_u64..=6 {
        let disk = SimDisk::new(
            400 + crash_op,
            FaultPlan {
                crash_at_op: Some(crash_op),
                ..FaultPlan::none()
            },
        );
        let _ = Storage::open_with_backend(
            disk.open_backend(STORE_FILE_NAME),
            disk.storage_hooks(STORE_FILE_NAME),
            OpenOptions::default(),
        );
        if !disk.is_crashed() {
            disk.crash_power_loss();
        }
        disk.reboot();
        let recovered = Storage::open_with_backend(
            disk.open_backend(STORE_FILE_NAME),
            disk.storage_hooks(STORE_FILE_NAME),
            OpenOptions {
                verify_integrity_on_open: true,
                ..OpenOptions::default()
            },
        )
        .expect("mid-init crash must recover even when verify_integrity_on_open=true");
        recovered
            .commit(&WriteBatch::new(req("post-verify-init")).push(mk_page(1, 1, "ok")))
            .unwrap();
        recovered.verify_integrity().unwrap();
        recovered.close().unwrap();
    }

    // (c) Negative control: FullSync mode must NOT suppress Unsupported sync_data during had_init recovery.
    let disk_fs = SimDisk::new(
        450,
        FaultPlan {
            crash_at_op: Some(2),
            ..FaultPlan::none()
        },
    );
    let _ = Storage::open_with_backend(
        disk_fs.open_backend(STORE_FILE_NAME),
        disk_fs.storage_hooks(STORE_FILE_NAME),
        OpenOptions::default(),
    );
    if !disk_fs.is_crashed() {
        disk_fs.crash_power_loss();
    }
    disk_fs.reboot();
    let fs_err = Storage::open_with_backend(
        UnsupportedSyncBackend {
            inner: disk_fs.open_backend(STORE_FILE_NAME),
            fail_kind: 0,
        },
        disk_fs.storage_hooks(STORE_FILE_NAME),
        OpenOptions::default(),
    )
    .unwrap_err();
    assert!(matches!(fs_err, StorageError::IoFailure { .. }));
}

#[test]
fn s08_pass1_poison_persist_failure_surfaces_and_evicts_ro() {
    use gbrain_next_storage::StorageHooks;
    use std::io;
    use std::sync::Arc;

    #[derive(Debug)]
    struct FailPoisonHooks {
        inner: Arc<dyn StorageHooks>,
        evicts: Arc<std::sync::atomic::AtomicUsize>,
    }
    impl StorageHooks for FailPoisonHooks {
        fn probe_full_sync(&self) -> io::Result<()> {
            self.inner.probe_full_sync()
        }
        fn evict_page_cache(&self) -> io::Result<()> {
            self.evicts
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            self.inner.evict_page_cache()
        }
        fn has_poison_marker(&self) -> io::Result<bool> {
            self.inner.has_poison_marker()
        }
        fn write_poison_artifacts(
            &self,
            _: &gbrain_next_storage::PoisonRecord,
        ) -> io::Result<Option<std::path::PathBuf>> {
            Err(io::Error::new(
                io::ErrorKind::StorageFull,
                "enospc writing poison marker",
            ))
        }
        fn clear_poison_marker(&self) -> io::Result<()> {
            self.inner.clear_poison_marker()
        }
        fn has_dirty_marker(&self) -> io::Result<bool> {
            self.inner.has_dirty_marker()
        }
        fn set_dirty_marker(&self) -> io::Result<()> {
            self.inner.set_dirty_marker()
        }
        fn clear_dirty_marker(&self) -> io::Result<()> {
            self.inner.clear_dirty_marker()
        }
        fn is_writer_lock_held(&self) -> bool {
            self.inner.is_writer_lock_held()
        }
        fn has_init_marker(&self) -> io::Result<bool> {
            self.inner.has_init_marker()
        }
        fn set_init_marker(&self) -> io::Result<()> {
            self.inner.set_init_marker()
        }
        fn clear_init_marker(&self) -> io::Result<()> {
            self.inner.clear_init_marker()
        }
        fn poison_marker_fingerprint(&self) -> io::Result<Option<String>> {
            self.inner.poison_marker_fingerprint()
        }
        fn dirty_marker_fingerprint(&self) -> io::Result<Option<String>> {
            self.inner.dirty_marker_fingerprint()
        }
        fn recovery_generation(&self) -> io::Result<u64> {
            self.inner.recovery_generation()
        }
        fn bump_recovery_generation(&self) -> io::Result<u64> {
            self.inner.bump_recovery_generation()
        }
    }

    let disk = SimDisk::new(908, FaultPlan::none());
    let evicts = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let hooks = Arc::new(FailPoisonHooks {
        inner: disk.storage_hooks(STORE_FILE_NAME),
        evicts: evicts.clone(),
    });
    let st = Storage::open_with_backend(
        disk.open_backend(STORE_FILE_NAME),
        hooks.clone(),
        OpenOptions::default(),
    )
    .unwrap();
    st.commit(&WriteBatch::new(req("s08-seed")).push(mk_page(1, 1, "seed")))
        .unwrap();

    // Inject persistent sync EIO so next commit triggers poison_handle AND poison artifact write fails!
    disk.set_plan(FaultPlan {
        fsync_error_pm: 1000,
        ..FaultPlan::none()
    });
    let err = st
        .commit(&WriteBatch::new(req("s08-eio")).push(mk_page(2, 2, "fail")))
        .unwrap_err();
    match &err {
        StorageError::KernelPoisoned {
            message,
            trace_path,
            ..
        } => {
            assert!(trace_path.is_none());
            assert!(
                message.contains("enospc") || message.contains("poison_marker_persist_failed"),
                "KernelPoisoned must surface poison-marker persistence failure, got: {message}"
            );
        }
        other => panic!("expected KernelPoisoned, got {other:?}"),
    }
    // Even while st is still alive, a concurrent ReadOnly open must run evict_page_cache
    // because poison persistence failed and writer lock was released while .dirty.marker remains.
    assert!(st.is_poisoned());
    let before_evicts = evicts.load(std::sync::atomic::Ordering::Relaxed);
    let ro_err = Storage::open_with_backend(
        disk.open_backend(STORE_FILE_NAME),
        hooks,
        OpenOptions {
            mode: gbrain_next_storage::OpenMode::ReadOnly,
            ..OpenOptions::default()
        },
    )
    .unwrap_err();
    assert!(matches!(
        ro_err,
        StorageError::StoreUnreadable {
            reason: gbrain_next_storage::StoreUnreadableReason::IntegrityFailed,
            ..
        }
    ));
    assert!(
        evicts.load(std::sync::atomic::Ordering::Relaxed) > before_evicts,
        "concurrent ReadOnly open must trigger evict_page_cache after poison persistence failure"
    );
    drop(st);
}

#[test]
fn s09_check_snapshot_and_recovery_negative_controls() {
    use gbrain_next_sim::check::{Class, Committed, Model, Reopen, check_recovery, check_snapshot};

    let c1 = Committed {
        snapshot: 0,
        version: 1,
        writes: vec![(b"k1".to_vec(), Some(b"v1".to_vec()))],
    };
    let c2 = Committed {
        snapshot: 1,
        version: 2,
        writes: vec![(b"k2".to_vec(), Some(b"v2".to_vec()))],
    };
    let c3 = Committed {
        snapshot: 2,
        version: 3,
        writes: vec![(b"k3".to_vec(), Some(b"v3".to_vec()))],
    };

    // check_snapshot positive & negative control (Class::Torn)
    let mut m1 = Model::new();
    m1.insert(b"k1".to_vec(), b"v1".to_vec());
    assert!(check_snapshot(&m1, &[c1.clone(), c2.clone()], 1).is_ok());
    let mut torn = m1.clone();
    torn.insert(b"k2".to_vec(), b"corrupt".to_vec());
    assert_eq!(
        check_snapshot(&torn, &[c1.clone(), c2.clone()], 1)
            .unwrap_err()
            .class,
        Class::Torn
    );

    let one = std::slice::from_ref(&c1);
    // Reopen::Panicked -> Class::Corrupt
    let v_panic = check_recovery(one, &[], false, &Reopen::Panicked("boom".into()));
    assert_eq!(v_panic.violations.len(), 1);
    assert_eq!(v_panic.violations[0].class, Class::Corrupt);

    // Reopen::Refused after honest crash -> Class::Corrupt; after lie -> refused=true, 0 violations
    let v_ref_honest = check_recovery(one, &[], false, &Reopen::Refused("corrupt".into()));
    assert!(v_ref_honest.refused);
    assert_eq!(v_ref_honest.violations[0].class, Class::Corrupt);
    let v_ref_lie = check_recovery(one, &[], true, &Reopen::Refused("corrupt".into()));
    assert!(v_ref_lie.refused);
    assert_eq!(v_ref_lie.violations.len(), 0);

    // Unknown version -> Class::Corrupt
    let v_unk = check_recovery(
        one,
        &[],
        false,
        &Reopen::Opened {
            version: 99,
            state: m1.clone(),
        },
    );
    assert_eq!(v_unk.violations[0].class, Class::Corrupt);

    // State prefix mismatch -> Class::Torn
    let v_mismatch = check_recovery(
        one,
        &[],
        false,
        &Reopen::Opened {
            version: 1,
            state: torn,
        },
    );
    assert_eq!(v_mismatch.violations[0].class, Class::Torn);

    // Half-applied in_doubt (v2 between acked=1 and doubt_max=3) -> Class::Torn
    let mut m2 = m1.clone();
    m2.insert(b"k2".to_vec(), b"v2".to_vec());
    let v_half = check_recovery(
        &[c1],
        &[c2, c3],
        false,
        &Reopen::Opened {
            version: 2,
            state: m2,
        },
    );
    assert_eq!(v_half.violations[0].class, Class::Torn);
}
