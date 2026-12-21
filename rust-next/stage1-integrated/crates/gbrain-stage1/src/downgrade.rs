#![forbid(unsafe_code)]

//! Non-recovery format-version utility (`STORE_FORMAT_VERSION = 2` -> `STORE_FORMAT_VERSION_V1 = 1`
//! flat-file format inside `stage1-integrated`).
//!
//! Legacy binary downgrade is superseded as a rollback/recovery requirement by verified shadow
//! convergence, atomic one-way cutover, and independently demonstrated zero-data-loss forward
//! recovery. Format-only tests here do not prove migration rollback or forward recovery.

use crate::backup::{FsyncLedger, fsync_tree_strict, sync_dir_strict};
use crate::engine::{EngineOpenConfig, IntegratedEngine, now_us};
use gbrain_bm25::TieredBm25Engine;
use gbrain_contract::{
    ConsistentSnapshot, ContractError, EdgeDeltaOp, LinkKind, Lsn, PackedEdgeDelta,
    SEGMENT_MANIFEST_VERSION_V1, STORE_FORMAT_VERSION, STORE_FORMAT_VERSION_V1, StoreFormatV1Meta,
    StoreFormatV2Meta, WalOp,
};
use gbrain_meta_graph::{
    DemandMetaStore, DemandRoaringIndex, FactStore, PackedCsrGraph, Policy5AclCache,
};
use gbrain_vector::VectorEngine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::File;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

#[derive(Debug, Clone)]
pub struct DowngradeOptions {
    pub allow_drop_v2_only: bool,
    pub verify_after_downgrade: bool,
}

impl Default for DowngradeOptions {
    fn default() -> Self {
        Self {
            allow_drop_v2_only: false,
            verify_after_downgrade: true,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct V2OnlyFeatureAudit {
    pub supersedes_edges: usize,
    pub has_v355_state: bool,
    pub structured_assertion_ops: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct V1StoreManifest {
    pub schema: String,
    pub format_version: u32,
    pub segment_manifest_version: u32,
    pub drained_through_lsn: u64,
    pub downgraded_at_us: i64,
    pub live_pages: u64,
    pub deleted_pages: u64,
    pub purged_pages: u64,
    pub slot_count: u32,
    pub chunk_count: u64,
    pub link_count_approx: u64,
    pub fact_count: u64,
    pub withdrawal_count: u64,
    pub fact_purge_count: u64,
    pub acl_policy_count: usize,
    pub acl_grant_count: usize,
    pub bm25_segments: usize,
    pub fp16_vectors: u32,
    pub v2_only_features_dropped: V2OnlyFeatureAudit,
    pub files_sha256: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DowngradeStoreReceipt {
    pub ok: bool,
    pub source_dir: String,
    pub out_dir: String,
    pub source_format_version: u32,
    pub target_format_version: u32,
    pub drained_through_lsn: u64,
    pub live_pages: u64,
    pub deleted_pages: u64,
    pub purged_pages: u64,
    pub slot_count: u32,
    pub chunk_count: u64,
    pub link_count_approx: u64,
    pub fact_count: u64,
    pub withdrawal_count: u64,
    pub fact_purge_count: u64,
    pub acl_policy_count: usize,
    pub acl_grant_count: usize,
    pub wal_segments_removed: u64,
    pub v2_only_features_dropped: V2OnlyFeatureAudit,
    pub stale_staging_cleaned: usize,
    pub fsync_ledger: FsyncLedger,
    pub rpo_zero_verified: bool,
    pub v2_reader_rejects_v1_output: bool,
    pub total_downgrade_ms: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct V1VerifyReport {
    pub ok: bool,
    pub format_version: u32,
    pub segment_manifest_version: u32,
    pub drained_through_lsn: u64,
    pub wal_present: bool,
    pub live_pages: u64,
    pub deleted_pages: u64,
    pub purged_pages: u64,
    pub slot_count: u32,
    pub link_count_approx: u64,
    pub fact_count: u64,
    pub withdrawal_count: u64,
    pub fact_purge_count: u64,
    pub acl_policy_count: usize,
    pub acl_grant_count: usize,
    pub bm25_segments: usize,
    pub fp16_vectors: u32,
    pub manifest_files_verified: usize,
}

struct StagingCleanupGuard {
    path: Option<PathBuf>,
}

impl StagingCleanupGuard {
    fn new(path: PathBuf) -> Self {
        Self { path: Some(path) }
    }

    fn disarm(&mut self) {
        self.path = None;
    }
}

impl Drop for StagingCleanupGuard {
    fn drop(&mut self) {
        if let Some(p) = self.path.take() {
            let _ = std::fs::remove_dir_all(&p);
        }
    }
}

fn read_os_random(buf: &mut [u8]) -> io::Result<()> {
    let mut f = File::open("/dev/urandom")?;
    f.read_exact(buf)
}

fn encode_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn sha256_file(path: &Path) -> io::Result<String> {
    let mut f = File::open(path)?;
    let mut h = Sha256::new();
    let mut buf = [0_u8; 65_536];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(encode_hex(&h.finalize()))
}

fn maybe_trigger_downgrade_failpoint(stage: &str) {
    if let Ok(target) = std::env::var("GBRAIN_DOWNGRADE_FAILPOINT")
        && target == stage
    {
        let mut out = io::stdout().lock();
        let _ = writeln!(out, "DOWNGRADE_FAILPOINT_READY:{stage}");
        let _ = out.flush();
        loop {
            std::thread::sleep(Duration::from_secs(60));
        }
    }
}

fn cleanup_stale_downgrade_staging_dirs(parent: &Path, target_name: &str) -> io::Result<usize> {
    let prefix = format!("{target_name}.downgrade-staging.");
    let mut cleaned = 0_usize;
    if !parent.exists() {
        return Ok(0);
    }
    for entry in std::fs::read_dir(parent)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.starts_with(&prefix) {
            continue;
        }
        let rest = &name[prefix.len()..];
        let pid_opt = rest.split('.').next().and_then(|s| s.parse::<u32>().ok());
        let is_alive = pid_opt.is_some_and(|pid| {
            if pid == std::process::id() {
                return true;
            }
            let Some(p) = i32::try_from(pid).ok().and_then(rustix::process::Pid::from_raw) else {
                return false;
            };
            matches!(
                rustix::process::test_kill_process(p),
                Ok(()) | Err(rustix::io::Errno::PERM)
            )
        });
        if !is_alive {
            let p = entry.path();
            if p.is_dir() {
                let _ = std::fs::remove_dir_all(&p);
                cleaned += 1;
            }
        }
    }
    if cleaned > 0 {
        sync_dir_strict(parent)?;
    }
    Ok(cleaned)
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> io::Result<()> {
    std::fs::create_dir_all(dst)?;
    let mut entries: Vec<std::fs::DirEntry> = std::fs::read_dir(src)?
        .collect::<io::Result<Vec<_>>>()?;
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str.ends_with(".tmp") || name_str.contains(".tmp.") || name_str.ends_with(".sock") || name_str == "store.lock" {
            continue;
        }
        let sp = entry.path();
        let dp = dst.join(&name);
        let ft = entry.file_type()?;
        if ft.is_dir() {
            copy_dir_recursive(&sp, &dp)?;
        } else if ft.is_file() {
            std::fs::copy(&sp, &dp)?;
        }
    }
    Ok(())
}

fn collect_relative_files(root: &Path) -> io::Result<Vec<(String, PathBuf)>> {
    let mut out = Vec::new();
    fn walk(base: &Path, cur: &Path, out: &mut Vec<(String, PathBuf)>) -> io::Result<()> {
        for entry in std::fs::read_dir(cur)? {
            let entry = entry?;
            let p = entry.path();
            let ft = entry.file_type()?;
            if ft.is_dir() {
                walk(base, &p, out)?;
            } else if ft.is_file() {
                let rel = p
                    .strip_prefix(base)
                    .map_err(|e| io::Error::other(e.to_string()))?;
                out.push((rel.to_string_lossy().replace('\\', "/"), p));
            }
        }
        Ok(())
    }
    walk(root, root, &mut out)?;
    out.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(out)
}

fn collect_supersedes_edges(
    engine: &IntegratedEngine,
    snap: &ConsistentSnapshot,
) -> io::Result<Vec<(u32, u32)>> {
    let mut out = Vec::new();
    let slots = engine.meta.slot_count();
    for slot in 0..slots {
        for edge in engine.csr.outlinks(slot, Some(LinkKind::Supersedes), snap)? {
            out.push((slot, edge.neighbor));
        }
    }
    Ok(out)
}

/// Atomically downgrades a `stage1-integrated` flat-file v2 store (`STORE_FORMAT_VERSION = 2`) into a clean `stage1-integrated` flat-file v1 store (`STORE_FORMAT_VERSION_V1 = 1`).
///
/// Guarantees:
/// - Source `db_dir` is never modified.
/// - Refuses overwriting an existing `out_dir`.
/// - Fails closed on invalid/unsupported source format versions or unsupported v2-only features
///   (unless `opts.allow_drop_v2_only` is explicitly set).
/// - Stages into a sibling directory, runs `sync_file_strict` on EVERY written file and
///   `sync_dir_strict` on EVERY subdirectory and staging root BEFORE atomic `rename(2)`,
///   and calls `sync_dir_strict` on the target parent directory AFTER `rename(2)`.
pub fn downgrade_store_to_v1(
    db_dir: &Path,
    out_dir: &Path,
    opts: &DowngradeOptions,
) -> io::Result<DowngradeStoreReceipt> {
    let t_total = Instant::now();
    if !db_dir.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            format!("source v2 db directory not found: {}", db_dir.display()),
        ));
    }
    if out_dir.exists() {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            format!(
                "refusing to overwrite existing target v1 directory: {}",
                out_dir.display()
            ),
        ));
    }
    let canon_db = std::fs::canonicalize(db_dir)?;
    let canon_out_check = {
        let mut cur = out_dir.to_path_buf();
        let mut suffix: Vec<std::ffi::OsString> = Vec::new();
        while !cur.exists() {
            if let Some(name) = cur.file_name() {
                suffix.push(name.to_os_string());
                match cur.parent() {
                    Some(p) if !p.as_os_str().is_empty() => cur = p.to_path_buf(),
                    _ => {
                        cur = PathBuf::from(".");
                        break;
                    }
                }
            } else {
                cur = PathBuf::from(".");
                break;
            }
        }
        let mut resolved = std::fs::canonicalize(&cur)?;
        for seg in suffix.into_iter().rev() {
            resolved.push(seg);
        }
        resolved
    };
    if out_dir == db_dir || canon_out_check == canon_db || canon_out_check.starts_with(&canon_db) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "target --out directory must be distinct from and outside source --db directory",
        ));
    }

    // Hold exclusive `store.lock` across format validation, v2-only audit, and copy_dir_recursive
    // so no concurrent writer can mutate `db_dir` between audit and snapshot copy!
    let src_lock_file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(db_dir.join("store.lock"))?;
    rustix::fs::flock(&src_lock_file, rustix::fs::FlockOperation::NonBlockingLockExclusive)
        .map_err(|e| {
            io::Error::new(
                io::ErrorKind::WouldBlock,
                format!(
                    "store_lock_busy ({}): cannot downgrade while active writer holds lock ({e})",
                    db_dir.display()
                ),
            )
        })?;

    // 1. Validate format.meta strictly as STORE_FORMAT_VERSION = 2 (fail-closed on v1 or >2!)
    let fmt_raw = std::fs::read(db_dir.join("format.meta")).map_err(|e| {
        io::Error::new(
            e.kind(),
            format!("missing or unreadable source format.meta: {e}"),
        )
    })?;
    let v2_meta = StoreFormatV2Meta::decode(&fmt_raw)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
    if v2_meta.format_version != STORE_FORMAT_VERSION {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!(
                "unsupported_format_version: found v{}, expected v{STORE_FORMAT_VERSION}",
                v2_meta.format_version
            ),
        ));
    }

    // 2. Open source strictly read-only to inspect v2-only features BEFORE creating staging!
    let mut ro_cfg = EngineOpenConfig::default();
    ro_cfg.wal.read_only = true;
    let src_eng = IntegratedEngine::open_or_create(db_dir, ro_cfg)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
    let src_snap = src_eng.snapshot();
    let supersedes_pairs = collect_supersedes_edges(&src_eng, &src_snap)?;
    let has_v355_state = src_eng.v355.has_any_state()
        || db_dir.join("v355_state.json").exists()
        || db_dir.join("v355_checkpointed").exists();
    let wal_other_v2_ops = src_eng
        .wal
        .tail_ops_since(Lsn::ZERO)
        .iter()
        .filter(|(_, op)| {
            matches!(
                op,
                WalOp::AddSupersedesEdge { .. } | WalOp::RecordCompletenessCheckpoint { .. }
            )
        })
        .count();
    let wal_assert_ops = src_eng
        .wal
        .tail_ops_since(Lsn::ZERO)
        .iter()
        .filter(|(_, op)| matches!(op, WalOp::AssertStructuredFact { .. }))
        .count();
    let structured_assertion_ops = wal_other_v2_ops
        .saturating_add(wal_assert_ops.max(src_eng.facts.structured_assertion_count()));

    let v2_audit = V2OnlyFeatureAudit {
        supersedes_edges: supersedes_pairs.len(),
        has_v355_state,
        structured_assertion_ops,
    };
    if (v2_audit.supersedes_edges > 0
        || v2_audit.has_v355_state
        || v2_audit.structured_assertion_ops > 0)
        && !opts.allow_drop_v2_only
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!(
                "unsupported_v2_only_state: store contains v2-only records that cannot be represented in format v1 (supersedes_edges={}, has_v355_state={}, structured_assertion_ops={}); refusing lossy downgrade (pass --allow-drop-v2-only to opt in)",
                v2_audit.supersedes_edges,
                v2_audit.has_v355_state,
                v2_audit.structured_assertion_ops
            ),
        ));
    }
    drop(src_eng);

    // 3. Prepare sibling staging directory & clean dead-PID stale staging dirs
    let out_parent = out_dir.parent().unwrap_or_else(|| Path::new("."));
    std::fs::create_dir_all(out_parent)?;
    let out_name = out_dir
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "invalid target --out dir name"))?;
    let stale_staging_cleaned = cleanup_stale_downgrade_staging_dirs(out_parent, out_name)?;

    let mut stage_rand = [0_u8; 8];
    read_os_random(&mut stage_rand)?;
    let staging_dir = out_parent.join(format!(
        "{out_name}.downgrade-staging.{}.{}",
        std::process::id(),
        encode_hex(&stage_rand)
    ));
    std::fs::create_dir_all(&staging_dir)?;
    let mut guard = StagingCleanupGuard::new(staging_dir.clone());

    // 4. Copy source v2 store cleanly into staging (source remains untouched under exclusive lock)
    copy_dir_recursive(db_dir, &staging_dir)?;
    let _ = rustix::fs::flock(&src_lock_file, rustix::fs::FlockOperation::Unlock);
    drop(src_lock_file);
    maybe_trigger_downgrade_failpoint("mid_stage");

    // 5. Open staged copy, drain 100% of WAL ops & materialize single-segment v1 state
    let staged_eng = IntegratedEngine::open_or_create(&staging_dir, EngineOpenConfig::default())
        .map_err(|e| io::Error::other(e.to_string()))?;
    if opts.allow_drop_v2_only && !supersedes_pairs.is_empty() {
        let remove_deltas: Vec<PackedEdgeDelta> = supersedes_pairs
            .iter()
            .map(|&(src_slot, dst_slot)| PackedEdgeDelta {
                src_slot,
                dst_slot,
                kind: LinkKind::Supersedes,
                op: EdgeDeltaOp::Remove,
            })
            .collect();
        staged_eng
            .mutate_edges_packed(remove_deltas, None)
            .map_err(|e| io::Error::other(e.to_string()))?;
    }
    let (_mgen, _cp_lsn) = staged_eng
        .compact_and_checkpoint(true)
        .map_err(|e| io::Error::other(e.to_string()))?;
    let _ = staged_eng
        .csr
        .compact_contraction(staged_eng.meta.slot_count())?;

    let drained_through_lsn = staged_eng.snapshot().durable_lsn.get();
    let (live_pages, deleted_pages, purged_pages, _purged_slots) =
        staged_eng.meta.count_page_states()?;
    let slot_count = staged_eng.meta.slot_count();
    let (fact_count, withdrawal_count, fact_purge_count) = staged_eng.facts.counts();
    let (acl_policy_count, acl_grant_count) = staged_eng.acl.counts();
    let link_count_approx = staged_eng.csr.live_edge_count_approx();
    let fp16_vectors = staged_eng.vector.fp16.num_vectors();
    let bm25_segments = staged_eng.bm25.segment_count();
    let chunk_count = u64::from(fp16_vectors)
        .max(staged_eng.bm25.l0_chunk_count() as u64)
        .max(live_pages);
    drop(staged_eng);

    // 6. Remove v2 WAL segments & (if opted-in) v2-only v355 state files from staging
    let wal_dir = staging_dir.join("wal");
    let mut wal_segments_removed = 0_u64;
    if wal_dir.is_dir() {
        for ent in std::fs::read_dir(&wal_dir)? {
            let ent = ent?;
            if ent.file_type()?.is_file() {
                wal_segments_removed += 1;
            }
        }
        std::fs::remove_dir_all(&wal_dir)?;
    }
    if opts.allow_drop_v2_only {
        for v2_only in ["v355_state.json", "v355_checkpointed"] {
            let p = staging_dir.join(v2_only);
            if p.exists() {
                let _ = std::fs::remove_file(&p);
            }
        }
    }

    // 7. Write authoritative v1 format.meta (STORE_FORMAT_VERSION_V1 = 1 + CRC32C)
    let downgraded_at_us = now_us();
    let v1_meta = StoreFormatV1Meta {
        format_version: STORE_FORMAT_VERSION_V1,
        segment_manifest_version: SEGMENT_MANIFEST_VERSION_V1,
        store_uuid: v2_meta.store_uuid,
        downgraded_at_us,
        drained_through_lsn,
    };
    {
        let mut f = File::create(staging_dir.join("format.meta"))?;
        f.write_all(&v1_meta.encode())?;
    }

    // 8. Compute deterministic file checksums and write v1_manifest.json
    let rel_files = collect_relative_files(&staging_dir)?;
    let mut files_sha256 = BTreeMap::new();
    for (rel, abs) in &rel_files {
        if rel == "v1_manifest.json" {
            continue;
        }
        files_sha256.insert(rel.clone(), sha256_file(abs)?);
    }
    let manifest = V1StoreManifest {
        schema: "gbrain-stage1/store-format-v1-manifest/v1".to_string(),
        format_version: STORE_FORMAT_VERSION_V1,
        segment_manifest_version: SEGMENT_MANIFEST_VERSION_V1,
        drained_through_lsn,
        downgraded_at_us,
        live_pages,
        deleted_pages,
        purged_pages,
        slot_count,
        chunk_count,
        link_count_approx,
        fact_count,
        withdrawal_count,
        fact_purge_count,
        acl_policy_count,
        acl_grant_count,
        bm25_segments,
        fp16_vectors,
        v2_only_features_dropped: v2_audit.clone(),
        files_sha256,
    };
    {
        let mut mf = File::create(staging_dir.join("v1_manifest.json"))?;
        let raw = serde_json::to_vec_pretty(&manifest)
            .map_err(|e| io::Error::other(e.to_string()))?;
        mf.write_all(&raw)?;
    }

    // 9. Verify v1 staged output & confirm v2 reader fails closed STRICTLY BEFORE atomic rename
    //    so any verification failure cleans up staging_dir without ever publishing a corrupt out_dir!
    let v2_reader_rejects_v1_output = matches!(
        StoreFormatV2Meta::decode(&std::fs::read(staging_dir.join("format.meta"))?),
        Err(ContractError::UnsupportedVersion {
            found: STORE_FORMAT_VERSION_V1,
            expected: STORE_FORMAT_VERSION
        })
    );
    if !v2_reader_rejects_v1_output {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "v2 format fence did not reject downgraded v1 format.meta",
        ));
    }

    let rpo_zero_verified = if opts.verify_after_downgrade {
        let rep = verify_v1_store(&staging_dir)?;
        if !rep.ok
            || rep.format_version != STORE_FORMAT_VERSION_V1
            || rep.wal_present
            || rep.live_pages != live_pages
            || rep.deleted_pages != deleted_pages
            || rep.purged_pages != purged_pages
            || rep.fact_count != fact_count
            || rep.withdrawal_count != withdrawal_count
            || rep.fact_purge_count != fact_purge_count
            || rep.acl_policy_count != acl_policy_count
            || rep.acl_grant_count != acl_grant_count
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("pre-publish v1 verification mismatch: {rep:?}"),
            ));
        }
        true
    } else {
        false
    };

    // 10. Strict Durability Barrier: fsync EVERY file + EVERY subdir + staging root BEFORE rename(2),
    //     then atomic rename(2) staging -> out_dir, then fsync target parent dir AFTER rename(2)!
    let t_fsync = Instant::now();
    let (files_fsynced, dirs_fsynced) = fsync_tree_strict(&staging_dir)?;
    maybe_trigger_downgrade_failpoint("pre_rename");
    std::fs::rename(&staging_dir, out_dir)?;
    guard.disarm();
    sync_dir_strict(out_parent)?;
    let fsync_phase_ms = t_fsync.elapsed().as_secs_f64() * 1000.0;

    Ok(DowngradeStoreReceipt {
        ok: true,
        source_dir: db_dir.display().to_string(),
        out_dir: out_dir.display().to_string(),
        source_format_version: STORE_FORMAT_VERSION,
        target_format_version: STORE_FORMAT_VERSION_V1,
        drained_through_lsn,
        live_pages,
        deleted_pages,
        purged_pages,
        slot_count,
        chunk_count,
        link_count_approx,
        fact_count,
        withdrawal_count,
        fact_purge_count,
        acl_policy_count,
        acl_grant_count,
        wal_segments_removed,
        v2_only_features_dropped: v2_audit,
        stale_staging_cleaned,
        fsync_ledger: FsyncLedger {
            files_fsynced,
            dirs_fsynced,
            staging_dir_fsynced: true,
            parent_dir_fsynced: true,
            all_pre_rename_fsyncs_completed: true,
            fsync_phase_ms,
        },
        rpo_zero_verified,
        v2_reader_rejects_v1_output,
        total_downgrade_ms: t_total.elapsed().as_secs_f64() * 1000.0,
    })
}

/// Pure-safe v1 store reader/verifier that FAILS CLOSED on v2 or >2 format versions
/// and validates integrity of all materialized v1 subsystems cleanly.
pub fn verify_v1_store(v1_dir: &Path) -> io::Result<V1VerifyReport> {
    if !v1_dir.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            format!("v1 store directory not found: {}", v1_dir.display()),
        ));
    }
    let fmt_raw = std::fs::read(v1_dir.join("format.meta")).map_err(|e| {
        io::Error::new(
            e.kind(),
            format!("missing or unreadable v1 format.meta: {e}"),
        )
    })?;
    let v1_meta = StoreFormatV1Meta::decode(&fmt_raw)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;

    let wal_present = v1_dir.join("wal").exists();
    if wal_present {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "v1 store unexpectedly contains v2 wal/ directory",
        ));
    }

    let mf_path = v1_dir.join("v1_manifest.json");
    let mf_meta = std::fs::symlink_metadata(&mf_path).map_err(|e| {
        io::Error::new(
            e.kind(),
            format!("missing or unreadable v1_manifest.json: {e}"),
        )
    })?;
    if mf_meta.file_type().is_symlink() || !mf_meta.file_type().is_file() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "refusing symlink or non-regular v1_manifest.json",
        ));
    }
    let mf: V1StoreManifest = serde_json::from_slice(&std::fs::read(&mf_path)?)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, format!("corrupt v1_manifest.json: {e}")))?;
    if mf.format_version != STORE_FORMAT_VERSION_V1 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("unsupported v1_manifest format_version: {}", mf.format_version),
        ));
    }
    if mf.segment_manifest_version != v1_meta.segment_manifest_version
        || mf.drained_through_lsn != v1_meta.drained_through_lsn
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!(
                "v1_manifest header mismatch vs format.meta (lsn {} vs {})",
                mf.drained_through_lsn, v1_meta.drained_through_lsn
            ),
        ));
    }
    if mf.files_sha256.is_empty() || !mf.files_sha256.contains_key("format.meta") {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "v1_manifest.json files_sha256 is empty or omits format.meta",
        ));
    }

    // Verify EVERY regular file inside v1_dir (excluding v1_manifest.json) is covered by files_sha256
    // and reject any symlinks anywhere inside v1_dir.
    let mut disk_files = std::collections::BTreeSet::new();
    let mut stack = vec![v1_dir.to_path_buf()];
    while let Some(cur) = stack.pop() {
        for ent in std::fs::read_dir(&cur)? {
            let ent = ent?;
            let p = ent.path();
            let sm = std::fs::symlink_metadata(&p)?;
            if sm.file_type().is_symlink() {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    format!("refusing symlink inside v1 store: {}", p.display()),
                ));
            }
            if sm.file_type().is_dir() {
                stack.push(p);
            } else if sm.file_type().is_file() {
                let rel = p
                    .strip_prefix(v1_dir)
                    .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?
                    .to_string_lossy()
                    .replace('\\', "/");
                if rel != "v1_manifest.json" {
                    disk_files.insert(rel);
                }
            }
        }
    }

    let mut manifest_files_verified = 0_usize;
    let mut covered_files = std::collections::BTreeSet::new();
    for (rel, expected_sha) in &mf.files_sha256 {
        let clean_rel = crate::backup::validate_rel_path(rel)?;
        let clean_str = clean_rel.to_string_lossy().replace('\\', "/");
        let full_path = v1_dir.join(&clean_rel);
        let sym_meta = std::fs::symlink_metadata(&full_path)?;
        if sym_meta.file_type().is_symlink() || !sym_meta.file_type().is_file() {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!("refusing non-regular or symlink file in v1_manifest.json: {rel:?}"),
            ));
        }
        let actual_sha = sha256_file(&full_path)?;
        if &actual_sha != expected_sha {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("v1 file checksum mismatch on {rel}"),
            ));
        }
        covered_files.insert(clean_str);
        manifest_files_verified += 1;
    }
    for disk_rel in &disk_files {
        if !covered_files.contains(disk_rel) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("uncovered file in v1 store missing from v1_manifest.json: {disk_rel}"),
            ));
        }
    }

    let meta = DemandMetaStore::open_or_empty(v1_dir)?;
    let _roaring = DemandRoaringIndex::open_or_empty(v1_dir)?;
    let acl = Policy5AclCache::open_or_empty(v1_dir)?;
    let csr = PackedCsrGraph::open_or_empty(v1_dir)?;
    let facts = FactStore::open_or_empty(v1_dir)?;
    let bm25 = TieredBm25Engine::open_or_empty(v1_dir)?;
    let vector = VectorEngine::open_or_empty(v1_dir, 8, 8)?;

    let (live_pages, deleted_pages, purged_pages, _) = meta.count_page_states()?;
    let (fact_count, withdrawal_count, fact_purge_count) = facts.counts();
    let (acl_policy_count, acl_grant_count) = acl.counts();
    let slot_count = meta.slot_count();
    let bm25_segments = bm25.segment_count();
    let fp16_vectors = vector.fp16.num_vectors();

    if live_pages != mf.live_pages
        || deleted_pages != mf.deleted_pages
        || purged_pages != mf.purged_pages
        || slot_count != mf.slot_count
        || fact_count != mf.fact_count
        || withdrawal_count != mf.withdrawal_count
        || fact_purge_count != mf.fact_purge_count
        || acl_policy_count != mf.acl_policy_count
        || acl_grant_count != mf.acl_grant_count
        || bm25_segments != mf.bm25_segments
        || fp16_vectors != mf.fp16_vectors
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!(
                "v1 store count mismatch vs v1_manifest.json (live {live_pages}/{}, slots {slot_count}/{}, facts {fact_count}/{}, acl {acl_policy_count}/{}, bm25 {bm25_segments}/{}, vec {fp16_vectors}/{})",
                mf.live_pages, mf.slot_count, mf.fact_count, mf.acl_policy_count, mf.bm25_segments, mf.fp16_vectors
            ),
        ));
    }

    Ok(V1VerifyReport {
        ok: true,
        format_version: v1_meta.format_version,
        segment_manifest_version: v1_meta.segment_manifest_version,
        drained_through_lsn: v1_meta.drained_through_lsn,
        wal_present,
        live_pages,
        deleted_pages,
        purged_pages,
        slot_count: meta.slot_count(),
        link_count_approx: csr.live_edge_count_approx(),
        fact_count,
        withdrawal_count,
        fact_purge_count,
        acl_policy_count,
        acl_grant_count,
        bm25_segments: bm25.segment_count(),
        fp16_vectors: vector.fp16.num_vectors(),
        manifest_files_verified,
    })
}
