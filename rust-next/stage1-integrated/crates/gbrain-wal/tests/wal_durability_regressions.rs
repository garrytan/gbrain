#![forbid(unsafe_code)]

use gbrain_contract::{
    ContractError, DurableFs, EdgeDeltaOp, LinkKind, Lsn, PackedEdgeDelta,
    WAL_BATCH_HEADER_BYTES, WAL_SEGMENT_HEADER_BYTES, WalBatchHeader, WalOp,
};
use gbrain_wal::{SimDiskFs, WalConfig, WalEngine, WalError};
#[cfg(unix)]
use gbrain_wal::OsDurableFs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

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
}

impl FaultFs {
    fn new(inner: Arc<SimDiskFs>) -> Self {
        Self {
            inner,
            fail_preallocate: AtomicBool::new(false),
            partial_write_fail_once: AtomicBool::new(false),
            fail_wal_write_target_seg: std::sync::Mutex::new(None),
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
        if let Some(ref target) = *self.fail_wal_write_target_seg.lock().unwrap()
            && rel_path.to_string_lossy().ends_with(target)
            && offset >= WAL_SEGMENT_HEADER_BYTES as u64
        {
            let partial = (data.len() / 2).max(1).min(data.len());
            self.inner.write_at(rel_path, offset, &data[..partial])?;
            return Err(io::Error::other("injected EIO on targeted segment write_at"));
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
        self.inner.full_sync_file(rel_path)
    }

    fn sync_dir(&self, rel_dir: &Path) -> io::Result<()> {
        self.inner.sync_dir(rel_dir)
    }

    fn atomic_rename(&self, from_rel: &Path, to_rel: &Path) -> io::Result<()> {
        self.inner.atomic_rename(from_rel, to_rel)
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
        let (wal, _) =
            WalEngine::open_or_create(sim_active_short.clone(), cfg_no_prealloc.clone(), [0xA4; 16])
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
        assert!(matches!(
            wal.downgrade_to_v1(1),
            Err(WalError::Poisoned(_))
        ));
    }

    let sim = Arc::new(SimDiskFs::new());
    let fault = Arc::new(FaultFs::new(sim.clone()));
    let cfg = WalConfig {
        segment_bytes: 64 * 1024,
        preallocate: true,
        ..Default::default()
    };
    let (wal, _) = WalEngine::open_or_create(fault.clone(), cfg, [0xC2; 16]).unwrap();
    wal.commit_op(sample_put(0, Some("s0"), 128)).unwrap();
    *fault.fail_wal_write_target_seg.lock().unwrap() = Some("wal-00000000000000000002.log".to_string());
    let scrub_err = wal.physical_scrub_wal(Lsn(1)).unwrap_err();
    assert!(matches!(scrub_err, WalError::OutcomeUnknown { .. } | WalError::Io(_)));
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
    assert!(snap.4.revoked_principals.contains_key("member:alice-example"));

    wal.commit_op(WalOp::RevokeGrant {
        principal_id: "member:bob-example".into(),
        revoked_rule_id: Some("7".into()),
        new_caller_grant_epoch: 0,
        revoked_at_us: 1_700_000_000_000_002,
    })
    .unwrap();
    let snap2 = wal.snapshot_coords();
    assert!(snap2.4.revoked_rule_grants.contains_key(&("bob-example".into(), 7)));
    assert!(snap2.4.revoked_rule_grants.contains_key(&("member:bob-example".into(), 7)));

    wal.commit_op(WalOp::GrantPrincipal {
        principal_id: "member:alice-example".into(),
        acl_ref: 3,
        new_caller_grant_epoch: 0,
        granted_at_us: 1_700_000_000_000_003,
    })
    .unwrap();
    let snap3 = wal.snapshot_coords();
    assert!(!snap3.4.revoked_principals.contains_key("alice-example"));
    assert!(!snap3.4.revoked_principals.contains_key("member:alice-example"));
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
        let rec = wal.commit_op(sample_put(0, Some("strace-req-1"), 256)).unwrap();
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
            "trace=fsync,fdatasync,rename,renameat,renameat2",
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

    let seg_synced = lines.iter().any(|l| {
        (l.contains("fdatasync(") || l.contains("fsync(")) && l.contains("wal-00000000000000000001.log")
    });
    assert!(seg_synced, "strace must show fdatasync/fsync on wal-00000000000000000001.log");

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
    let db_str = db_dir.to_string_lossy();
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
    fs.write_atomic_0600(Path::new("secret.marker"), b"sealed-v2").unwrap();
    let target = work.join("secret.marker");

    let meta = std::fs::metadata(&target).unwrap();
    let mode = meta.permissions().mode() & 0o777;
    assert_eq!(mode, 0o600, "write_atomic_0600 must create 0600 file, got {mode:o}");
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
    assert!(checked >= 5, "expected at least 5 .rs files checked, got {checked}");
}
