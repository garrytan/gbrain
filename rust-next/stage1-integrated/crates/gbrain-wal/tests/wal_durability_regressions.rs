#![forbid(unsafe_code)]

use gbrain_contract::{
    ContractError, DurableFs, EdgeDeltaOp, LinkKind, Lsn, PackedEdgeDelta, WAL_BATCH_HEADER_BYTES,
    WAL_SEGMENT_HEADER_BYTES, WalBatchHeader, WalOp,
};
#[cfg(unix)]
use gbrain_wal::OsDurableFs;
use gbrain_wal::{SimDiskFs, WalConfig, WalEngine, WalError};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

fn sample_put(slot: u32, req: Option<&str>, body_len: usize) -> WalOp {
    WalOp::PutPage {
        dense_slot: slot,
        page_id: u64::from(slot) + 1,
        source_id: "default".into(),
        slug: format!("notes/doc-{slot}"),
        title: format!("Doc {slot}"),
        page_type: "note".into(),
        body: "x".repeat(body_len),
        acl_ref: 0,
        is_public_world: true,
        member_owner_id: None,
        effective_date_us: 1_700_000_000_000_000,
        revision: 1,
        chunks: vec![],
        edge_deltas: vec![PackedEdgeDelta {
            src_slot: slot,
            dst_slot: slot + 1,
            kind: LinkKind::WikiLink,
            op: EdgeDeltaOp::Add,
        }],
        request_id: req.map(ToString::to_string),
        payload_sha256: req.map(|s| format!("sha256-{s}")),
    }
}

struct FaultFs {
    inner: Arc<SimDiskFs>,
    fail_preallocate: AtomicBool,
    partial_write_fail_once: AtomicBool,
    fail_wal_write_target_seg: std::sync::Mutex<Option<String>>,
    fail_receipt_write: AtomicBool,
    panic_on_write_once: AtomicBool,
    fail_sync_dir_after_seg_rename: std::sync::Mutex<Option<String>>,
    arm_sync_dir_fail: AtomicBool,
    sync_delay_ms: std::sync::atomic::AtomicU64,
}

impl FaultFs {
    fn new(inner: Arc<SimDiskFs>) -> Self {
        Self {
            inner,
            fail_preallocate: AtomicBool::new(false),
            partial_write_fail_once: AtomicBool::new(false),
            fail_wal_write_target_seg: std::sync::Mutex::new(None),
            fail_receipt_write: AtomicBool::new(false),
            panic_on_write_once: AtomicBool::new(false),
            fail_sync_dir_after_seg_rename: std::sync::Mutex::new(None),
            arm_sync_dir_fail: AtomicBool::new(false),
            sync_delay_ms: std::sync::atomic::AtomicU64::new(0),
        }
    }
}

impl DurableFs for FaultFs {
    fn preallocate_file(&self, rel_path: &Path, size_bytes: u64) -> io::Result<()> {
        if self.fail_preallocate.load(Ordering::SeqCst) {
            return Err(io::Error::other("injected ENOSPC on preallocate_file"));
        }
        self.inner.preallocate_file(rel_path, size_bytes)
    }

    fn write_at(&self, rel_path: &Path, offset: u64, data: &[u8]) -> io::Result<()> {
        if self.fail_receipt_write.load(Ordering::SeqCst)
            && rel_path
                .to_string_lossy()
                .contains("idempotency_receipts.json")
        {
            return Err(io::Error::other(
                "injected EIO on idempotency_receipts.json",
            ));
        }
        if self.panic_on_write_once.swap(false, Ordering::SeqCst)
            && offset >= WAL_SEGMENT_HEADER_BYTES as u64
        {
            panic!("injected simulated crash panic during WAL write_at");
        }
        if let Some(ref target) = *self.fail_wal_write_target_seg.lock().unwrap()
            && rel_path.to_string_lossy().ends_with(target)
            && offset >= WAL_SEGMENT_HEADER_BYTES as u64
        {
            let partial = (data.len() / 2).max(1).min(data.len());
            self.inner.write_at(rel_path, offset, &data[..partial])?;
            return Err(io::Error::other(
                "injected EIO on targeted segment write_at",
            ));
        }
        if self.partial_write_fail_once.swap(false, Ordering::SeqCst) {
            let partial = (data.len() / 2).max(1).min(data.len());
            self.inner.write_at(rel_path, offset, &data[..partial])?;
            return Err(io::Error::other("injected partial write_at EIO"));
        }
        self.inner.write_at(rel_path, offset, data)
    }

    fn read_at(&self, rel_path: &Path, offset: u64, buf: &mut [u8]) -> io::Result<usize> {
        self.inner.read_at(rel_path, offset, buf)
    }

    fn read_all(&self, rel_path: &Path) -> io::Result<Vec<u8>> {
        self.inner.read_all(rel_path)
    }

    fn set_len(&self, rel_path: &Path, len: u64) -> io::Result<()> {
        self.inner.set_len(rel_path, len)
    }

    fn file_len(&self, rel_path: &Path) -> io::Result<u64> {
        self.inner.file_len(rel_path)
    }

    fn full_sync_file(&self, rel_path: &Path) -> io::Result<()> {
        let ms = self.sync_delay_ms.load(Ordering::Relaxed);
        if ms > 0 {
            std::thread::sleep(std::time::Duration::from_millis(ms));
        }
        self.inner.full_sync_file(rel_path)
    }

    fn sync_dir(&self, rel_dir: &Path) -> io::Result<()> {
        if rel_dir == Path::new("wal") && self.arm_sync_dir_fail.swap(false, Ordering::SeqCst) {
            return Err(io::Error::other("injected post-rename sync_dir EIO"));
        }
        self.inner.sync_dir(rel_dir)
    }

    fn atomic_rename(&self, from_rel: &Path, to_rel: &Path) -> io::Result<()> {
        self.inner.atomic_rename(from_rel, to_rel)?;
        if let Some(ref target) = *self.fail_sync_dir_after_seg_rename.lock().unwrap()
            && to_rel.to_string_lossy().ends_with(target)
        {
            self.arm_sync_dir_fail.store(true, Ordering::SeqCst);
        }
        Ok(())
    }

    fn remove_file(&self, rel_path: &Path) -> io::Result<()> {
        self.inner.remove_file(rel_path)
    }

    fn list_dir(&self, rel_dir: &Path) -> io::Result<Vec<String>> {
        self.inner.list_dir(rel_dir)
    }

    fn exists(&self, rel_path: &Path) -> bool {
        self.inner.exists(rel_path)
    }

    fn write_atomic_0600(&self, rel_path: &Path, data: &[u8]) -> io::Result<()> {
        self.inner.write_atomic_0600(rel_path, data)
    }
}

#[test]
fn zero_magic_torn_header_and_nonzero_tail_fail_closed() {
    let mut torn_hdr = [0_u8; WAL_BATCH_HEADER_BYTES];
    torn_hdr[12] = 0xAA;
    let err = WalBatchHeader::decode(&torn_hdr)
        .expect_err("zero-magic header with non-zero bytes in [4..72] must fail closed");
    assert!(matches!(err, ContractError::CorruptHeader(_)));
    assert_eq!(
        WalBatchHeader::decode(&[0_u8; WAL_BATCH_HEADER_BYTES]).unwrap(),
        None
    );

    let sim = Arc::new(SimDiskFs::new());
    let cfg = WalConfig {
        segment_bytes: 4096,
        preallocate: true,
        max_wal_retain_bytes: 64 * 1024 * 1024,
        ..Default::default()
    };
    {
        let (wal, _) = WalEngine::open_or_create(sim.clone(), cfg.clone(), [0xA1; 16]).unwrap();
        wal.commit_op(sample_put(0, Some("r0"), 1500)).unwrap();
        wal.commit_op(sample_put(1, Some("r1"), 2600)).unwrap();
    }
    let seg1_path = Path::new("wal/wal-00000000000000000001.log");
    let seg1_len = sim.file_len(seg1_path).unwrap();
    sim.write_at(seg1_path, seg1_len - 16, &[0xDE, 0xAD, 0xBE, 0xEF])
        .unwrap();
    sim.full_sync_file(seg1_path).unwrap();
    let sealed_err = match WalEngine::open_or_create(sim.clone(), cfg.clone(), [0xA1; 16]) {
        Ok(_) => panic!("sealed segment with non-zero bytes after zero gap must fail closed"),
        Err(e) => e,
    };
    assert!(matches!(
        sealed_err,
        WalError::Contract(ContractError::CorruptHeader(_))
    ));

    let sim_trunc = Arc::new(SimDiskFs::new());
    let cfg_no_prealloc = WalConfig {
        segment_bytes: 4096,
        preallocate: false,
        max_wal_retain_bytes: 64 * 1024 * 1024,
        ..Default::default()
    };
    {
        let (wal, _) =
            WalEngine::open_or_create(sim_trunc.clone(), cfg_no_prealloc.clone(), [0xA2; 16])
                .unwrap();
        wal.commit_op(sample_put(0, Some("t0"), 128)).unwrap();
    }
    let seg1_no_pre = Path::new("wal/wal-00000000000000000001.log");
    let orig_len = sim_trunc.file_len(seg1_no_pre).unwrap();
    let seg2_hdr = gbrain_contract::WalSegmentHeader {
        version: gbrain_contract::STORE_FORMAT_VERSION,
        segment_id: 2,
        base_lsn: Lsn(2),
        segment_size_bytes: WAL_SEGMENT_HEADER_BYTES as u64,
        store_uuid: [0xA2; 16],
        flags: 0,
    }
    .encode();
    sim_trunc
        .write_at(Path::new("wal/wal-00000000000000000002.log"), 0, &seg2_hdr)
        .unwrap();
    sim_trunc
        .full_sync_file(Path::new("wal/wal-00000000000000000002.log"))
        .unwrap();
    sim_trunc
        .write_at(seg1_no_pre, orig_len, &[0x55; 16])
        .unwrap();
    sim_trunc.full_sync_file(seg1_no_pre).unwrap();
    let trunc_err =
        match WalEngine::open_or_create(sim_trunc.clone(), cfg_no_prealloc.clone(), [0xA2; 16]) {
            Ok(_) => panic!("sealed segment with <72B non-zero truncated tail must fail closed"),
            Err(e) => e,
        };
    assert!(matches!(
        trunc_err,
        WalError::Contract(ContractError::CorruptHeader(_))
    ));

    let sim_active = Arc::new(SimDiskFs::new());
    {
        let (wal, _) =
            WalEngine::open_or_create(sim_active.clone(), cfg.clone(), [0xA3; 16]).unwrap();
        wal.commit_op(sample_put(0, Some("a0"), 200)).unwrap();
    }
    let active_seg = Path::new("wal/wal-00000000000000000001.log");
    let active_len = sim_active.file_len(active_seg).unwrap();
    sim_active
        .write_at(active_seg, active_len - 32, &[0xAB; 16])
        .unwrap();
    sim_active.full_sync_file(active_seg).unwrap();

    let (_wal_rw, rec_rw) =
        WalEngine::open_or_create(sim_active.clone(), cfg.clone(), [0xA3; 16]).unwrap();
    assert!(
        rec_rw.torn_tail_fenced,
        "RW recovery must flag torn_tail_fenced on non-zero tail after zero gap"
    );
    let mut tail_check = vec![0_u8; 32];
    sim_active
        .read_at(active_seg, active_len - 32, &mut tail_check)
        .unwrap();
    assert!(
        tail_check.iter().all(|&b| b == 0),
        "RW recovery must zero non-zero tail bytes on active segment"
    );

    let sim_active_short = Arc::new(SimDiskFs::new());
    {
        let (wal, _) = WalEngine::open_or_create(
            sim_active_short.clone(),
            cfg_no_prealloc.clone(),
            [0xA4; 16],
        )
        .unwrap();
        wal.commit_op(sample_put(0, Some("s0"), 128)).unwrap();
    }
    let short_seg = Path::new("wal/wal-00000000000000000001.log");
    let short_len = sim_active_short.file_len(short_seg).unwrap();
    sim_active_short
        .write_at(short_seg, short_len, &[0xCC; 24])
        .unwrap();
    sim_active_short.full_sync_file(short_seg).unwrap();
    let (_wal_short, rec_short) =
        WalEngine::open_or_create(sim_active_short.clone(), cfg_no_prealloc, [0xA4; 16]).unwrap();
    assert!(
        rec_short.torn_tail_fenced,
        "RW recovery must flag torn_tail_fenced on <72B non-zero tail"
    );
    let mut short_check = vec![0_u8; 24];
    sim_active_short
        .read_at(short_seg, short_len, &mut short_check)
        .unwrap();
    assert!(
        short_check.iter().all(|&b| b == 0),
        "RW recovery must zero <72B non-zero tail on active segment"
    );
}

#[test]
fn failed_rollover_never_seals_or_unlinks_active_segment() {
    for use_atomic in [false, true] {
        let sim = Arc::new(SimDiskFs::new());
        let fault = Arc::new(FaultFs::new(sim.clone()));
        let cfg = WalConfig {
            segment_bytes: 4096,
            preallocate: true,
            max_wal_retain_bytes: 1,
            ..Default::default()
        };
        let (wal, _) = WalEngine::open_or_create(fault.clone(), cfg.clone(), [0xB1; 16]).unwrap();
        wal.commit_op(sample_put(0, Some("k0"), 1500)).unwrap();

        fault.fail_preallocate.store(true, Ordering::SeqCst);
        let big_op = sample_put(1, Some("k1"), 3000);
        let err = if use_atomic {
            wal.commit_ops_atomic(vec![big_op]).unwrap_err()
        } else {
            wal.commit_op(big_op).unwrap_err()
        };
        assert!(matches!(err, WalError::Io(_)));
        fault.fail_preallocate.store(false, Ordering::SeqCst);

        let reclaimed = wal.mark_checkpointed(wal.durable_lsn(), 1).unwrap();
        assert!(
            !reclaimed.contains(&1),
            "active segment 1 must never be reclaimed after failed rollover (use_atomic={use_atomic})"
        );
        assert!(
            sim.exists(Path::new("wal/wal-00000000000000000001.log")),
            "active segment file wal-00000000000000000001.log must still exist on disk (use_atomic={use_atomic})"
        );

        let small = sample_put(2, Some("k2"), 128);
        if use_atomic {
            wal.commit_ops_atomic(vec![small]).unwrap();
        } else {
            wal.commit_op(small).unwrap();
        }
        drop(wal);

        let (_reopened, rec) =
            WalEngine::open_or_create(sim.clone(), cfg, [0xB1; 16]).expect("reopen must succeed");
        assert_eq!(rec.durable_lsn, Lsn(3));
        assert_eq!(rec.recovered_ops.len(), 3);
        let recovered_slots: Vec<u32> = rec
            .recovered_ops
            .iter()
            .filter_map(|(_, op)| match op {
                WalOp::PutPage { dense_slot, .. } => Some(*dense_slot),
                _ => None,
            })
            .collect();
        assert_eq!(recovered_slots, vec![0, 2]);
    }
}

#[test]
fn partial_write_at_poisons_wal_and_guards_scrub_and_downgrade() {
    for use_atomic in [false, true] {
        let sim = Arc::new(SimDiskFs::new());
        let fault = Arc::new(FaultFs::new(sim.clone()));
        let cfg = WalConfig {
            segment_bytes: 64 * 1024,
            preallocate: true,
            ..Default::default()
        };
        let (wal, _) = WalEngine::open_or_create(fault.clone(), cfg.clone(), [0xC1; 16]).unwrap();
        wal.commit_op(sample_put(0, Some("p0"), 128)).unwrap();

        fault.partial_write_fail_once.store(true, Ordering::SeqCst);
        let op1 = sample_put(1, Some("p1"), 512);
        let err = if use_atomic {
            wal.commit_ops_atomic(vec![op1]).unwrap_err()
        } else {
            wal.commit_op(op1).unwrap_err()
        };
        assert!(
            matches!(err, WalError::OutcomeUnknown { .. }),
            "partial write_at must fail closed with OutcomeUnknown (got {err:?}, use_atomic={use_atomic})"
        );
        assert!(
            sim.exists(Path::new("poison.marker")),
            "partial write_at must persist poison.marker"
        );

        assert!(matches!(
            wal.commit_op(sample_put(2, Some("p2"), 64)),
            Err(WalError::Poisoned(_))
        ));
        assert!(matches!(
            wal.physical_scrub_wal(Lsn(1)),
            Err(WalError::Poisoned(_))
        ));
        assert!(matches!(wal.downgrade_to_v1(1), Err(WalError::Poisoned(_))));
    }

    let sim = Arc::new(SimDiskFs::new());
    let fault = Arc::new(FaultFs::new(sim.clone()));
    let cfg = WalConfig {
        segment_bytes: 64 * 1024,
        preallocate: true,
        ..Default::default()
    };
    let (wal, _) = WalEngine::open_or_create(fault.clone(), cfg, [0xC2; 16]).unwrap();
    let r0 = wal.commit_op(sample_put(0, Some("s0"), 128)).unwrap();
    wal.mark_checkpointed(r0.lsn, 1).unwrap();
    *fault.fail_wal_write_target_seg.lock().unwrap() =
        Some("wal-00000000000000000002.log".to_string());
    let scrub_err = wal.physical_scrub_wal(r0.lsn).unwrap_err();
    assert!(matches!(
        scrub_err,
        WalError::OutcomeUnknown { .. } | WalError::Io(_)
    ));
    assert!(
        !sim.exists(Path::new("wal/wal-00000000000000000002.log")),
        "failed physical_scrub_wal must remove orphan new segment wal-00000000000000000002.log"
    );
    assert!(
        sim.exists(Path::new("poison.marker")),
        "failed physical_scrub_wal must poison WAL"
    );
}

#[test]
fn wal_tail_mask_normalizes_member_and_bare_aliases() {
    let sim = Arc::new(SimDiskFs::new());
    let cfg = WalConfig {
        segment_bytes: 64 * 1024,
        ..Default::default()
    };
    let (wal, _) = WalEngine::open_or_create(sim, cfg, [0xD1; 16]).unwrap();
    wal.commit_op(WalOp::RevokeGrant {
        principal_id: "alice-example".into(),
        revoked_rule_id: None,
        new_caller_grant_epoch: 0,
        revoked_at_us: 1_700_000_000_000_001,
    })
    .unwrap();
    let snap = wal.snapshot_coords();
    assert!(snap.4.revoked_principals.contains_key("alice-example"));
    assert!(
        snap.4
            .revoked_principals
            .contains_key("member:alice-example")
    );

    wal.commit_op(WalOp::RevokeGrant {
        principal_id: "member:bob-example".into(),
        revoked_rule_id: Some("7".into()),
        new_caller_grant_epoch: 0,
        revoked_at_us: 1_700_000_000_000_002,
    })
    .unwrap();
    let snap2 = wal.snapshot_coords();
    assert!(
        snap2
            .4
            .revoked_rule_grants
            .contains_key(&("bob-example".into(), 7))
    );
    assert!(
        snap2
            .4
            .revoked_rule_grants
            .contains_key(&("member:bob-example".into(), 7))
    );

    wal.commit_op(WalOp::GrantPrincipal {
        principal_id: "member:alice-example".into(),
        acl_ref: 3,
        new_caller_grant_epoch: 0,
        granted_at_us: 1_700_000_000_000_003,
    })
    .unwrap();
    let snap3 = wal.snapshot_coords();
    // Single-rule GrantPrincipal must NOT clear blanket revocation for unrelated rules!
    assert!(snap3.4.revoked_principals.contains_key("alice-example"));
    assert!(
        snap3
            .4
            .revoked_principals
            .contains_key("member:alice-example")
    );
    assert!(
        snap3
            .4
            .regranted_rule_grants
            .contains_key(&("alice-example".into(), 3))
    );
    assert!(
        snap3
            .4
            .regranted_rule_grants
            .contains_key(&("member:alice-example".into(), 3))
    );
    assert!(!snap3.4.is_rule_grant_revoked_since("alice-example", 3, 0));
    assert!(snap3.4.is_rule_grant_revoked_since("alice-example", 9, 0));
    assert!(snap3.4.is_principal_revoked_since("bob-example", 0));
    assert!(snap3.4.is_rule_grant_revoked_since("bob-example", 7, 0));
}

#[cfg(target_os = "linux")]
#[test]
fn linux_strace_wal_commit_and_atomic_rename_fsync_proof() {
    use std::process::Command;

    if let Ok(work_dir) = std::env::var("GBRAIN_WAL_STRACE_CHILD_DIR") {
        let root = PathBuf::from(work_dir);
        let fs = Arc::new(OsDurableFs::new(&root).expect("OsDurableFs::new"));
        let cfg = WalConfig {
            segment_bytes: 64 * 1024,
            preallocate: true,
            ..Default::default()
        };
        let (wal, _) = WalEngine::open_or_create(fs.clone(), cfg, [0xE1; 16]).unwrap();
        let rec = wal
            .commit_op(sample_put(0, Some("strace-req-1"), 256))
            .unwrap();
        wal.mark_checkpointed(rec.lsn, 1).unwrap();
        wal.physical_scrub_wal(rec.lsn).unwrap();
        fs.write_atomic_0600(Path::new("probe.marker"), b"durability-ok")
            .unwrap();
        return;
    }

    let strace_ok = Command::new("strace")
        .arg("--version")
        .status()
        .is_ok_and(|s| s.success());
    assert!(
        strace_ok,
        "strace must be installed on Linux for WAL fsync durability proof"
    );

    let pid = std::process::id();
    let work = std::env::temp_dir().join(format!("gbrain_wal_strace_proof_{pid}"));
    let _ = std::fs::remove_dir_all(&work);
    std::fs::create_dir_all(&work).unwrap();
    let db_dir = work.join("db");
    let trace_file = work.join("wal.strace");
    let exe = std::env::current_exe().expect("current test binary");

    let out = Command::new("strace")
        .args([
            "-f",
            "-y",
            "-e",
            "trace=fsync,fdatasync,rename,renameat,renameat2,mkdir,mkdirat",
            "-o",
            trace_file.to_str().unwrap(),
            exe.to_str().unwrap(),
            "--exact",
            "linux_strace_wal_commit_and_atomic_rename_fsync_proof",
            "--nocapture",
        ])
        .env("GBRAIN_WAL_STRACE_CHILD_DIR", &db_dir)
        .output()
        .expect("run strace child");
    assert!(
        out.status.success(),
        "strace child failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );

    let trace = std::fs::read_to_string(&trace_file).unwrap();
    let lines: Vec<&str> = trace.lines().collect();

    let db_str = db_dir.to_string_lossy();
    let wal_dir_str = db_dir.join("wal").to_string_lossy().into_owned();
    let mkdir_wal_idx = lines
        .iter()
        .position(|l| (l.contains("mkdir(") || l.contains("mkdirat(")) && l.contains(&wal_dir_str))
        .expect("strace must record mkdir of wal/ subdirectory");
    let root_sync_after_wal_mkdir = lines[mkdir_wal_idx + 1..]
        .iter()
        .position(|l| l.contains("fsync(") && l.contains(&format!("<{db_str}>")))
        .expect("store root dir must be fsynced strictly AFTER wal/ directory creation");
    let seg_sync_idx = lines
        .iter()
        .position(|l| {
            (l.contains("fdatasync(") || l.contains("fsync("))
                && l.contains("wal-00000000000000000001.log")
        })
        .expect("strace must show fdatasync/fsync on wal-00000000000000000001.log");
    assert!(
        mkdir_wal_idx + 1 + root_sync_after_wal_mkdir < seg_sync_idx,
        "store root fsync publishing wal/ must precede WAL segment durability acknowledgement"
    );

    let rename_idx = lines
        .iter()
        .position(|l| {
            (l.contains("rename(") || l.contains("renameat(") || l.contains("renameat2("))
                && l.contains("probe.marker.tmp.")
                && l.contains("probe.marker")
        })
        .expect("strace must record atomic rename to probe.marker");
    let pre_sync = lines[..rename_idx].iter().any(|l| {
        (l.contains("fdatasync(") || l.contains("fsync(")) && l.contains("probe.marker.tmp.")
    });
    assert!(
        pre_sync,
        "probe.marker temp file must be synced strictly BEFORE atomic rename"
    );
    let post_dir_sync = lines[rename_idx + 1..]
        .iter()
        .any(|l| l.contains("fsync(") && l.contains(&format!("<{db_str}>")));
    assert!(
        post_dir_sync,
        "parent dir must be fsynced strictly AFTER atomic rename of probe.marker"
    );

    let _ = std::fs::remove_dir_all(&work);
}

#[cfg(unix)]
#[test]
fn os_durable_fs_write_atomic_0600_enforces_strict_mode() {
    use std::os::unix::fs::PermissionsExt;

    let work = std::env::temp_dir().join(format!(
        "gbrain-wal-mode0600-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let _ = std::fs::remove_dir_all(&work);
    std::fs::create_dir_all(&work).unwrap();

    let fs = OsDurableFs::new(&work).unwrap();
    fs.write_atomic_0600(Path::new("secret.marker"), b"sealed-v2")
        .unwrap();
    let target = work.join("secret.marker");

    let meta = std::fs::metadata(&target).unwrap();
    let mode = meta.permissions().mode() & 0o777;
    assert_eq!(
        mode, 0o600,
        "write_atomic_0600 must create 0600 file, got {mode:o}"
    );
    assert_eq!(std::fs::read(&target).unwrap(), b"sealed-v2");

    let _ = std::fs::remove_dir_all(&work);
}

#[test]
fn zero_raw_nul_bytes_and_no_unsafe_in_pr1_sources() {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let crates_root = manifest_dir.parent().expect("crates dir");
    let mut stack = vec![crates_root.to_path_buf()];
    let mut checked = 0_usize;
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir).unwrap() {
            let entry = entry.unwrap();
            let p = entry.path();
            if p.is_dir() {
                stack.push(p);
            } else if p.extension().and_then(|s| s.to_str()) == Some("rs") {
                let bytes = std::fs::read(&p).unwrap();
                assert!(
                    !bytes.contains(&0_u8),
                    "found raw 0x00 NUL byte in {}",
                    p.display()
                );
                let text = String::from_utf8(bytes).unwrap();
                let forbidden = concat!("unsa", "fe {");
                assert!(
                    !text.contains(forbidden),
                    "found unsafe block in {}",
                    p.display()
                );
                checked += 1;
            }
        }
    }
    assert!(
        checked >= 5,
        "expected at least 5 .rs files checked, got {checked}"
    );
}

#[test]
fn physical_scrub_and_downgrade_refuse_uncheckpointed_ops() {
    let fs = Arc::new(SimDiskFs::new());
    let cfg = WalConfig {
        segment_bytes: 256 * 1024,
        ..Default::default()
    };
    let (wal, _) = WalEngine::open_or_create(fs.clone(), cfg.clone(), [0xA1; 16]).unwrap();
    let r1 = wal.commit_op(sample_put(1, Some("scrub-r1"), 64)).unwrap();
    let r2 = wal.commit_op(sample_put(2, Some("scrub-r2"), 64)).unwrap();
    assert_eq!(r1.lsn, Lsn(1));
    assert_eq!(r2.lsn, Lsn(2));

    // Scrubbing at an older checkpoint must fail closed so uncheckpointed Lsn(2) is never lost.
    assert!(
        matches!(wal.physical_scrub_wal(r1.lsn), Err(WalError::InvalidOp(_))),
        "physical_scrub_wal must refuse when uncheckpointed ops exist past checkpoint_lsn"
    );
    // Downgrading while uncheckpointed ops remain must also fail closed.
    assert!(
        matches!(wal.downgrade_to_v1(2), Err(WalError::InvalidOp(_))),
        "downgrade_to_v1 must refuse while uncheckpointed ops remain"
    );

    // Verify Lsn(2) survives crash + reopen completely intact.
    fs.crash_drop_unsynced();
    let (wal2, rec) = WalEngine::open_or_create(fs.clone(), cfg, [0xA1; 16]).unwrap();
    assert_eq!(rec.durable_lsn, Lsn(2));
    assert_eq!(rec.recovered_ops.len(), 2);

    // physical_scrub_wal must also refuse caller-supplied checkpoint_lsn beyond WAL's durable checkpoint_lsn.
    assert!(
        matches!(wal2.physical_scrub_wal(r2.lsn), Err(WalError::InvalidOp(_))),
        "physical_scrub_wal must require durable mark_checkpointed first"
    );

    // Once checkpointed through durable_lsn, both physical_scrub_wal and downgrade_to_v1 succeed.
    wal2.mark_checkpointed(r2.lsn, 1).unwrap();
    wal2.physical_scrub_wal(r2.lsn).unwrap();
    assert!(fs.exists(Path::new("wal/idempotency_receipts.json")));
    let d_rec = wal2.downgrade_to_v1(2).unwrap();
    assert_eq!(
        d_rec.target_format_version,
        gbrain_contract::STORE_FORMAT_VERSION_V1
    );
    assert!(
        !fs.exists(Path::new("wal/idempotency_receipts.json")),
        "downgrade_to_v1 must remove stale idempotency_receipts.json"
    );
}

#[test]
fn fresh_store_wal_dir_creation_barriers_store_root() {
    let fs = Arc::new(SimDiskFs::new());
    let cfg = WalConfig {
        segment_bytes: 256 * 1024,
        ..Default::default()
    };
    let (wal, _) = WalEngine::open_or_create(fs.clone(), cfg.clone(), [0xA2; 16]).unwrap();
    wal.commit_op(sample_put(1, Some("fresh-root-sync"), 32))
        .unwrap();

    // Sudden power loss right after first commit on a brand-new store must retain wal/ and Lsn(1).
    fs.crash_drop_unsynced();
    let (_, rec) = WalEngine::open_or_create(fs, cfg, [0xA2; 16]).unwrap();
    assert_eq!(rec.durable_lsn, Lsn(1));
    assert_eq!(rec.recovered_ops.len(), 1);
}

fn sample_vector_op(slot: u32, byte: u8) -> WalOp {
    WalOp::UpsertVectorChunk {
        dense_slot: slot,
        chunk_id: 1,
        vector_space_id: 1,
        vector_bytes: Some(vec![byte; 2048]),
    }
}

fn sample_put_no_explicit_sha(slot: u32, req: &str) -> WalOp {
    WalOp::PutPage {
        dense_slot: slot,
        page_id: u64::from(slot) + 1,
        source_id: "default".into(),
        slug: format!("notes/multi-{slot}"),
        title: format!("Multi {slot}"),
        page_type: "note".into(),
        body: "same-page-body".into(),
        acl_ref: 0,
        is_public_world: true,
        member_owner_id: None,
        effective_date_us: 1_700_000_000_000_000,
        revision: 1,
        chunks: vec![],
        edge_deltas: vec![],
        request_id: Some(req.to_string()),
        payload_sha256: None,
    }
}

#[test]
fn multi_op_idempotency_covers_companion_ops_across_atomic_grouped_and_recovery() {
    let fs = Arc::new(SimDiskFs::new());
    let cfg = WalConfig {
        segment_bytes: 256 * 1024,
        gc_max_wait_ms: 15,
        ..Default::default()
    };
    let (wal, _) = WalEngine::open_or_create(fs.clone(), cfg.clone(), [0xA3; 16]).unwrap();

    // 1. Atomic multi-op commit: PutPage(req=r-atomic, sha=None) + UpsertVectorChunk(A)
    let r_atomic = wal
        .commit_ops_atomic(vec![
            sample_put_no_explicit_sha(1, "r-atomic"),
            sample_vector_op(1, 0xAA),
        ])
        .unwrap();
    assert!(!r_atomic.idempotent_replay);

    // Same PutPage + DIFFERENT companion vector B MUST fail with IdempotencyConflict
    assert!(
        matches!(
            wal.commit_ops_atomic(vec![
                sample_put_no_explicit_sha(1, "r-atomic"),
                sample_vector_op(1, 0xBB),
            ]),
            Err(WalError::IdempotencyConflict(_))
        ),
        "commit_ops_atomic must reject replay with different companion vector op"
    );
    // Same PutPage + SAME companion vector A succeeds as idempotent replay
    let replay_atomic = wal
        .commit_ops_atomic(vec![
            sample_put_no_explicit_sha(1, "r-atomic"),
            sample_vector_op(1, 0xAA),
        ])
        .unwrap();
    assert!(replay_atomic.idempotent_replay);

    // 2. Grouped multi-op commit: same check + concurrent same-batch conflict & dedup
    let r_grouped = wal
        .commit_ops_grouped(vec![
            sample_put_no_explicit_sha(2, "r-grouped"),
            sample_vector_op(2, 0x11),
        ])
        .unwrap();
    assert!(!r_grouped.idempotent_replay);
    assert!(
        matches!(
            wal.commit_ops_grouped(vec![
                sample_put_no_explicit_sha(2, "r-grouped"),
                sample_vector_op(2, 0x22),
            ]),
            Err(WalError::IdempotencyConflict(_))
        ),
        "commit_ops_grouped must reject replay with different companion vector op"
    );

    // Concurrent same-batch conflict: two threads submit same req_id with different companion vectors
    let start_barrier = Arc::new(std::sync::Barrier::new(2));
    let w1 = Arc::clone(&wal);
    let b1 = Arc::clone(&start_barrier);
    let t1 = std::thread::spawn(move || {
        b1.wait();
        w1.commit_ops_grouped(vec![
            sample_put_no_explicit_sha(3, "r-race"),
            sample_vector_op(3, 0x33),
        ])
    });
    let w2 = Arc::clone(&wal);
    let b2 = Arc::clone(&start_barrier);
    let t2 = std::thread::spawn(move || {
        b2.wait();
        w2.commit_ops_grouped(vec![
            sample_put_no_explicit_sha(3, "r-race"),
            sample_vector_op(3, 0x44),
        ])
    });
    let res1 = t1.join().unwrap();
    let res2 = t2.join().unwrap();
    assert!(
        (res1.is_ok() && matches!(res2, Err(WalError::IdempotencyConflict(_))))
            || (res2.is_ok() && matches!(res1, Err(WalError::IdempotencyConflict(_)))),
        "exactly one concurrent conflicting multi-op waiter must commit and the other must get IdempotencyConflict: res1={res1:?}, res2={res2:?}"
    );

    // 3. Crash & reopen: companion-op fingerprint must survive WAL replay intact!
    fs.crash_drop_unsynced();
    let (wal2, _) = WalEngine::open_or_create(fs, cfg, [0xA3; 16]).unwrap();
    assert!(
        matches!(
            wal2.commit_ops_atomic(vec![
                sample_put_no_explicit_sha(1, "r-atomic"),
                sample_vector_op(1, 0xCC),
            ]),
            Err(WalError::IdempotencyConflict(_))
        ),
        "recovered WAL must still reject atomic replay with altered companion op"
    );
    assert!(
        wal2.commit_ops_atomic(vec![
            sample_put_no_explicit_sha(1, "r-atomic"),
            sample_vector_op(1, 0xAA),
        ])
        .unwrap()
        .idempotent_replay
    );
    assert!(
        matches!(
            wal2.commit_ops_grouped(vec![
                sample_put_no_explicit_sha(2, "r-grouped"),
                sample_vector_op(2, 0xDD),
            ]),
            Err(WalError::IdempotencyConflict(_))
        ),
        "recovered WAL must still reject grouped replay with altered companion op"
    );
    assert!(
        wal2.commit_ops_grouped(vec![
            sample_put_no_explicit_sha(2, "r-grouped"),
            sample_vector_op(2, 0x11),
        ])
        .unwrap()
        .idempotent_replay
    );
}

struct BlockingDowngradeFs {
    inner: Arc<SimDiskFs>,
    on_format_rename_entered: Arc<std::sync::Barrier>,
    release_format_rename: Arc<std::sync::Barrier>,
    intercept_active: AtomicBool,
}

impl DurableFs for BlockingDowngradeFs {
    fn preallocate_file(&self, rel: &Path, sz: u64) -> io::Result<()> {
        self.inner.preallocate_file(rel, sz)
    }
    fn write_at(&self, rel: &Path, off: u64, data: &[u8]) -> io::Result<()> {
        self.inner.write_at(rel, off, data)
    }
    fn read_at(&self, rel: &Path, off: u64, buf: &mut [u8]) -> io::Result<usize> {
        self.inner.read_at(rel, off, buf)
    }
    fn read_all(&self, rel: &Path) -> io::Result<Vec<u8>> {
        self.inner.read_all(rel)
    }
    fn set_len(&self, rel: &Path, len: u64) -> io::Result<()> {
        self.inner.set_len(rel, len)
    }
    fn file_len(&self, rel: &Path) -> io::Result<u64> {
        self.inner.file_len(rel)
    }
    fn full_sync_file(&self, rel: &Path) -> io::Result<()> {
        self.inner.full_sync_file(rel)
    }
    fn sync_dir(&self, rel: &Path) -> io::Result<()> {
        self.inner.sync_dir(rel)
    }
    fn atomic_rename(&self, from: &Path, to: &Path) -> io::Result<()> {
        if self.intercept_active.load(Ordering::SeqCst) && to.to_string_lossy() == "format.meta" {
            self.on_format_rename_entered.wait();
            self.release_format_rename.wait();
        }
        self.inner.atomic_rename(from, to)
    }
    fn remove_file(&self, rel: &Path) -> io::Result<()> {
        self.inner.remove_file(rel)
    }
    fn list_dir(&self, rel: &Path) -> io::Result<Vec<String>> {
        self.inner.list_dir(rel)
    }
    fn exists(&self, rel: &Path) -> bool {
        self.inner.exists(rel)
    }
    fn write_atomic_0600(&self, rel: &Path, data: &[u8]) -> io::Result<()> {
        self.inner.write_atomic_0600(rel, data)
    }
}

#[test]
fn downgrade_to_v1_fences_queued_and_subsequent_writes() {
    let sim = Arc::new(SimDiskFs::new());
    let entered = Arc::new(std::sync::Barrier::new(2));
    let release = Arc::new(std::sync::Barrier::new(2));
    let fs = Arc::new(BlockingDowngradeFs {
        inner: Arc::clone(&sim),
        on_format_rename_entered: Arc::clone(&entered),
        release_format_rename: Arc::clone(&release),
        intercept_active: AtomicBool::new(false),
    });
    let cfg = WalConfig {
        segment_bytes: 256 * 1024,
        ..Default::default()
    };
    let (wal, _) = WalEngine::open_or_create(fs.clone(), cfg, [0xA4; 16]).unwrap();
    let r1 = wal.commit_op(sample_put(1, Some("pre-down"), 32)).unwrap();
    wal.mark_checkpointed(r1.lsn, 1).unwrap();

    fs.intercept_active.store(true, Ordering::SeqCst);

    let wal_down = Arc::clone(&wal);
    let down_thread = std::thread::spawn(move || wal_down.downgrade_to_v1(1));

    // Wait until downgrade_to_v1 holds the WAL core lock right at format.meta rename.
    entered.wait();

    // Launch two writers that queue behind downgrade_to_v1 on core / group queue.
    let wal_w_atomic = Arc::clone(&wal);
    let atomic_writer = std::thread::spawn(move || {
        wal_w_atomic.commit_ops_atomic(vec![sample_put(2, Some("queued-atomic"), 32)])
    });
    let wal_w_grouped = Arc::clone(&wal);
    let grouped_writer = std::thread::spawn(move || {
        wal_w_grouped.commit_op(sample_put(3, Some("queued-grouped"), 32))
    });

    // Give both queued writers time to block behind downgrade_to_v1, then release downgrade.
    std::thread::sleep(std::time::Duration::from_millis(20));
    release.wait();

    let down_res = down_thread.join().unwrap().unwrap();
    assert_eq!(
        down_res.target_format_version,
        gbrain_contract::STORE_FORMAT_VERSION_V1
    );

    let atomic_err = atomic_writer.join().unwrap().unwrap_err();
    assert!(
        matches!(
            atomic_err,
            WalError::Contract(ContractError::UnsupportedVersion {
                found: 1,
                expected: 2
            })
        ),
        "queued commit_ops_atomic must fail with UnsupportedVersion after downgrade, got {atomic_err:?}"
    );
    let grouped_err = grouped_writer.join().unwrap().unwrap_err();
    assert!(
        matches!(
            grouped_err,
            WalError::Contract(ContractError::UnsupportedVersion {
                found: 1,
                expected: 2
            })
        ),
        "queued commit_op must fail with UnsupportedVersion after downgrade, got {grouped_err:?}"
    );

    // Subsequent maintenance/write calls must also fail closed, and ZERO WAL files may be recreated.
    assert!(matches!(
        wal.physical_scrub_wal(r1.lsn),
        Err(WalError::Contract(ContractError::UnsupportedVersion {
            found: 1,
            expected: 2
        }))
    ));
    assert!(matches!(
        wal.mark_checkpointed(r1.lsn, 2),
        Err(WalError::Contract(ContractError::UnsupportedVersion {
            found: 1,
            expected: 2
        }))
    ));
    assert!(matches!(
        wal.downgrade_to_v1(1),
        Err(WalError::Contract(ContractError::UnsupportedVersion {
            found: 1,
            expected: 2
        }))
    ));
    let remaining_wal_files = sim.list_dir(Path::new("wal")).unwrap();
    assert!(
        remaining_wal_files
            .iter()
            .all(|name| !name.starts_with("wal-")),
        "downgraded v1 store must not contain recreated WAL segments, found {remaining_wal_files:?}"
    );
}

#[test]
fn workspace_manifest_lockfile_and_toolchain_invariants() {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let repo_root = manifest_dir
        .parent()
        .and_then(Path::parent)
        .and_then(Path::parent)
        .and_then(Path::parent)
        .expect("repo root from crates/gbrain-wal");

    let workspace_toml =
        std::fs::read_to_string(repo_root.join("rust-next/stage1-integrated/Cargo.toml"))
            .expect("read workspace Cargo.toml");
    assert!(workspace_toml.contains(r#"unsafe_code = "forbid""#));
    assert!(workspace_toml.contains("crates/gbrain-contract"));
    assert!(workspace_toml.contains("crates/gbrain-wal"));

    let workspace_lock =
        std::fs::read_to_string(repo_root.join("rust-next/stage1-integrated/Cargo.lock"))
            .expect("read workspace Cargo.lock");
    assert!(workspace_lock.contains(r#"name = "gbrain-contract""#));
    assert!(workspace_lock.contains(r#"name = "gbrain-wal""#));

    let toolchain =
        std::fs::read_to_string(repo_root.join("rust-next/stage1-integrated/rust-toolchain.toml"))
            .expect("read workspace rust-toolchain.toml");
    assert!(toolchain.contains("channel = "));
}

#[test]
fn update_policy_acl_override_and_withdrawal_tombstones_survive_recovery() {
    let fs = Arc::new(SimDiskFs::new());
    let cfg = WalConfig {
        segment_bytes: 256 * 1024,
        ..Default::default()
    };
    let (wal, _) = WalEngine::open_or_create(fs.clone(), cfg.clone(), [0xF1; 16]).unwrap();

    wal.commit_op(WalOp::UpdatePolicy {
        acl_ref: 42,
        policy_json: r#"{"visibility":"restricted"}"#.into(),
        is_public_world: false,
        affected_slots: vec![],
        new_policy_epoch: 0,
    })
    .unwrap();
    wal.commit_op(WalOp::WithdrawFact {
        source_id: "default".into(),
        subject: Some("alice-example".into()),
        fingerprint_v2: [0x11; 32],
        fingerprint_v1: [0x22; 32],
        legacy_prefix_16hex: Some("0123456789abcdef".into()),
        withdrawn_at_us: 1_700_000_000_000_001,
        request_id: Some("w-1".into()),
    })
    .unwrap();
    wal.commit_op(WalOp::PurgeFact {
        source_id: "default".into(),
        subject: Some("bob-example".into()),
        fingerprint_v2: [0x33; 32],
        fingerprint_v1: Some([0x44; 32]),
        legacy_prefix_16hex: Some("fedcba9876543210".into()),
        purged_at_us: 1_700_000_000_000_002,
        request_id: Some("p-1".into()),
    })
    .unwrap();

    let check_mask = |mask: &gbrain_contract::WalTailMask| {
        assert_eq!(
            mask.resolve_policy_override(999, 42),
            Some((42, false, Some(r#"{"visibility":"restricted"}"#)))
        );
        assert_eq!(mask.fact_tombstones.len(), 2);
        assert_eq!(mask.fact_tombstones[0].fingerprint_v1, Some([0x22; 32]));
        assert_eq!(
            mask.fact_tombstones[0].legacy_prefix_16hex.as_deref(),
            Some("0123456789abcdef")
        );
        assert!(!mask.fact_tombstones[0].is_purge);
        assert_eq!(mask.fact_tombstones[1].fingerprint_v1, Some([0x44; 32]));
        assert_eq!(
            mask.fact_tombstones[1].legacy_prefix_16hex.as_deref(),
            Some("fedcba9876543210")
        );
        assert!(mask.fact_tombstones[1].is_purge);
    };

    check_mask(&wal.snapshot_coords().4);
    fs.crash_drop_unsynced();
    let (wal2, _) = WalEngine::open_or_create(fs, cfg, [0xF1; 16]).unwrap();
    check_mask(&wal2.snapshot_coords().4);
}

#[test]
fn idempotency_checks_effective_date_and_multi_op_receipt_uses_tx_last_lsn() {
    let fs = Arc::new(SimDiskFs::new());
    let cfg = WalConfig {
        segment_bytes: 256 * 1024,
        ..Default::default()
    };
    let (wal, _) = WalEngine::open_or_create(fs.clone(), cfg.clone(), [0xF2; 16]).unwrap();

    let mut p1 = sample_put(1, Some("eff-date-req"), 32);
    if let WalOp::PutPage {
        payload_sha256,
        effective_date_us,
        ..
    } = &mut p1
    {
        *payload_sha256 = None;
        *effective_date_us = 1_700_000_000_000_000;
    }
    wal.commit_op(p1.clone()).unwrap();

    let mut p1_diff_date = p1;
    if let WalOp::PutPage {
        effective_date_us, ..
    } = &mut p1_diff_date
    {
        *effective_date_us = 1_700_000_999_000_000;
    }
    assert!(
        matches!(
            wal.commit_op(p1_diff_date),
            Err(WalError::IdempotencyConflict(_))
        ),
        "same request_id with different effective_date_us must trigger IdempotencyConflict"
    );

    // Multi-op atomic and grouped commits must record tx last_lsn consistently before and after recovery.
    let atomic_ops = vec![
        sample_put(10, Some("multi-atomic"), 32),
        sample_vector_op(10, 0x0A),
    ];
    let r_atomic = wal.commit_ops_atomic(atomic_ops.clone()).unwrap();
    let r_atomic_replay = wal.commit_ops_atomic(atomic_ops).unwrap();
    assert!(r_atomic_replay.idempotent_replay);
    assert_eq!(r_atomic_replay.lsn, r_atomic.lsn);
    assert_eq!(
        wal.get_write_request("multi-atomic").lsn,
        Some(r_atomic.lsn)
    );

    let grouped_ops = vec![
        sample_put(11, Some("multi-grouped"), 32),
        sample_vector_op(11, 0x0B),
    ];
    let r_grouped = wal.commit_ops_grouped(grouped_ops.clone()).unwrap();
    let r_grouped_replay = wal.commit_ops_grouped(grouped_ops).unwrap();
    assert!(r_grouped_replay.idempotent_replay);
    assert_eq!(r_grouped_replay.lsn, r_grouped.lsn);
    assert_eq!(
        wal.get_write_request("multi-grouped").lsn,
        Some(r_grouped.lsn)
    );

    fs.crash_drop_unsynced();
    let (wal2, _) = WalEngine::open_or_create(fs, cfg, [0xF2; 16]).unwrap();
    assert_eq!(
        wal2.get_write_request("multi-atomic").lsn,
        Some(r_atomic.lsn)
    );
    assert_eq!(
        wal2.get_write_request("multi-grouped").lsn,
        Some(r_grouped.lsn)
    );
}

#[test]
fn recovery_fails_closed_on_mid_segment_crc_bad_seg_id_lsn_gap_and_sole_seg_reset() {
    let cfg = WalConfig {
        segment_bytes: 64 * 1024,
        preallocate: true,
        ..Default::default()
    };

    // 1. Mid-segment CRC flip followed by a valid committed batch must return CrcMismatch, NOT silently truncate!
    let fs1 = Arc::new(SimDiskFs::new());
    let (wal1, _) = WalEngine::open_or_create(fs1.clone(), cfg.clone(), [0xF3; 16]).unwrap();
    wal1.commit_op(sample_put(1, None, 64)).unwrap();
    wal1.commit_op(sample_put(2, None, 64)).unwrap();
    drop(wal1);
    let seg1_path = Path::new("wal/wal-00000000000000000001.log");
    let mut bytes = fs1.read_all(seg1_path).unwrap();
    bytes[WAL_SEGMENT_HEADER_BYTES + WAL_BATCH_HEADER_BYTES + 4] ^= 0xFF;
    fs1.write_at(seg1_path, 0, &bytes).unwrap();
    fs1.full_sync_file(seg1_path).unwrap();
    let err1 = match WalEngine::open_or_create(fs1, cfg.clone(), [0xF3; 16]) {
        Err(e) => e,
        Ok(_) => panic!("expected CrcMismatch error"),
    };
    assert!(
        matches!(err1, WalError::Contract(ContractError::CrcMismatch(_))),
        "mid-segment CRC flip before valid later batch must fail closed, got {err1:?}"
    );

    // 2. Segment filename/header segment_id mismatch must fail closed.
    let fs2 = Arc::new(SimDiskFs::new());
    let (wal2, _) = WalEngine::open_or_create(fs2.clone(), cfg.clone(), [0xF4; 16]).unwrap();
    wal2.commit_op(sample_put(1, None, 32)).unwrap();
    drop(wal2);
    let seg_data = fs2.read_all(seg1_path).unwrap();
    let wrong_name = Path::new("wal/wal-00000000000000000002.log");
    fs2.write_at(wrong_name, 0, &seg_data).unwrap();
    fs2.full_sync_file(wrong_name).unwrap();
    fs2.remove_file(seg1_path).unwrap();
    fs2.sync_dir(Path::new("wal")).unwrap();
    let err2 = match WalEngine::open_or_create(fs2, cfg.clone(), [0xF4; 16]) {
        Err(e) => e,
        Ok(_) => panic!("expected CorruptHeader error"),
    };
    assert!(
        matches!(err2, WalError::Contract(ContractError::CorruptHeader(_))),
        "segment_id filename mismatch must fail closed, got {err2:?}"
    );

    // 3. Truncated sole segment when seg_id > 1 must fail closed rather than resetting history to LSN 0.
    let fs3 = Arc::new(SimDiskFs::new());
    let (wal3, _) = WalEngine::open_or_create(fs3.clone(), cfg.clone(), [0xF5; 16]).unwrap();
    let r = wal3.commit_op(sample_put(1, Some("hist-1"), 32)).unwrap();
    wal3.mark_checkpointed(r.lsn, 1).unwrap();
    wal3.physical_scrub_wal(r.lsn).unwrap();
    drop(wal3);
    let seg2_path = Path::new("wal/wal-00000000000000000002.log");
    fs3.set_len(seg2_path, 8).unwrap();
    fs3.full_sync_file(seg2_path).unwrap();
    let err3 = match WalEngine::open_or_create(fs3, cfg, [0xF5; 16]) {
        Err(e) => e,
        Ok(_) => panic!("expected CorruptHeader error"),
    };
    assert!(
        matches!(err3, WalError::Contract(ContractError::CorruptHeader(_))),
        "truncated sole post-scrub segment must fail closed, got {err3:?}"
    );
}

#[test]
fn non_preallocated_rotation_future_checkpoint_rejection_and_scrub_consumer_eviction() {
    // 1. gc_max_ops == 0 must be rejected at open_or_create.
    let fs_bad = Arc::new(SimDiskFs::new());
    assert!(matches!(
        WalEngine::open_or_create(
            fs_bad,
            WalConfig {
                gc_max_ops: 0,
                ..Default::default()
            },
            [0xF6; 16]
        ),
        Err(WalError::InvalidOp(_))
    ));

    // 2. Non-preallocated WAL rotates segments cleanly at segment_bytes and recovers intact.
    let fs = Arc::new(SimDiskFs::new());
    let cfg = WalConfig {
        segment_bytes: 2048,
        preallocate: false,
        ..Default::default()
    };
    let (wal, _) = WalEngine::open_or_create(fs.clone(), cfg.clone(), [0xF7; 16]).unwrap();
    for i in 0..8_u32 {
        wal.commit_op(sample_put(i, Some(&format!("rot-{i}")), 512))
            .unwrap();
    }
    let (_, _, _, seg_count) = wal.stats();
    assert!(
        seg_count >= 2,
        "non-preallocated WAL must rotate once segment_bytes is exceeded (got {seg_count})"
    );

    // 3. Future CheckpointMarker applied_lsn > durable_lsn must be rejected.
    let future_lsn = Lsn(wal.durable_lsn().get() + 50);
    assert!(matches!(
        wal.mark_checkpointed(future_lsn, 1),
        Err(WalError::InvalidOp(_))
    ));
    assert!(matches!(
        wal.commit_op(WalOp::CheckpointMarker {
            view: gbrain_contract::DerivedViewKind::StorageCheckpoint,
            applied_lsn: future_lsn,
            manifest_gen: 1,
        }),
        Err(WalError::InvalidOp(_))
    ));

    // 4. Register lagging backup consumer, checkpoint, and scrub: consumer must be evicted cleanly!
    wal.register_consumer(gbrain_contract::WalConsumerSlot {
        consumer_id: "backup-lag".into(),
        kind: gbrain_contract::WalConsumerKind::AeadBackupShipper,
        state: gbrain_contract::WalConsumerState::Active {
            acked_lsn: Lsn(1),
            last_heartbeat_us: 1_000,
        },
    });
    let cp_target = wal.durable_lsn();
    wal.mark_checkpointed(cp_target, 1).unwrap();
    let scrubbed = wal.physical_scrub_wal(cp_target).unwrap();
    assert!(scrubbed >= 2);
    let consumers = wal.consumer_states();
    let backup = consumers
        .iter()
        .find(|c| c.consumer_id == "backup-lag")
        .expect("backup-lag consumer");
    assert!(
        matches!(
            backup.state,
            gbrain_contract::WalConsumerState::EvictedRequiresSnapshotResync {
                evicted_at_lsn: Lsn(1),
                new_wal_floor_lsn,
                ..
            } if new_wal_floor_lsn > cp_target
        ),
        "physical_scrub_wal must evict lagging non-checkpoint consumers, got {:?}",
        backup.state
    );

    fs.crash_drop_unsynced();
    let (_, rec) = WalEngine::open_or_create(fs, cfg, [0xF7; 16]).unwrap();
    assert!(rec.durable_lsn > cp_target);
}

#[test]
fn receipt_persistence_failure_preserves_segments_and_validation_rejects_bad_ops() {
    // 1. Validate stricter op checks: bad slug chars, MutateEdgesPacked self-loop, invalid fact time range.
    for bad_slug in ["/abs/slug", "win\\slug", "nul\0slug"] {
        let mut op = sample_put(1, None, 16);
        if let WalOp::PutPage { slug, .. } = &mut op {
            *slug = bad_slug.into();
        }
        assert!(matches!(
            gbrain_wal::wal::validate_wal_op(&op),
            Err(WalError::InvalidOp(_))
        ));
    }
    let bad_edge = WalOp::MutateEdgesPacked {
        deltas: vec![PackedEdgeDelta {
            src_slot: 5,
            dst_slot: 5,
            kind: LinkKind::Supersedes,
            op: EdgeDeltaOp::Add,
        }],
        request_id: None,
    };
    assert!(matches!(
        gbrain_wal::wal::validate_wal_op(&bad_edge),
        Err(WalError::InvalidOp(_))
    ));
    let bad_fact = WalOp::AssertStructuredFact {
        record: gbrain_contract::StructuredAssertionRecord {
            assertion_id: 1,
            source_id: "default".into(),
            entity_slug: Some("alice-example".into()),
            source_markdown_slug: Some("notes/alice".into()),
            origin_dense_slot: Some(1),
            predicate_key: "role".into(),
            predicate_state: gbrain_contract::PredicateState::ExplicitPositive,
            claim_text: "engineer".into(),
            fingerprint_v2: [0x11; 32],
            fingerprint_v1: [0x22; 32],
            supersedes: None,
            recorded_at_us: 100,
            valid_from_us: Some(500),
            valid_until_us: Some(500),
            provenance_doc_id: "doc-1".into(),
            provenance_section_id: "sec-1".into(),
            verbatim_quote: "role: engineer".into(),
            completeness: gbrain_contract::TwoAxisCompletenessHeader {
                structured_evidence_completeness: true,
                originating_document_completeness: true,
                incomplete_reasons: vec![],
                snapshot_lsn: Lsn(1),
                as_of_us: None,
                batch_run_id: None,
                batches_completed: 1,
                batches_expected: 1,
            },
        },
        request_id: None,
    };
    assert!(matches!(
        gbrain_wal::wal::validate_wal_op(&bad_fact),
        Err(WalError::InvalidOp(_))
    ));

    // 2. If persist_idempotency_receipts fails during mark_checkpointed or physical_scrub_wal, NO segments are unlinked!
    let sim = Arc::new(SimDiskFs::new());
    let fault = Arc::new(FaultFs::new(sim.clone()));
    let cfg = WalConfig {
        segment_bytes: 2048,
        max_wal_retain_bytes: 2048,
        preallocate: true,
        ..Default::default()
    };
    let (wal, _) = WalEngine::open_or_create(fault.clone(), cfg, [0xF8; 16]).unwrap();
    for i in 0..6_u32 {
        wal.commit_op(sample_put(i, Some(&format!("keep-{i}")), 512))
            .unwrap();
    }
    let segs_before = sim.list_dir(Path::new("wal")).unwrap();
    let last = wal.durable_lsn();
    fault.fail_receipt_write.store(true, Ordering::SeqCst);
    assert!(wal.mark_checkpointed(last, 1).is_err());
    let segs_after = sim.list_dir(Path::new("wal")).unwrap();
    assert_eq!(
        segs_before, segs_after,
        "failed receipt persistence during mark_checkpointed must not unlink any WAL segment"
    );
    // Allow mark_checkpointed to succeed, then fail receipt persistence during physical_scrub_wal.
    fault.fail_receipt_write.store(false, Ordering::SeqCst);
    wal.mark_checkpointed(last, 2).unwrap();
    let segs_pre_scrub: Vec<String> = sim
        .list_dir(Path::new("wal"))
        .unwrap()
        .into_iter()
        .filter(|n| n.starts_with("wal-"))
        .collect();
    fault.fail_receipt_write.store(true, Ordering::SeqCst);
    assert!(wal.physical_scrub_wal(last).is_err());
    let segs_post_scrub: Vec<String> = sim
        .list_dir(Path::new("wal"))
        .unwrap()
        .into_iter()
        .filter(|n| n.starts_with("wal-"))
        .collect();
    for old_seg in &segs_pre_scrub {
        assert!(
            segs_post_scrub.contains(old_seg),
            "failed receipt persistence during physical_scrub_wal must keep old segment {old_seg}"
        );
    }
}

#[test]
fn simdisk_sync_dir_does_not_flush_unsynced_file_data_and_leader_panic_does_not_deadlock() {
    // 1. SimDiskFs::sync_dir must NOT promote unsynced file data writes to durable.
    let sim = Arc::new(SimDiskFs::new());
    sim.write_at(Path::new("wal/unflushed.bin"), 0, b"dirty-payload")
        .unwrap();
    sim.sync_dir(Path::new("wal")).unwrap();
    sim.crash_drop_unsynced();
    assert!(
        !sim.exists(Path::new("wal/unflushed.bin"))
            || sim
                .read_all(Path::new("wal/unflushed.bin"))
                .unwrap()
                .is_empty(),
        "sync_dir must not flush unsynced file bytes across power loss"
    );

    // 2. Panic inside leader flush must clear q.flushing and wake/complete followers without deadlock.
    let sim2 = Arc::new(SimDiskFs::new());
    let fault = Arc::new(FaultFs::new(sim2));
    let cfg = WalConfig {
        segment_bytes: 64 * 1024,
        gc_max_wait_ms: 0,
        ..Default::default()
    };
    let (wal, _) = WalEngine::open_or_create(fault.clone(), cfg, [0xF9; 16]).unwrap();
    fault.panic_on_write_once.store(true, Ordering::SeqCst);
    let panic_res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = wal.commit_op(sample_put(1, None, 32));
    }));
    assert!(
        panic_res.is_err(),
        "expected injected panic during leader flush"
    );
    // Queue must not stay stuck with flushing=true; a subsequent call must terminate cleanly (not deadlock).
    let next_res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        wal.commit_op(sample_put(2, None, 32))
    }));
    assert!(
        next_res.is_err() || next_res.unwrap().is_err(),
        "subsequent commit after poisoned/panicked leader must fail fast without hanging"
    );
}

#[cfg(unix)]
#[test]
fn os_durable_fs_strict_0700_0600_modes_and_full_sync_missing_file_fails_closed() {
    use std::os::unix::fs::PermissionsExt;

    let pid = std::process::id();
    let root = std::env::temp_dir().join(format!("gbrain-wal-perms-{pid}"));
    let _ = std::fs::remove_dir_all(&root);

    let fs = Arc::new(OsDurableFs::new(&root).expect("OsDurableFs::new"));
    let root_mode = std::fs::metadata(&root).unwrap().permissions().mode() & 0o777;
    assert_eq!(root_mode, 0o700, "store root must have strict 0700 mode");

    let missing_err = fs
        .full_sync_file(Path::new("wal/does-not-exist.log"))
        .unwrap_err();
    assert_eq!(missing_err.kind(), io::ErrorKind::NotFound);
    assert!(
        !root.join("wal/does-not-exist.log").exists(),
        "full_sync_file on missing file must not create an empty file"
    );

    let cfg = WalConfig {
        segment_bytes: 64 * 1024,
        ..Default::default()
    };
    let (wal, _) = WalEngine::open_or_create(fs, cfg, [0xFA; 16]).unwrap();
    let wal_mode = std::fs::metadata(root.join("wal"))
        .unwrap()
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(wal_mode, 0o700, "wal/ dir must have strict 0700 mode");
    wal.commit_op(sample_put(0, Some("perm-check"), 64))
        .unwrap();
    let seg_mode = std::fs::metadata(root.join("wal/wal-00000000000000000001.log"))
        .unwrap()
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(
        seg_mode, 0o600,
        "WAL segment files must have strict 0600 mode"
    );

    // Verify path confinement rejects absolute paths and parent traversal.
    let fs2 = OsDurableFs::new(&root).expect("reopen OsDurableFs");
    assert_eq!(
        fs2.read_all(Path::new("/etc/passwd")).unwrap_err().kind(),
        io::ErrorKind::InvalidInput
    );
    assert_eq!(
        fs2.read_all(Path::new("../escape.txt")).unwrap_err().kind(),
        io::ErrorKind::PermissionDenied
    );
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn single_frame_tx_boundaries_out_of_order_tear_and_grouped_invalid_marker_dup() {
    let sim = Arc::new(SimDiskFs::new());
    let fault = Arc::new(FaultFs::new(sim.clone()));
    fault.sync_delay_ms.store(8, Ordering::SeqCst);
    let cfg = WalConfig {
        segment_bytes: 256 * 1024,
        gc_max_wait_ms: 15,
        gc_max_ops: 32,
        ..Default::default()
    };
    let (wal, _) = WalEngine::open_or_create(fault.clone(), cfg.clone(), [0xE1; 16]).unwrap();

    // Prime burst state, then coalesce two multi-op waiters and one single-op waiter into one single-frame batch.
    wal.commit_op(sample_put(0, Some("seed"), 64)).unwrap();
    let barrier = Arc::new(std::sync::Barrier::new(3));
    let mut handles = Vec::new();
    for (idx, multi) in [(1_u32, true), (2_u32, false), (3_u32, true)] {
        let w = Arc::clone(&wal);
        let b = Arc::clone(&barrier);
        handles.push(std::thread::spawn(move || {
            b.wait();
            let req = format!("tx-grp-{idx}");
            let ops = if multi {
                vec![
                    sample_put(idx, Some(&req), 128),
                    sample_vector_op(idx, idx as u8),
                ]
            } else {
                vec![sample_put(idx, Some(&req), 128)]
            };
            w.commit_ops_grouped(ops).unwrap()
        }));
    }
    let receipts: Vec<_> = handles.into_iter().map(|h| h.join().unwrap()).collect();
    let last_durable = wal.durable_lsn();
    assert_eq!(last_durable, Lsn(6));

    // Simulate out-of-order 4 KiB page persistence of an UNSYNCED write after last_durable:
    // keep the trailing 4 KiB bytes of a synthetic un-fsynced frame while leaving its start zeroed.
    let seg1 = Path::new("wal/wal-00000000000000000001.log");
    let clean_len = sim.read_all(seg1).unwrap().len();
    let mut seg_bytes = sim.read_all(seg1).unwrap();
    // Append garbage at the end past the last valid frame's zero boundary (simulating out-of-order page flush).
    let tail_off = seg_bytes
        .iter()
        .rposition(|&b| b != 0)
        .map(|i| ((i + 8) + 7) & !7)
        .unwrap_or(WAL_SEGMENT_HEADER_BYTES);
    if tail_off + 8192 <= clean_len {
        for b in &mut seg_bytes[tail_off + 4096..tail_off + 4160] {
            *b = 0xAA;
        }
        sim.write_at(seg1, 0, &seg_bytes).unwrap();
        sim.full_sync_file(seg1).unwrap();
    }
    drop(wal);

    // Recovery must fence the torn tail cleanly and preserve every multi-op TX idempotency receipt!
    let (wal2, rec) = WalEngine::open_or_create(sim.clone(), cfg.clone(), [0xE1; 16]).unwrap();
    assert_eq!(rec.durable_lsn, Lsn(6));
    assert_eq!(
        wal2.get_write_request("tx-grp-1").lsn,
        Some(receipts[0].lsn)
    );
    assert_eq!(
        wal2.get_write_request("tx-grp-2").lsn,
        Some(receipts[1].lsn)
    );
    assert_eq!(
        wal2.get_write_request("tx-grp-3").lsn,
        Some(receipts[2].lsn)
    );

    // Coalesced duplicate of a future CheckpointMarker waiter must BOTH fail closed with InvalidOp!
    let b2 = Arc::new(std::sync::Barrier::new(3));
    let w_a = Arc::clone(&wal2);
    let b_a = Arc::clone(&b2);
    let h_a = std::thread::spawn(move || {
        b_a.wait();
        w_a.commit_ops_grouped(vec![
            sample_put(20, Some("bad-marker-dup"), 32),
            WalOp::CheckpointMarker {
                view: gbrain_contract::DerivedViewKind::StorageCheckpoint,
                applied_lsn: Lsn(9999),
                manifest_gen: 1,
            },
        ])
    });
    let w_b = Arc::clone(&wal2);
    let b_b = Arc::clone(&b2);
    let h_b = std::thread::spawn(move || {
        b_b.wait();
        w_b.commit_ops_grouped(vec![
            sample_put(20, Some("bad-marker-dup"), 32),
            WalOp::CheckpointMarker {
                view: gbrain_contract::DerivedViewKind::StorageCheckpoint,
                applied_lsn: Lsn(9999),
                manifest_gen: 1,
            },
        ])
    });
    let w_c = Arc::clone(&wal2);
    let b_c = Arc::clone(&b2);
    let h_c = std::thread::spawn(move || {
        b_c.wait();
        w_c.commit_op(sample_put(21, Some("good-peer"), 32))
    });
    assert!(matches!(h_a.join().unwrap(), Err(WalError::InvalidOp(_))));
    assert!(matches!(h_b.join().unwrap(), Err(WalError::InvalidOp(_))));
    assert!(h_c.join().unwrap().is_ok());
    assert_eq!(
        wal2.get_write_request("bad-marker-dup").status,
        gbrain_contract::WriteRequestStatus::NotFound
    );
}

#[test]
fn recovery_guards_persisted_receipts_zero_header_with_body_and_post_scrub_bitflip() {
    let cfg = WalConfig {
        segment_bytes: 64 * 1024,
        preallocate: true,
        ..Default::default()
    };

    // 1. Missing all wal-*.log segments while idempotency_receipts.json exists must fail closed.
    let fs1 = Arc::new(SimDiskFs::new());
    let (wal1, _) = WalEngine::open_or_create(fs1.clone(), cfg.clone(), [0xE2; 16]).unwrap();
    let r1 = wal1
        .commit_op(sample_put(1, Some("persist-1"), 64))
        .unwrap();
    wal1.mark_checkpointed(r1.lsn, 1).unwrap();
    drop(wal1);
    fs1.remove_file(Path::new("wal/wal-00000000000000000001.log"))
        .unwrap();
    fs1.sync_dir(Path::new("wal")).unwrap();
    assert!(
        matches!(
            WalEngine::open_or_create(fs1, cfg.clone(), [0xE2; 16]),
            Err(WalError::Contract(ContractError::CorruptHeader(_)))
        ),
        "missing WAL files with persisted idempotency receipts must fail closed"
    );

    // 2. Zeroed 64-byte header with non-zero body in active segment must fail closed (never unlink!).
    let fs2 = Arc::new(SimDiskFs::new());
    let (wal2, _) = WalEngine::open_or_create(fs2.clone(), cfg.clone(), [0xE3; 16]).unwrap();
    wal2.commit_op(sample_put(1, None, 64)).unwrap();
    drop(wal2);
    let seg1 = Path::new("wal/wal-00000000000000000001.log");
    fs2.write_at(seg1, 0, &[0_u8; WAL_SEGMENT_HEADER_BYTES])
        .unwrap();
    fs2.full_sync_file(seg1).unwrap();
    assert!(
        WalEngine::open_or_create(fs2.clone(), cfg.clone(), [0xE3; 16]).is_err(),
        "zeroed segment header with committed body bytes must fail closed"
    );
    assert!(
        fs2.exists(seg1),
        "failed recovery on zeroed header with body must not delete the segment"
    );

    // 3. Bitflipped sole post-scrub anchor segment body must fail closed (never reset epochs to 0!).
    let fs3 = Arc::new(SimDiskFs::new());
    let (wal3, _) = WalEngine::open_or_create(fs3.clone(), cfg.clone(), [0xE4; 16]).unwrap();
    let r3 = wal3
        .commit_op(sample_put(1, Some("scrub-anchor"), 64))
        .unwrap();
    wal3.mark_checkpointed(r3.lsn, 1).unwrap();
    wal3.physical_scrub_wal(r3.lsn).unwrap();
    drop(wal3);
    let seg2 = Path::new("wal/wal-00000000000000000002.log");
    let mut b2 = fs3.read_all(seg2).unwrap();
    b2[WAL_SEGMENT_HEADER_BYTES + 12] ^= 0xFF;
    fs3.write_at(seg2, 0, &b2).unwrap();
    fs3.full_sync_file(seg2).unwrap();
    assert!(
        WalEngine::open_or_create(fs3, cfg, [0xE4; 16]).is_err(),
        "corrupted sole post-scrub anchor segment must fail closed"
    );
}

#[test]
fn post_rename_rollover_sync_dir_failure_poisons_and_prevents_reopen_brick() {
    let sim = Arc::new(SimDiskFs::new());
    let fault = Arc::new(FaultFs::new(sim.clone()));
    let cfg = WalConfig {
        segment_bytes: 2048,
        preallocate: true,
        ..Default::default()
    };
    let (wal, _) = WalEngine::open_or_create(fault.clone(), cfg.clone(), [0xE5; 16]).unwrap();
    wal.commit_op(sample_put(1, Some("roll-1"), 900)).unwrap();

    // Inject post-rename sync_dir failure on wal-2 creation during rollover.
    *fault.fail_sync_dir_after_seg_rename.lock().unwrap() =
        Some("wal-00000000000000000002.log".to_string());
    let err = wal
        .commit_op(sample_put(2, Some("roll-2"), 900))
        .unwrap_err();
    assert!(matches!(err, WalError::OutcomeUnknown { .. }));
    assert!(
        !sim.exists(Path::new("wal/wal-00000000000000000002.log")),
        "post-rename sync_dir failure must remove orphan segment wal-2"
    );
    assert!(sim.exists(Path::new("poison.marker")));
    // Subsequent small commit must be rejected as Poisoned (cannot write into wal-1 and brick reopen).
    assert!(matches!(
        wal.commit_op(sample_put(3, None, 16)),
        Err(WalError::Poisoned(_))
    ));
}

#[test]
fn acl_fail_closed_racing_put_explicit_sha_content_binding_and_atomic_snapshot_tail() {
    let sim = Arc::new(SimDiskFs::new());
    let fault = Arc::new(FaultFs::new(sim.clone()));
    let cfg = WalConfig {
        segment_bytes: 64 * 1024,
        ..Default::default()
    };
    let (wal, _) = WalEngine::open_or_create(fault.clone(), cfg.clone(), [0xE6; 16]).unwrap();

    // 1. UpdatePolicy restricts acl_ref=42 to private; racing PutPage(acl_ref=42, is_public_world=true) must stay non-public!
    wal.commit_op(WalOp::UpdatePolicy {
        acl_ref: 42,
        policy_json: r#"{"scope":"private"}"#.into(),
        is_public_world: false,
        affected_slots: vec![],
        new_policy_epoch: 0,
    })
    .unwrap();
    let mut racing_put = sample_put(7, Some("race-put"), 32);
    if let WalOp::PutPage {
        acl_ref,
        is_public_world,
        ..
    } = &mut racing_put
    {
        *acl_ref = 42;
        *is_public_world = true;
    }
    wal.commit_op(racing_put.clone()).unwrap();
    let (cp0, durable0, _, _, mask0, tail0) = wal.snapshot_with_tail_ops();
    assert_eq!(cp0, Lsn::ZERO);
    assert_eq!(durable0, Lsn(2));
    assert_eq!(tail0.len(), 2);
    assert_eq!(
        mask0.resolve_policy_override(7, 42),
        Some((42, false, Some(r#"{"scope":"private"}"#)))
    );
    assert!(!mask0.policy_overrides.get(&7).unwrap().is_public_world);

    // 2. Reusing explicit payload_sha256 with a different body must trigger IdempotencyConflict!
    let mut diff_body = racing_put;
    if let WalOp::PutPage { body, .. } = &mut diff_body {
        *body = "completely different body content".into();
    }
    assert!(matches!(
        wal.commit_op(diff_body),
        Err(WalError::IdempotencyConflict(_))
    ));

    // 3. Even if persist_idempotency_receipts fails during mark_checkpointed, published checkpoint_lsn updates atomically
    //    while earlier captured snapshot_with_tail_ops() retains its consistent tail_ops and tail_ops_since(0) fails closed.
    fault.fail_receipt_write.store(true, Ordering::SeqCst);
    assert!(wal.mark_checkpointed(Lsn(2), 1).is_err());
    assert_eq!(wal.checkpoint_lsn(), Lsn(2));
    assert_eq!(tail0.len(), 2);
    assert!(matches!(
        wal.tail_ops_since(Lsn(0)),
        Err(WalError::Contract(ContractError::LsnDiscontinuity { .. }))
    ));

    // 4. Read-only mode refuses writes cleanly without mutating disk.
    fault.fail_receipt_write.store(false, Ordering::SeqCst);
    drop(wal);
    let ro_cfg = WalConfig {
        read_only: true,
        ..cfg
    };
    let (ro_wal, _) = WalEngine::open_or_create(sim, ro_cfg, [0xE6; 16]).unwrap();
    assert!(matches!(
        ro_wal.commit_op(sample_put(9, None, 16)),
        Err(WalError::InvalidOp(_))
    ));
}

#[test]
fn group_commit_leader_handoff_prevents_starvation_under_sustained_load() {
    let sim = Arc::new(SimDiskFs::new());
    let fault = Arc::new(FaultFs::new(sim.clone()));
    fault.sync_delay_ms.store(2, Ordering::SeqCst);
    let cfg = WalConfig {
        segment_bytes: 2 * 1024 * 1024,
        gc_max_wait_ms: 1,
        gc_max_ops: 8,
        ..Default::default()
    };
    let (wal, _) = WalEngine::open_or_create(fault, cfg.clone(), [0xE7; 16]).unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let mut bg = Vec::new();
    for t in 0..3_u32 {
        let w = Arc::clone(&wal);
        let s = Arc::clone(&stop);
        bg.push(std::thread::spawn(move || {
            let mut k = 0_u32;
            while !s.load(Ordering::Relaxed) && k < 25 {
                w.commit_op(sample_put(100 * t + k, None, 32)).unwrap();
                k += 1;
            }
        }));
    }
    let start = std::time::Instant::now();
    wal.commit_op(sample_put(999, Some("bounded-leader"), 32))
        .unwrap();
    let elapsed = start.elapsed();
    stop.store(true, Ordering::Relaxed);
    for h in bg {
        h.join().unwrap();
    }
    assert!(
        elapsed < std::time::Duration::from_millis(500),
        "leader handoff must prevent unbounded starvation under concurrent load (took {elapsed:?})"
    );
    drop(wal);
    let (_, rec) = WalEngine::open_or_create(sim, cfg, [0xE7; 16]).unwrap();
    assert!(rec.durable_lsn >= Lsn(1));
}

#[test]
fn acl_policy_clamp_persists_across_partial_checkpoint_reclamation_and_reopen() {
    let sim = Arc::new(SimDiskFs::new());
    // Small segment_bytes + tight retention cap forces segment 1 (containing UpdatePolicy) to be
    // reclaimed when mark_checkpointed(r_policy.lsn) runs while segment 2 still holds PutPage!
    let cfg = WalConfig {
        segment_bytes: 2048,
        preallocate: false,
        max_wal_retain_bytes: 2048,
        ..Default::default()
    };
    let (wal, _) = WalEngine::open_or_create(sim.clone(), cfg.clone(), [0xE8; 16]).unwrap();

    // LSN 1 in seg 1: restrict acl_ref = 42 to private (empty affected_slots).
    let r_policy = wal
        .commit_op(WalOp::UpdatePolicy {
            acl_ref: 42,
            policy_json: r#"{"scope":"private-42"}"#.into(),
            is_public_world: false,
            affected_slots: vec![],
            new_policy_epoch: 0,
        })
        .unwrap();
    // Pad segment 1 so the stale PutPage rolls over onto segment 2.
    let r_pad = wal.commit_op(sample_put(1, None, 1500)).unwrap();
    let mut stale_put = sample_put(11, Some("stale-put-42"), 1500);
    if let WalOp::PutPage {
        acl_ref,
        is_public_world,
        ..
    } = &mut stale_put
    {
        *acl_ref = 42;
        *is_public_world = true;
    }
    let r_put = wal.commit_op(stale_put).unwrap();
    assert!(r_put.lsn > r_pad.lsn && r_pad.lsn > r_policy.lsn);

    // Before checkpoint: stale PutPage is clamped to non-public.
    let (_, _, _, _, mask_before, _) = wal.snapshot_with_tail_ops();
    assert_eq!(
        mask_before
            .resolve_policy_override(11, 0)
            .map(|(a, p, _)| (a, p)),
        Some((42, false))
    );

    // Partial checkpoint covering seg 1 (UpdatePolicy + pad) while stale PutPage stays in tail_ops
    // on seg 2; retention cap reclaims seg 1 from disk!
    let reclaimed = wal.mark_checkpointed(r_pad.lsn, 1).unwrap();
    assert!(
        !reclaimed.is_empty(),
        "segment 1 holding UpdatePolicy must be reclaimed to prove cross-reclamation persistence"
    );

    // In-memory after partial checkpoint: slot 11 MUST remain non-public!
    let (_, _, _, _, mask_after_cp, _) = wal.snapshot_with_tail_ops();
    assert_eq!(
        mask_after_cp
            .resolve_policy_override(11, 0)
            .map(|(a, p, _)| (a, p)),
        Some((42, false)),
        "mark_checkpointed must not flip stale PutPage back to public after UpdatePolicy is pruned"
    );

    // Reopen AFTER segment 1 was unlinked from disk: slot 11 MUST STILL be clamped non-public!
    drop(wal);
    let (wal2, _) = WalEngine::open_or_create(sim.clone(), cfg.clone(), [0xE8; 16]).unwrap();
    let (_, _, _, _, mask_reopen, _) = wal2.snapshot_with_tail_ops();
    assert_eq!(
        mask_reopen
            .resolve_policy_override(11, 0)
            .map(|(a, p, _)| (a, p)),
        Some((42, false)),
        "reopen after UpdatePolicy segment reclamation must still clamp surviving stale PutPage"
    );

    // A subsequent stale PutPage committed AFTER reopen must also remain clamped non-public,
    // until an explicit UpdatePolicy(42, is_public_world=true) reopens acl_ref=42.
    let mut stale_put_after_reopen = sample_put(12, Some("stale-put-42-after-reopen"), 64);
    if let WalOp::PutPage {
        acl_ref,
        is_public_world,
        ..
    } = &mut stale_put_after_reopen
    {
        *acl_ref = 42;
        *is_public_world = true;
    }
    wal2.commit_op(stale_put_after_reopen).unwrap();
    let (_, _, _, _, mask_post, _) = wal2.snapshot_with_tail_ops();
    assert_eq!(
        mask_post
            .resolve_policy_override(12, 0)
            .map(|(a, p, _)| (a, p)),
        Some((42, false))
    );

    wal2.commit_op(WalOp::UpdatePolicy {
        acl_ref: 42,
        policy_json: r#"{"scope":"public-42"}"#.into(),
        is_public_world: true,
        affected_slots: vec![],
        new_policy_epoch: 0,
    })
    .unwrap();
    let (_, _, _, _, mask_reopened_pub, _) = wal2.snapshot_with_tail_ops();
    assert_eq!(
        mask_reopened_pub
            .resolve_policy_override(11, 0)
            .map(|(a, p, _)| (a, p)),
        Some((42, true))
    );
    assert_eq!(
        mask_reopened_pub
            .resolve_policy_override(12, 0)
            .map(|(a, p, _)| (a, p)),
        Some((42, true))
    );
}

#[test]
fn missing_uncheckpointed_prefix_regressive_checkpoint_and_missing_wal_fail_closed() {
    let sim = Arc::new(SimDiskFs::new());
    let cfg = WalConfig {
        segment_bytes: 2048,
        preallocate: false,
        max_wal_retain_bytes: 64 * 1024 * 1024,
        ..Default::default()
    };
    let (wal, _) = WalEngine::open_or_create(sim.clone(), cfg.clone(), [0xE9; 16]).unwrap();

    // Commit uncheckpointed ops across two segments with NO request_ids (no idempotency_receipts.json).
    let r1 = wal.commit_op(sample_put(1, None, 1500)).unwrap();
    let r2 = wal.commit_op(sample_put(2, None, 1500)).unwrap();
    assert!(r2.lsn > r1.lsn);
    let seg_count = sim
        .list_dir(Path::new("wal"))
        .unwrap()
        .iter()
        .filter(|n| n.starts_with("wal-") && n.ends_with(".log"))
        .count();
    assert!(
        seg_count >= 2,
        "expected at least 2 segments, got {seg_count}"
    );

    // 1. Regressive mark_checkpointed (< current checkpoint_lsn) must be rejected fail-closed.
    wal.mark_checkpointed(r2.lsn, 1).unwrap();
    assert!(
        matches!(
            wal.mark_checkpointed(r1.lsn, 2),
            Err(WalError::InvalidOp(_))
        ),
        "mark_checkpointed must reject regressive applied_lsn < checkpoint_lsn"
    );
    // Equal applied_lsn retry remains permitted.
    wal.mark_checkpointed(r2.lsn, 2).unwrap();
    drop(wal);

    // 2. Missing uncheckpointed prefix segment (segment 1 gone while segment 2 survives with checkpoint_lsn=0)
    //    must fail closed with LsnDiscontinuity instead of silently dropping segment 1's ops.
    let sim_prefix = Arc::new(SimDiskFs::new());
    let (wal_p, _) =
        WalEngine::open_or_create(sim_prefix.clone(), cfg.clone(), [0xEA; 16]).unwrap();
    wal_p.commit_op(sample_put(1, None, 1500)).unwrap();
    wal_p.commit_op(sample_put(2, None, 1500)).unwrap();
    let seg_count_p = sim_prefix
        .list_dir(Path::new("wal"))
        .unwrap()
        .iter()
        .filter(|n| n.starts_with("wal-") && n.ends_with(".log"))
        .count();
    assert!(
        seg_count_p >= 2,
        "expected at least 2 segments, got {seg_count_p}"
    );
    drop(wal_p);
    sim_prefix
        .remove_file(Path::new("wal/wal-00000000000000000001.log"))
        .unwrap();
    sim_prefix.sync_dir(Path::new("wal")).unwrap();
    let err_prefix = WalEngine::open_or_create(sim_prefix, cfg.clone(), [0xEA; 16])
        .err()
        .expect("missing uncheckpointed prefix segment must fail closed");
    assert!(
        matches!(
            err_prefix,
            WalError::Contract(ContractError::LsnDiscontinuity { .. })
        ),
        "expected LsnDiscontinuity on missing uncheckpointed prefix, got {err_prefix:?}"
    );

    // 3. Existing format.meta with zero WAL segments (even with zero receipts) must fail closed.
    let sim_empty = Arc::new(SimDiskFs::new());
    let (wal_e, _) = WalEngine::open_or_create(sim_empty.clone(), cfg.clone(), [0xEB; 16]).unwrap();
    wal_e.commit_op(sample_put(1, None, 64)).unwrap();
    drop(wal_e);
    for name in sim_empty.list_dir(Path::new("wal")).unwrap() {
        sim_empty.remove_file(&Path::new("wal").join(name)).unwrap();
    }
    sim_empty.sync_dir(Path::new("wal")).unwrap();
    let err_empty = WalEngine::open_or_create(sim_empty, cfg, [0xEB; 16])
        .err()
        .expect("existing format.meta with zero WAL segments must fail closed");
    assert!(
        matches!(
            err_empty,
            WalError::Contract(ContractError::CorruptHeader(_))
        ),
        "expected CorruptHeader on existing format.meta with zero WAL segments, got {err_empty:?}"
    );
}

#[test]
fn acl_ref_zero_demotions_propagate_without_promoting_private_default_slots() {
    let sim = Arc::new(SimDiskFs::new());
    let cfg = WalConfig {
        segment_bytes: 2048,
        preallocate: false,
        max_wal_retain_bytes: 2048,
        ..Default::default()
    };
    let (wal, _) = WalEngine::open_or_create(sim.clone(), cfg.clone(), [0xEC; 16]).unwrap();

    // Private default-ACL page (acl_ref=0, is_public_world=false) on slot 8.
    let mut priv_put = sample_put(8, None, 64);
    if let WalOp::PutPage {
        acl_ref,
        is_public_world,
        ..
    } = &mut priv_put
    {
        *acl_ref = 0;
        *is_public_world = false;
    }
    wal.commit_op(priv_put).unwrap();

    // UpdatePolicy(acl_ref=0, is_public_world=true, affected_slots=[9]) must promote ONLY slot 9
    // and NEVER flip private slot 8 public!
    wal.commit_op(WalOp::UpdatePolicy {
        acl_ref: 0,
        policy_json: r#"{"scope":"promote-slot-9"}"#.into(),
        is_public_world: true,
        affected_slots: vec![9],
        new_policy_epoch: 0,
    })
    .unwrap();
    let (_, _, _, _, mask_prom, _) = wal.snapshot_with_tail_ops();
    assert_eq!(
        mask_prom
            .resolve_policy_override(8, 0)
            .map(|(a, p, _)| (a, p)),
        Some((0, false)),
        "acl_ref=0 promotion must never flip private acl_ref=0 pages public"
    );
    assert_eq!(
        mask_prom
            .resolve_policy_override(9, 0)
            .map(|(a, p, _)| (a, p)),
        Some((0, true))
    );
    assert_eq!(mask_prom.resolve_policy_override(99, 0), None);

    // Restrictive UpdatePolicy(acl_ref=0, is_public_world=false, affected_slots=[]) MUST
    // restrict checkpointed slot 99, existing tail slot 9, AND a subsequent stale PutPage on slot 10,
    // even across partial checkpoint + segment reclamation + reopen!
    let r_demote = wal
        .commit_op(WalOp::UpdatePolicy {
            acl_ref: 0,
            policy_json: r#"{"scope":"restrict-all-0"}"#.into(),
            is_public_world: false,
            affected_slots: vec![],
            new_policy_epoch: 0,
        })
        .unwrap();
    let r_pad = wal.commit_op(sample_put(20, None, 1500)).unwrap();
    let mut stale_put_0 = sample_put(10, None, 1500);
    if let WalOp::PutPage {
        acl_ref,
        is_public_world,
        ..
    } = &mut stale_put_0
    {
        *acl_ref = 0;
        *is_public_world = true;
    }
    wal.commit_op(stale_put_0).unwrap();

    let (_, _, _, _, mask_dem, _) = wal.snapshot_with_tail_ops();
    assert_eq!(
        mask_dem
            .resolve_policy_override(99, 0)
            .map(|(a, p, _)| (a, p)),
        Some((0, false))
    );
    assert_eq!(
        mask_dem
            .resolve_policy_override(9, 0)
            .map(|(a, p, _)| (a, p)),
        Some((0, false))
    );
    assert_eq!(
        mask_dem
            .resolve_policy_override(10, 0)
            .map(|(a, p, _)| (a, p)),
        Some((0, false))
    );

    assert!(r_pad.lsn > r_demote.lsn);
    let reclaimed = wal.mark_checkpointed(r_pad.lsn, 1).unwrap();
    assert!(!reclaimed.is_empty());
    drop(wal);

    let (wal2, _) = WalEngine::open_or_create(sim, cfg, [0xEC; 16]).unwrap();
    let (_, _, _, _, mask_reopen, _) = wal2.snapshot_with_tail_ops();
    assert_eq!(
        mask_reopen
            .resolve_policy_override(10, 0)
            .map(|(a, p, _)| (a, p)),
        Some((0, false)),
        "acl_ref=0 demotion clamp must persist across reclamation and reopen"
    );
}

#[test]
fn truncated_or_zeroed_wal_segment_fails_closed_without_unlinking() {
    let cfg = WalConfig {
        segment_bytes: 2048,
        preallocate: false,
        ..Default::default()
    };

    // 1. Sole segment wal-1 truncated (<64B) with no receipts/policies must fail closed and remain on disk.
    let sim1 = Arc::new(SimDiskFs::new());
    let (wal1, _) = WalEngine::open_or_create(sim1.clone(), cfg.clone(), [0xF1; 16]).unwrap();
    wal1.commit_op(sample_put(1, None, 64)).unwrap();
    drop(wal1);
    let seg1 = Path::new("wal/wal-00000000000000000001.log");
    sim1.set_len(seg1, 8).unwrap();
    sim1.full_sync_file(seg1).unwrap();
    let err1 = WalEngine::open_or_create(sim1.clone(), cfg.clone(), [0xF1; 16])
        .err()
        .expect("truncated sole wal-1 must fail closed");
    assert!(matches!(
        err1,
        WalError::Contract(ContractError::CorruptHeader(_))
    ));
    assert!(sim1.exists(seg1), "failed open must not unlink wal-1");

    // 2. Trailing segment wal-2 all-zeroed in a 2-segment store must fail closed without unlinking wal-2.
    let sim2 = Arc::new(SimDiskFs::new());
    let (wal2, _) = WalEngine::open_or_create(sim2.clone(), cfg.clone(), [0xF2; 16]).unwrap();
    wal2.commit_op(sample_put(1, None, 1500)).unwrap();
    wal2.commit_op(sample_put(2, None, 1500)).unwrap();
    drop(wal2);
    let seg2 = Path::new("wal/wal-00000000000000000002.log");
    let zeros = vec![0_u8; 128];
    sim2.write_at(seg2, 0, &zeros).unwrap();
    sim2.set_len(seg2, zeros.len() as u64).unwrap();
    sim2.full_sync_file(seg2).unwrap();
    let err2 = WalEngine::open_or_create(sim2.clone(), cfg, [0xF2; 16])
        .err()
        .expect("all-zero trailing wal-2 must fail closed");
    assert!(matches!(err2, WalError::Contract(_)));
    assert!(sim2.exists(seg2), "failed open must not unlink wal-2");
}

#[test]
fn failed_recovery_never_mutates_wal_bytes_below_policy_floor_or_checkpoint_anchor() {
    let cfg = WalConfig {
        segment_bytes: 64 * 1024,
        preallocate: true,
        ..Default::default()
    };

    // 1. Corrupting frame 2 (a persisted UpdatePolicy with NO request_id) must fail closed AND
    //    must NOT zero/overwrite the corrupted WAL bytes on disk before returning LsnDiscontinuity.
    let sim1 = Arc::new(SimDiskFs::new());
    let (wal1, _) = WalEngine::open_or_create(sim1.clone(), cfg.clone(), [0xF3; 16]).unwrap();
    wal1.commit_op(sample_put(1, None, 64)).unwrap();
    let r_pol = wal1
        .commit_op(WalOp::UpdatePolicy {
            acl_ref: 42,
            policy_json: r#"{"scope":"private"}"#.into(),
            is_public_world: false,
            affected_slots: vec![],
            new_policy_epoch: 0,
        })
        .unwrap();
    wal1.mark_checkpointed(r_pol.lsn, 1).unwrap();
    drop(wal1);
    let seg1 = Path::new("wal/wal-00000000000000000001.log");
    let mut b1 = sim1.read_all(seg1).unwrap();
    let h1: [u8; WAL_BATCH_HEADER_BYTES] = b1
        [WAL_SEGMENT_HEADER_BYTES..WAL_SEGMENT_HEADER_BYTES + WAL_BATCH_HEADER_BYTES]
        .try_into()
        .unwrap();
    let off2 = WAL_SEGMENT_HEADER_BYTES
        + WalBatchHeader::aligned_frame_bytes(
            WalBatchHeader::decode(&h1).unwrap().unwrap().payload_len,
        );
    b1[off2..off2 + 64].fill(0xEE);
    sim1.write_at(seg1, 0, &b1).unwrap();
    sim1.full_sync_file(seg1).unwrap();
    assert!(matches!(
        WalEngine::open_or_create(sim1.clone(), cfg.clone(), [0xF3; 16]),
        Err(WalError::Contract(ContractError::LsnDiscontinuity { .. }))
            | Err(WalError::Contract(ContractError::CorruptHeader(_)))
            | Err(WalError::Contract(ContractError::CrcMismatch(_)))
    ));
    assert_eq!(
        &sim1.read_all(seg1).unwrap()[off2..off2 + 64],
        &[0xEE; 64],
        "failed recovery below persisted policy floor must leave on-disk WAL bytes untouched"
    );

    // 2. Corrupting the trailing CheckpointMarker in a post-reclamation segment must fail closed
    //    AND must NOT zero the corrupted CheckpointMarker frame on disk before LsnDiscontinuity.
    let sim2 = Arc::new(SimDiskFs::new());
    let cfg2 = WalConfig {
        segment_bytes: 2048,
        preallocate: false,
        max_wal_retain_bytes: 2048,
        ..Default::default()
    };
    let (wal2, _) = WalEngine::open_or_create(sim2.clone(), cfg2.clone(), [0xF4; 16]).unwrap();
    let r1 = wal2.commit_op(sample_put(1, None, 1500)).unwrap();
    let r2 = wal2.commit_op(sample_put(2, None, 128)).unwrap();
    assert!(r2.lsn > r1.lsn);
    let reclaimed = wal2.mark_checkpointed(r1.lsn, 1).unwrap();
    assert!(!reclaimed.is_empty());
    drop(wal2);
    let seg2 = Path::new("wal/wal-00000000000000000002.log");
    let mut b2 = sim2.read_all(seg2).unwrap();
    let h_put: [u8; WAL_BATCH_HEADER_BYTES] = b2
        [WAL_SEGMENT_HEADER_BYTES..WAL_SEGMENT_HEADER_BYTES + WAL_BATCH_HEADER_BYTES]
        .try_into()
        .unwrap();
    let off_cp = WAL_SEGMENT_HEADER_BYTES
        + WalBatchHeader::aligned_frame_bytes(
            WalBatchHeader::decode(&h_put).unwrap().unwrap().payload_len,
        );
    b2[off_cp..off_cp + 32].fill(0xDD);
    sim2.write_at(seg2, 0, &b2).unwrap();
    sim2.full_sync_file(seg2).unwrap();
    assert!(WalEngine::open_or_create(sim2.clone(), cfg2, [0xF4; 16]).is_err());
    assert_eq!(
        &sim2.read_all(seg2).unwrap()[off_cp..off_cp + 32],
        &[0xDD; 32],
        "failed recovery on corrupted post-reclamation CheckpointMarker must not zero WAL bytes"
    );
}

#[test]
fn acl_ref_zero_affected_slots_matches_across_checkpoint_and_missing_sidecar_fails_closed() {
    let sim = Arc::new(SimDiskFs::new());
    let cfg = WalConfig {
        segment_bytes: 2048,
        preallocate: false,
        max_wal_retain_bytes: 2048,
        ..Default::default()
    };
    let (wal, _) = WalEngine::open_or_create(sim.clone(), cfg.clone(), [0xF5; 16]).unwrap();

    // Ordering A: blanket demote acl_ref=0, then UpdatePolicy(acl_ref=0, true, affected_slots=[7]).
    let r1 = wal
        .commit_op(WalOp::UpdatePolicy {
            acl_ref: 0,
            policy_json: r#"{"scope":"restrict-0"}"#.into(),
            is_public_world: false,
            affected_slots: vec![],
            new_policy_epoch: 0,
        })
        .unwrap();
    let r_pad = wal.commit_op(sample_put(1, None, 1600)).unwrap();
    // Force segment rollover so segment 1 (holding UpdatePolicy(0, false)) is sealed and reclaimed.
    wal.commit_op(sample_put(2, None, 1600)).unwrap();
    wal.commit_op(WalOp::UpdatePolicy {
        acl_ref: 0,
        policy_json: r#"{"scope":"promote-7"}"#.into(),
        is_public_world: true,
        affected_slots: vec![7],
        new_policy_epoch: 0,
    })
    .unwrap();
    let pre = wal
        .snapshot_with_tail_ops()
        .4
        .resolve_policy_override(7, 0)
        .map(|(a, p, _)| (a, p));
    assert_eq!(pre, Some((0, false)));

    assert!(r_pad.lsn > r1.lsn);
    let reclaimed = wal.mark_checkpointed(r_pad.lsn, 1).unwrap();
    assert!(!reclaimed.is_empty());
    let post_cp = wal
        .snapshot_with_tail_ops()
        .4
        .resolve_policy_override(7, 0)
        .map(|(a, p, _)| (a, p));
    assert_eq!(
        post_cp, pre,
        "resolve_policy_override(7, 0) must stay identical across checkpoint pruning"
    );
    drop(wal);

    let (wal2, _) = WalEngine::open_or_create(sim.clone(), cfg.clone(), [0xF5; 16]).unwrap();
    let post_reopen = wal2
        .snapshot_with_tail_ops()
        .4
        .resolve_policy_override(7, 0)
        .map(|(a, p, _)| (a, p));
    assert_eq!(
        post_reopen, pre,
        "resolve_policy_override(7, 0) must stay identical after segment reclamation and reopen"
    );
    drop(wal2);

    // Removing wal/acl_policy_state.json after prefix reclamation must fail closed!
    sim.remove_file(Path::new("wal/acl_policy_state.json"))
        .unwrap();
    sim.sync_dir(Path::new("wal")).unwrap();
    let err_missing = WalEngine::open_or_create(sim, cfg, [0xF5; 16])
        .err()
        .expect("missing acl_policy_state.json after prefix reclamation must fail closed");
    assert!(matches!(
        err_missing,
        WalError::Contract(ContractError::CorruptHeader(_))
    ));
}

#[test]
fn empty_leading_segment_before_valid_scrub_anchor_recovers_cleanly() {
    use gbrain_contract::{WAL_VERSION, WalSegmentHeader};
    let sim = Arc::new(SimDiskFs::new());
    let cfg = WalConfig {
        segment_bytes: 4096,
        preallocate: false,
        ..Default::default()
    };
    let uuid = [0xF6; 16];
    let (wal, _) = WalEngine::open_or_create(sim.clone(), cfg.clone(), uuid).unwrap();
    let r1 = wal.commit_op(sample_put(1, None, 64)).unwrap();
    wal.mark_checkpointed(r1.lsn, 1).unwrap();
    // Create an empty sealed segment right before the scrub anchor (e.g., crash mid-unlink during physical_scrub_wal).
    wal.physical_scrub_wal(r1.lsn).unwrap();
    let scrub_lsn = wal.durable_lsn();
    drop(wal);

    // Re-create an empty preceding segment wal-00000000000000000001.log whose base_lsn == scrub_lsn
    // (0 frames), simulating an empty pre-scrub segment surviving alongside anchor wal-00000000000000000002.log!
    let empty_hdr = WalSegmentHeader {
        version: WAL_VERSION,
        store_uuid: uuid,
        segment_id: 1,
        base_lsn: scrub_lsn,
        segment_size_bytes: cfg.segment_bytes,
        flags: 0,
    }
    .encode();
    let seg1 = Path::new("wal/wal-00000000000000000001.log");
    sim.write_at(seg1, 0, &empty_hdr).unwrap();
    sim.full_sync_file(seg1).unwrap();
    sim.sync_dir(Path::new("wal")).unwrap();

    let (wal2, rec) = WalEngine::open_or_create(sim, cfg, uuid).expect(
        "empty leading segment before intact post-scrub anchor segment must recover cleanly",
    );
    assert_eq!(rec.durable_lsn, scrub_lsn);
    assert_eq!(wal2.checkpoint_lsn(), scrub_lsn);
}

#[test]
fn preallocated_segment_truncation_fails_closed() {
    let sim = Arc::new(SimDiskFs::new());
    let cfg = WalConfig {
        segment_bytes: 8192,
        preallocate: true,
        ..Default::default()
    };
    let uuid = [0xA7; 16];
    let (wal, _) = WalEngine::open_or_create(sim.clone(), cfg.clone(), uuid).unwrap();
    let r1 = wal
        .commit_op(sample_put(1, Some("prealloc-1"), 64))
        .unwrap();
    assert_eq!(r1.lsn, Lsn(1));
    drop(wal);

    // Truncate preallocated segment 1 below declared segment_size_bytes (8192) while keeping
    // header + frame 1 intact. Recovery must fail closed with CorruptHeader.
    let seg1 = Path::new("wal/wal-00000000000000000001.log");
    let orig_len = sim.file_len(seg1).unwrap();
    assert_eq!(orig_len, 8192);
    sim.set_len(seg1, 4096).unwrap();
    sim.full_sync_file(seg1).unwrap();

    let err = WalEngine::open_or_create(sim, cfg, uuid)
        .err()
        .expect("truncated preallocated segment must fail closed");
    assert!(matches!(
        err,
        WalError::Contract(ContractError::CorruptHeader(_))
    ));
}

#[test]
fn interrupted_first_init_empty_segment_recovers_while_nonempty_fails_closed() {
    // 1. Simulate crash after creating initial wal-00000000000000000001.log (0 frames)
    //    but before format.meta is persisted: open_or_create must recover cleanly.
    let sim = Arc::new(SimDiskFs::new());
    let cfg = WalConfig {
        segment_bytes: 4096,
        preallocate: true,
        ..Default::default()
    };
    let uuid = [0xA8; 16];
    let (wal, _) = WalEngine::open_or_create(sim.clone(), cfg.clone(), uuid).unwrap();
    drop(wal);
    sim.remove_file(Path::new("format.meta")).unwrap();
    sim.sync_dir(Path::new("")).unwrap();

    let (wal2, rec2) = WalEngine::open_or_create(sim.clone(), cfg.clone(), uuid)
        .expect("empty fresh-init orphan segment 1 without format.meta must recover cleanly");
    assert_eq!(rec2.durable_lsn, Lsn::ZERO);
    assert!(sim.exists(Path::new("format.meta")));

    // 2. Once ANY frame is committed, removing format.meta must fail closed (never discard committed data).
    wal2.commit_op(sample_put(1, Some("init-committed"), 64))
        .unwrap();
    drop(wal2);
    sim.remove_file(Path::new("format.meta")).unwrap();
    sim.sync_dir(Path::new("")).unwrap();

    let err = WalEngine::open_or_create(sim, cfg, uuid)
        .err()
        .expect("missing format.meta with committed WAL frames must fail closed");
    assert!(matches!(
        err,
        WalError::Contract(ContractError::CorruptHeader(_))
    ));
}

#[test]
fn uncheckpointed_burst_snapshot_sharing_is_linear_and_exact() {
    let sim = Arc::new(SimDiskFs::new());
    let cfg = WalConfig {
        segment_bytes: 4 * 1024 * 1024,
        preallocate: false,
        ..Default::default()
    };
    let (wal, _) = WalEngine::open_or_create(sim, cfg, [0xA9; 16]).unwrap();

    let started = std::time::Instant::now();
    let total_ops = 1_500_u32;
    for i in 0..total_ops {
        wal.commit_op(sample_put(i, Some(&format!("burst-{i}")), 32))
            .unwrap();
    }
    let elapsed = started.elapsed();
    assert!(
        elapsed.as_secs() < 10,
        "1500 uncheckpointed commits should scale linearly without O(N^2) blowup, took {elapsed:?}"
    );

    let (cp1, dur1, _, _, mask1, tail1) = wal.snapshot_with_tail_ops();
    let (cp2, dur2, _, _, mask2, tail2) = wal.snapshot_with_tail_ops();
    assert_eq!((cp1, dur1), (Lsn::ZERO, Lsn(u64::from(total_ops))));
    assert_eq!((cp2, dur2), (cp1, dur1));
    assert!(
        Arc::ptr_eq(&mask1, &mask2),
        "repeated snapshot reads must share Arc<WalTailMask>"
    );
    assert!(
        Arc::ptr_eq(&tail1, &tail2),
        "repeated snapshot reads must share tail ops slice"
    );
    assert_eq!(tail1.len(), total_ops as usize);
    assert_eq!(mask1.shadowed_slots.len(), total_ops as usize);

    // Partial checkpoint pruning appends a CheckpointMarker at Lsn(1501) while preserving exact post-checkpoint tail & mask.
    wal.mark_checkpointed(Lsn(1_000), 1).unwrap();
    let (cp3, dur3, _, _, mask3, tail3) = wal.snapshot_with_tail_ops();
    assert_eq!(cp3, Lsn(1_000));
    assert_eq!(dur3, Lsn(u64::from(total_ops) + 1));
    assert_eq!(tail3.len(), 501);
    assert_eq!(tail3[0].0, Lsn(1_001));
    assert_eq!(mask3.shadowed_slots.len(), 500);
}

#[test]
fn missing_idempotency_receipts_after_reclamation_fails_closed() {
    let sim = Arc::new(SimDiskFs::new());
    let cfg = WalConfig {
        segment_bytes: 2048,
        max_wal_retain_bytes: 2048,
        preallocate: true,
        ..Default::default()
    };
    let uuid = [0xAA; 16];
    let (wal, _) = WalEngine::open_or_create(sim.clone(), cfg.clone(), uuid).unwrap();
    // Commit ops with NO request_id so idempotency map is empty while still triggering rollover + reclamation.
    for i in 0..8_u32 {
        wal.commit_op(sample_put(i, None, 512)).unwrap();
    }
    let last = wal.durable_lsn();
    let reclaimed = wal.mark_checkpointed(last, 1).unwrap();
    assert!(
        !reclaimed.is_empty(),
        "expected at least one prefix segment reclaimed"
    );
    assert!(
        sim.exists(Path::new("wal/idempotency_receipts.json")),
        "idempotency_receipts.json must be persisted unconditionally before reclamation even when empty"
    );
    drop(wal);

    // Normal reopen succeeds.
    let (wal_ok, _) = WalEngine::open_or_create(sim.clone(), cfg.clone(), uuid).unwrap();
    drop(wal_ok);

    // Removing idempotency_receipts.json after prefix reclamation must fail closed!
    sim.remove_file(Path::new("wal/idempotency_receipts.json"))
        .unwrap();
    sim.sync_dir(Path::new("wal")).unwrap();
    let err = WalEngine::open_or_create(sim, cfg, uuid)
        .err()
        .expect("missing idempotency_receipts.json after prefix reclamation must fail closed");
    assert!(matches!(
        err,
        WalError::Contract(ContractError::CorruptHeader(_))
    ));
}

#[test]
fn delete_and_purge_page_clear_stale_policy_overrides_and_edge_deltas() {
    let sim = Arc::new(SimDiskFs::new());
    let cfg = WalConfig {
        segment_bytes: 256 * 1024,
        preallocate: false,
        ..Default::default()
    };
    let uuid = [0xAB; 16];
    let (wal, _) = WalEngine::open_or_create(sim.clone(), cfg.clone(), uuid).unwrap();

    // Seed slots 10, 11, and 12 with PutPage (public) + explicit edges + UpdatePolicy.
    wal.commit_op(sample_put(10, Some("del-10"), 32)).unwrap();
    wal.commit_op(sample_put(11, Some("del-11"), 32)).unwrap();
    wal.commit_op(sample_put(12, Some("keep-12"), 32)).unwrap();
    wal.commit_op(WalOp::UpdatePolicy {
        acl_ref: 55,
        policy_json: r#"{"scope":"restricted"}"#.into(),
        is_public_world: false,
        affected_slots: vec![10, 11, 12],
        new_policy_epoch: 1,
    })
    .unwrap();

    let pre = wal.snapshot_coords_arc().4;
    assert!(pre.policy_overrides.contains_key(&10));
    assert!(pre.policy_overrides.contains_key(&11));
    assert!(pre.policy_overrides.contains_key(&12));
    assert!(
        pre.edge_deltas
            .iter()
            .any(|e| e.src_slot == 10 || e.dst_slot == 10)
    );
    assert!(
        pre.edge_deltas
            .iter()
            .any(|e| e.src_slot == 11 || e.dst_slot == 11)
    );

    // Delete slot 10 and purge slot 11: both must clear stale policy_overrides and edge_deltas touching them.
    wal.commit_op(WalOp::DeletePage {
        page_id: 10,
        dense_slot: 10,
        deleted_at_us: 1_700_000_000_000_100,
        request_id: Some("del-op-10".into()),
    })
    .unwrap();
    wal.commit_op(WalOp::PurgePage {
        page_id: 11,
        dense_slot: 11,
        purged_at_us: 1_700_000_000_000_200,
        request_id: Some("purge-op-11".into()),
    })
    .unwrap();

    let post_live = wal.snapshot_coords_arc().4;
    assert!(!post_live.policy_overrides.contains_key(&10));
    assert!(!post_live.policy_overrides.contains_key(&11));
    assert!(post_live.policy_overrides.contains_key(&12));
    assert!(post_live.deleted_or_purged_slots.contains(&10));
    assert!(post_live.deleted_or_purged_slots.contains(&11));
    assert!(
        post_live
            .edge_deltas
            .iter()
            .all(|e| e.src_slot != 10 && e.dst_slot != 10 && e.src_slot != 11 && e.dst_slot != 11)
    );
    assert!(post_live.edge_deltas.iter().any(|e| e.src_slot == 12));

    // Recovery after reopen must produce the identical tail mask.
    drop(wal);
    let (wal2, _) = WalEngine::open_or_create(sim, cfg, uuid).unwrap();
    let post_rec = wal2.snapshot_coords_arc().4;
    assert_eq!(*post_rec, *post_live);
}

#[test]
fn os_durable_fs_lru_eviction_and_sealed_segment_fd_eviction() {
    use gbrain_wal::fs::{FD_CACHE_MAX_ENTRIES, OsDurableFs};
    let tmp = std::env::temp_dir().join(format!(
        "gbrain-wal-fd-lru-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&tmp).unwrap();
    let os_fs = Arc::new(OsDurableFs::new(tmp.clone()).unwrap());

    // 1. Writing more than FD_CACHE_MAX_ENTRIES distinct files must strictly cap fd_cache.
    for i in 0..(FD_CACHE_MAX_ENTRIES + 24) {
        let p = PathBuf::from(format!("f-{i}.bin"));
        os_fs.write_at(&p, 0, b"payload").unwrap();
        assert!(
            os_fs.cached_fd_count() <= FD_CACHE_MAX_ENTRIES,
            "fd_cache must never exceed FD_CACHE_MAX_ENTRIES ({FD_CACHE_MAX_ENTRIES})"
        );
    }

    // 2. WAL segment rollover must evict sealed segment fds immediately.
    let wal_dir = tmp.join("wal_evict_store");
    std::fs::create_dir_all(&wal_dir).unwrap();
    let wal_fs = Arc::new(OsDurableFs::new(wal_dir).unwrap());
    let cfg = WalConfig {
        segment_bytes: 2048,
        preallocate: true,
        ..Default::default()
    };
    let (wal, _) = WalEngine::open_or_create(wal_fs.clone(), cfg, [0xAC; 16]).unwrap();
    for i in 0..10_u32 {
        wal.commit_op(sample_put(i, None, 512)).unwrap();
    }
    assert!(
        wal_fs.cached_fd_count() <= 2,
        "sealed WAL segments must be evicted on rollover, leaving only active segment(s); got {}",
        wal_fs.cached_fd_count()
    );
    drop(wal);
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn oracle_individual_grouped_recovered_state_equivalence() {
    // Independent oracle verifying that the same sequence of operations produces bit-identical
    // durable LSN, epochs, WalTailMask, per-request_id WriteRequestReceiptV2, and tail_ops across:
    //   (1) individual commit_op / commit_ops_atomic,
    //   (2) grouped commit_op_grouped / commit_ops_atomic_grouped, and
    //   (3) crash-reopened recovery via open_or_create.
    let build_workload = || -> Vec<Vec<WalOp>> {
        vec![
            vec![sample_put(1, Some("tx-single-1"), 64)],
            vec![
                sample_put(2, Some("tx-multi-a"), 48),
                sample_put(3, None, 48),
            ],
            vec![WalOp::UpdatePolicy {
                acl_ref: 77,
                policy_json: r#"{"scope":"restricted"}"#.into(),
                is_public_world: false,
                affected_slots: vec![1, 2],
                new_policy_epoch: 1,
            }],
            vec![WalOp::RevokeGrant {
                principal_id: "member:alice-example".into(),
                revoked_rule_id: Some("7".into()),
                new_caller_grant_epoch: 1,
                revoked_at_us: 1_700_000_000_000_400,
            }],
            vec![WalOp::DeletePage {
                page_id: 1,
                dense_slot: 1,
                deleted_at_us: 1_700_000_000_000_500,
                request_id: Some("tx-del-1".into()),
            }],
            vec![sample_put(4, Some("tx-single-4"), 40)],
        ]
    };

    let cfg = WalConfig {
        segment_bytes: 256 * 1024,
        preallocate: false,
        gc_max_wait_ms: 1,
        ..Default::default()
    };
    let uuid = [0xAD; 16];

    // Path 1: individual commits + idempotent retry + conflict check.
    let sim_ind = Arc::new(SimDiskFs::new());
    let (wal_ind, _) = WalEngine::open_or_create(sim_ind.clone(), cfg.clone(), uuid).unwrap();
    let mut ind_lsns = Vec::new();
    for tx in build_workload() {
        let r = if tx.len() == 1 {
            wal_ind.commit_op(tx.into_iter().next().unwrap()).unwrap()
        } else {
            wal_ind.commit_ops_atomic(tx).unwrap()
        };
        ind_lsns.push(r.lsn);
    }
    let retry_ind = wal_ind
        .commit_ops_atomic(vec![
            sample_put(2, Some("tx-multi-a"), 48),
            sample_put(3, None, 48),
        ])
        .unwrap();
    assert_eq!(retry_ind.lsn, ind_lsns[1]);
    assert!(matches!(
        wal_ind.commit_op(sample_put(99, Some("tx-single-1"), 64)),
        Err(WalError::IdempotencyConflict(_))
    ));

    // Path 2: grouped commits + idempotent retry + conflict check.
    let sim_grp = Arc::new(SimDiskFs::new());
    let (wal_grp, _) = WalEngine::open_or_create(sim_grp.clone(), cfg.clone(), uuid).unwrap();
    let mut grp_lsns = Vec::new();
    for tx in build_workload() {
        let r = wal_grp.commit_ops_grouped(tx).unwrap();
        grp_lsns.push(r.lsn);
    }
    let retry_grp = wal_grp
        .commit_ops_grouped(vec![
            sample_put(2, Some("tx-multi-a"), 48),
            sample_put(3, None, 48),
        ])
        .unwrap();
    assert_eq!(retry_grp.lsn, grp_lsns[1]);
    assert!(matches!(
        wal_grp.commit_ops_grouped(vec![sample_put(99, Some("tx-single-1"), 64)]),
        Err(WalError::IdempotencyConflict(_))
    ));

    // Path 3: reopen from disk (recovered state of grouped run).
    let (cp_i, dur_i, pe_i, ge_i, mask_i, tail_i) = wal_ind.snapshot_with_tail_ops();
    let (cp_g, dur_g, pe_g, ge_g, mask_g, tail_g) = wal_grp.snapshot_with_tail_ops();
    let rids = ["tx-single-1", "tx-multi-a", "tx-del-1", "tx-single-4"];
    let receipts_i: Vec<_> = rids
        .iter()
        .map(|rid| {
            let r = wal_ind.get_write_request(rid);
            (
                r.request_id,
                r.status,
                r.epoch,
                r.lsn,
                r.checkpoint_state,
                r.payload_sha256,
            )
        })
        .collect();
    let receipts_g: Vec<_> = rids
        .iter()
        .map(|rid| {
            let r = wal_grp.get_write_request(rid);
            (
                r.request_id,
                r.status,
                r.epoch,
                r.lsn,
                r.checkpoint_state,
                r.payload_sha256,
            )
        })
        .collect();
    drop(wal_grp);

    let (wal_rec, _) = WalEngine::open_or_create(sim_grp, cfg, uuid).unwrap();
    let (cp_r, dur_r, pe_r, ge_r, mask_r, tail_r) = wal_rec.snapshot_with_tail_ops();
    let receipts_r: Vec<_> = rids
        .iter()
        .map(|rid| {
            let r = wal_rec.get_write_request(rid);
            (
                r.request_id,
                r.status,
                r.epoch,
                r.lsn,
                r.checkpoint_state,
                r.payload_sha256,
            )
        })
        .collect();

    assert_eq!(ind_lsns, grp_lsns);
    assert_eq!((cp_i, dur_i, pe_i, ge_i), (cp_g, dur_g, pe_g, ge_g));
    assert_eq!((cp_g, dur_g, pe_g, ge_g), (cp_r, dur_r, pe_r, ge_r));
    assert_eq!(*mask_i, *mask_g);
    assert_eq!(*mask_g, *mask_r);
    assert_eq!(tail_i.len(), tail_g.len());
    assert_eq!(tail_g.len(), tail_r.len());
    for ((li, oi), ((lg, og), (lr, or_))) in tail_i
        .iter()
        .map(|e| &**e)
        .zip(tail_g.iter().map(|e| &**e).zip(tail_r.iter().map(|e| &**e)))
    {
        assert_eq!(li, lg);
        assert_eq!(lg, lr);
        assert_eq!(oi, og);
        assert_eq!(og, or_);
    }
    assert_eq!(receipts_i, receipts_g);
    assert_eq!(receipts_g, receipts_r);
}

#[test]
fn soft_delete_and_restore_preserves_prior_tail_edge_removals() {
    let sim = Arc::new(SimDiskFs::new());
    let cfg = WalConfig {
        segment_bytes: 256 * 1024,
        preallocate: false,
        ..Default::default()
    };
    let uuid = [0xCD; 16];
    let (wal, _) = WalEngine::open_or_create(sim.clone(), cfg.clone(), uuid).unwrap();

    // Remove a pre-existing edge (10 -> 20), soft-delete slot 10, then restore slot 10 without the edge.
    wal.commit_op(WalOp::MutateEdgesPacked {
        deltas: vec![PackedEdgeDelta {
            src_slot: 10,
            dst_slot: 20,
            kind: LinkKind::Mention,
            op: EdgeDeltaOp::Remove,
        }],
        request_id: None,
    })
    .unwrap();
    wal.commit_op(WalOp::DeletePage {
        page_id: 10,
        dense_slot: 10,
        deleted_at_us: 100,
        request_id: None,
    })
    .unwrap();
    let mut restore_put = sample_put(10, Some("restore-10"), 32);
    if let WalOp::PutPage { edge_deltas, .. } = &mut restore_put {
        edge_deltas.clear();
    }
    wal.commit_op(restore_put).unwrap();

    let mask = wal.snapshot_coords_arc().4;
    assert!(
        !mask.is_deleted_or_purged(10),
        "restored slot 10 must be live again"
    );
    assert!(
        mask.edge_deltas.iter().any(|e| {
            e.src_slot == 10
                && e.dst_slot == 20
                && e.kind == LinkKind::Mention
                && e.op == EdgeDeltaOp::Remove
        }),
        "prior tail edge removal must survive soft-delete + restore in the same WAL tail"
    );
}

#[test]
fn acl_ref_zero_policy_restore_clears_prior_demotion_without_sweeping_private_pages() {
    let sim = Arc::new(SimDiskFs::new());
    let cfg = WalConfig {
        segment_bytes: 2048,
        preallocate: false,
        max_wal_retain_bytes: 2048,
        ..Default::default()
    };
    let (wal, _) = WalEngine::open_or_create(sim.clone(), cfg.clone(), [0xF8; 16]).unwrap();

    // 1. Blanket demote acl_ref=0 and checkpoint+reclaim so known_acl_policies[0] = false persists.
    let r_demote = wal
        .commit_op(WalOp::UpdatePolicy {
            acl_ref: 0,
            policy_json: r#"{"scope":"restrict-0"}"#.into(),
            is_public_world: false,
            affected_slots: vec![],
            new_policy_epoch: 0,
        })
        .unwrap();
    let r_pad = wal.commit_op(sample_put(1, None, 1600)).unwrap();
    wal.commit_op(sample_put(2, None, 1600)).unwrap();
    assert!(r_pad.lsn > r_demote.lsn);
    wal.mark_checkpointed(r_pad.lsn, 1).unwrap();

    // 2. Policy-level restore (affected_slots = []) must lift known_acl_policies[0] back to true.
    wal.commit_op(WalOp::UpdatePolicy {
        acl_ref: 0,
        policy_json: r#"{"scope":"restore-0"}"#.into(),
        is_public_world: true,
        affected_slots: vec![],
        new_policy_epoch: 0,
    })
    .unwrap();

    // 3. Subsequent public PutPage on acl_ref=0 must become public, while private PutPage stays private.
    let mut pub_put = sample_put(9, None, 32);
    if let WalOp::PutPage {
        acl_ref,
        is_public_world,
        ..
    } = &mut pub_put
    {
        *acl_ref = 0;
        *is_public_world = true;
    }
    let mut priv_put = sample_put(10, None, 32);
    if let WalOp::PutPage {
        acl_ref,
        is_public_world,
        ..
    } = &mut priv_put
    {
        *acl_ref = 0;
        *is_public_world = false;
    }
    wal.commit_op(pub_put).unwrap();
    wal.commit_op(priv_put).unwrap();

    let mask_live = wal.snapshot_with_tail_ops().4;
    assert_eq!(
        mask_live
            .resolve_policy_override(9, 0)
            .map(|(a, p, _)| (a, p)),
        Some((0, true))
    );
    assert_eq!(
        mask_live
            .resolve_policy_override(10, 0)
            .map(|(a, p, _)| (a, p)),
        Some((0, false))
    );
    drop(wal);

    // Reopen and verify restored known_acl_policies[0]=true persisted identically.
    let (wal2, _) = WalEngine::open_or_create(sim, cfg, [0xF8; 16]).unwrap();
    let mask_reopen = wal2.snapshot_with_tail_ops().4;
    assert_eq!(
        mask_reopen
            .resolve_policy_override(9, 0)
            .map(|(a, p, _)| (a, p)),
        Some((0, true))
    );
    assert_eq!(
        mask_reopen
            .resolve_policy_override(10, 0)
            .map(|(a, p, _)| (a, p)),
        Some((0, false))
    );
}
