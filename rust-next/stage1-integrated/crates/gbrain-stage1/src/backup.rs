#![forbid(unsafe_code)]

use crate::engine::{EngineOpenConfig, IntegratedEngine, now_us};
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{ChaCha20Poly1305, Key, Nonce};
use gbrain_bm25::{Bm25ChunkInput, TieredBm25Engine};
use gbrain_contract::Lsn;
use gbrain_meta_graph::{
    DemandMetaStore, DemandRoaringIndex, EMB_NULL, EMB_QUARANTINED, EMB_READY, FLAG_DELETED,
    FLAG_PURGED, PackedCsrGraph, PageChunkRange, Policy5AclCache, RoaringBuildInput,
};
use gbrain_vector::VectorEngine;
use hkdf::Hkdf;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};
use zeroize::Zeroizing;

pub const BACKUP_MAGIC: &[u8; 8] = b"GBBK0001";
pub const BACKUP_FORMAT_VERSION: u32 = 1;
pub const BACKUP_HEADER_BYTES: usize = 104;
pub const DEFAULT_BACKUP_CHUNK_SIZE: u32 = 1_048_576; // 1 MiB
const AEAD_TAG_BYTES: usize = 16;

/// 256-bit master encryption key automatically zeroized on drop.
#[derive(Clone)]
pub struct BackupKey {
    bytes: Zeroizing<[u8; 32]>,
}

impl BackupKey {
    pub fn from_bytes(raw: [u8; 32]) -> Self {
        Self {
            bytes: Zeroizing::new(raw),
        }
    }

    pub fn from_hex(hex_str: &str) -> io::Result<Self> {
        let s = hex_str.trim();
        if s.len() != 64 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "backup key hex must be exactly 64 hex characters (32 bytes)",
            ));
        }
        let mut out = [0_u8; 32];
        for i in 0..32 {
            out[i] = u8::from_str_radix(&s[i * 2..i * 2 + 2], 16).map_err(|_| {
                io::Error::new(io::ErrorKind::InvalidInput, "invalid hex character in backup key")
            })?;
        }
        Ok(Self::from_bytes(out))
    }

    pub fn from_file(path: &Path) -> io::Result<Self> {
        let raw = Zeroizing::new(std::fs::read(path)?);
        if raw.len() == 32 {
            let mut arr = [0_u8; 32];
            arr.copy_from_slice(&raw);
            return Ok(Self::from_bytes(arr));
        }
        let s = std::str::from_utf8(&raw).map_err(|_| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "backup key file must contain 32 raw bytes or 64 hex characters",
            )
        })?;
        Self::from_hex(s)
    }

    pub fn generate_random() -> io::Result<Self> {
        let mut arr = [0_u8; 32];
        read_os_random(&mut arr)?;
        Ok(Self::from_bytes(arr))
    }

    pub fn as_bytes(&self) -> &[u8; 32] {
        &self.bytes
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

fn sync_file_strict_full(f: &File) -> io::Result<()> {
    #[cfg(target_os = "macos")]
    {
        rustix::fs::fcntl_fullfsync(f)
            .map_err(|e| io::Error::from_raw_os_error(e.raw_os_error()))
    }
    #[cfg(not(target_os = "macos"))]
    {
        f.sync_all()
    }
}

/// Strict directory sync using `rustix::fs::fcntl_fullfsync` on macOS and `fsync(2)` on Linux.
pub fn sync_dir_strict(dir: &Path) -> io::Result<()> {
    gbrain_wal::fs::sync_dir_strict(dir)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FileRole {
    Authoritative,
    DerivedIndex,
}

/// Classifies every store path into Authoritative vs disposable DerivedIndex.
pub fn classify_store_file(rel_path: &str) -> FileRole {
    if rel_path.starts_with("bm25/")
        || (rel_path.starts_with("csr_rev_off") && rel_path.ends_with(".bin"))
        || (rel_path.starts_with("csr_rev_edges") && rel_path.ends_with(".bin"))
        || matches!(
            rel_path,
            "roaring_idx.bin"
                | "roaring_deltas.bin"
                | "page_chunks.bin"
                | "slug_hash.bin"
                | "ivfpq_index.bin"
        )
    {
        FileRole::DerivedIndex
    } else {
        FileRole::Authoritative
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupFileEntry {
    pub segment_idx: u32,
    pub rel_path: String,
    pub role: FileRole,
    pub plaintext_bytes: u64,
    pub ciphertext_bytes: u64,
    pub chunk_count: u32,
    pub plaintext_sha256: String,
    pub ciphertext_sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupManifest {
    pub format_version: u32,
    pub store_format_version: u32,
    pub backup_durable_lsn: u64,
    pub checkpoint_lsn: u64,
    pub policy_epoch: u64,
    pub caller_grant_epoch: u64,
    pub created_utc_us: i64,
    pub authoritative_only: bool,
    pub live_pages: u64,
    pub deleted_pages: u64,
    pub purged_pages: u64,
    pub slot_count: u32,
    pub chunk_count: u64,
    pub fact_count: u64,
    pub withdrawal_count: u64,
    pub fact_purge_count: u64,
    pub purge_watermark_lsn: u64,
    pub purged_slots: Vec<u32>,
    pub link_count_approx: u64,
    pub acl_policy_count: usize,
    pub acl_grant_count: usize,
    pub files: Vec<BackupFileEntry>,
}

#[derive(Debug, Clone, Default)]
pub struct BackupOptions {
    pub authoritative_only: bool,
    pub chunk_size: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupReceipt {
    pub backup_dir: String,
    pub backup_durable_lsn: u64,
    pub checkpoint_lsn: u64,
    pub authoritative_only: bool,
    pub segment_count: usize,
    pub authoritative_segments: usize,
    pub derived_segments: usize,
    pub total_plaintext_bytes: u64,
    pub total_archive_bytes: u64,
    pub live_pages: u64,
    pub deleted_pages: u64,
    pub purged_pages: u64,
    pub fact_count: u64,
    pub withdrawal_count: u64,
    pub link_count_approx: u64,
    pub manifest_ciphertext_sha256: String,
    pub elapsed_ms: f64,
}

#[derive(Debug, Clone)]
pub struct RestoreOptions {
    pub rebuild_indexes: bool,
    pub verify_after_restore: bool,
}

impl Default for RestoreOptions {
    fn default() -> Self {
        Self {
            rebuild_indexes: false,
            verify_after_restore: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FsyncLedger {
    pub files_fsynced: usize,
    pub dirs_fsynced: usize,
    pub staging_dir_fsynced: bool,
    pub parent_dir_fsynced: bool,
    pub all_pre_rename_fsyncs_completed: bool,
    pub fsync_phase_ms: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RestoreReceipt {
    pub target_dir: String,
    pub backup_durable_lsn: u64,
    pub restored_durable_lsn: u64,
    pub rebuild_indexes: bool,
    pub files_restored: usize,
    pub derived_segments_skipped: usize,
    pub derived_ivfpq_vectors_rebuilt: usize,
    pub derived_csr_edges_rebuilt: u64,
    pub derived_bm25_chunks_rebuilt: usize,
    pub stale_staging_cleaned: usize,
    pub total_plaintext_bytes_restored: u64,
    pub decrypt_write_ms: f64,
    pub index_rebuild_ms: f64,
    pub open_verify_ms: f64,
    pub total_restore_ms: f64,
    pub process_peak_rss_mib: f64,
    pub fsync_ledger: FsyncLedger,
    pub rpo_zero_verified: bool,
}

fn read_process_peak_rss_mib() -> f64 {
    if let Ok(s) = std::fs::read_to_string("/proc/self/status") {
        for line in s.lines() {
            if let Some(rest) = line.strip_prefix("VmHWM:")
                && let Some(kb_str) = rest.split_whitespace().next()
                && let Ok(kb) = kb_str.parse::<f64>()
            {
                return kb / 1024.0;
            }
        }
    }
    0.0
}

struct ParsedHeader {
    raw: [u8; BACKUP_HEADER_BYTES],
    chunk_size: u32,
    segment_count: u32,
    kdf_salt: [u8; 32],
    base_nonce: [u8; 12],
    manifest_ct_len: u64,
    manifest_ct_sha256: [u8; 32],
}

impl ParsedHeader {
    fn encode(
        chunk_size: u32,
        segment_count: u32,
        kdf_salt: &[u8; 32],
        base_nonce: &[u8; 12],
        manifest_ct_len: u64,
        manifest_ct_sha256: &[u8; 32],
    ) -> [u8; BACKUP_HEADER_BYTES] {
        let mut h = [0_u8; BACKUP_HEADER_BYTES];
        h[0..8].copy_from_slice(BACKUP_MAGIC);
        h[8..12].copy_from_slice(&BACKUP_FORMAT_VERSION.to_le_bytes());
        h[12..16].copy_from_slice(&chunk_size.to_le_bytes());
        h[16..20].copy_from_slice(&segment_count.to_le_bytes());
        h[20..52].copy_from_slice(kdf_salt);
        h[52..64].copy_from_slice(base_nonce);
        h[64..72].copy_from_slice(&manifest_ct_len.to_le_bytes());
        h[72..104].copy_from_slice(manifest_ct_sha256);
        h
    }

    fn decode(raw_slice: &[u8]) -> io::Result<Self> {
        if raw_slice.len() != BACKUP_HEADER_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!(
                    "truncated or invalid backup.header: expected {BACKUP_HEADER_BYTES} bytes, got {}",
                    raw_slice.len()
                ),
            ));
        }
        let mut raw = [0_u8; BACKUP_HEADER_BYTES];
        raw.copy_from_slice(raw_slice);
        if &raw[0..8] != BACKUP_MAGIC {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid backup.header magic",
            ));
        }
        let version = u32::from_le_bytes(raw[8..12].try_into().unwrap());
        if version != BACKUP_FORMAT_VERSION {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("unsupported backup format version: {version}"),
            ));
        }
        let chunk_size = u32::from_le_bytes(raw[12..16].try_into().unwrap());
        if !(4096..=16 * 1024 * 1024).contains(&chunk_size) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("invalid backup chunk_size: {chunk_size}"),
            ));
        }
        let segment_count = u32::from_le_bytes(raw[16..20].try_into().unwrap());
        let mut kdf_salt = [0_u8; 32];
        kdf_salt.copy_from_slice(&raw[20..52]);
        let mut base_nonce = [0_u8; 12];
        base_nonce.copy_from_slice(&raw[52..64]);
        let manifest_ct_len = u64::from_le_bytes(raw[64..72].try_into().unwrap());
        let mut manifest_ct_sha256 = [0_u8; 32];
        manifest_ct_sha256.copy_from_slice(&raw[72..104]);
        Ok(Self {
            raw,
            chunk_size,
            segment_count,
            kdf_salt,
            base_nonce,
            manifest_ct_len,
            manifest_ct_sha256,
        })
    }
}

fn derive_subkey(key: &BackupKey, salt: &[u8; 32], info: &[u8]) -> io::Result<Zeroizing<[u8; 32]>> {
    let hk = Hkdf::<Sha256>::new(Some(salt), key.as_bytes());
    let mut okm = Zeroizing::new([0_u8; 32]);
    hk.expand(info, okm.as_mut())
        .map_err(|_| io::Error::other("hkdf expand failed"))?;
    Ok(okm)
}

fn manifest_nonce(base_nonce: &[u8; 12]) -> [u8; 12] {
    let mut n = *base_nonce;
    n[0] ^= 0xFF;
    n
}

fn segment_chunk_nonce(base_nonce: &[u8; 12], seg_idx: u32, chunk_idx: u32) -> [u8; 12] {
    let mut n = *base_nonce;
    let s = seg_idx.to_le_bytes();
    let c = u64::from(chunk_idx).to_le_bytes();
    for i in 0..4 {
        n[i] ^= s[i];
    }
    for i in 0..8 {
        n[4 + i] ^= c[i];
    }
    n
}

fn build_chunk_aad(
    header_prefix_64: &[u8; 64],
    seg_idx: u32,
    chunk_idx: u32,
    total_chunks: u32,
    is_last: bool,
    rel_path: &str,
) -> Vec<u8> {
    let mut aad = Vec::with_capacity(64 + 13 + rel_path.len());
    aad.extend_from_slice(header_prefix_64);
    aad.extend_from_slice(&seg_idx.to_le_bytes());
    aad.extend_from_slice(&chunk_idx.to_le_bytes());
    aad.extend_from_slice(&total_chunks.to_le_bytes());
    aad.push(u8::from(is_last));
    aad.extend_from_slice(rel_path.as_bytes());
    aad
}

fn build_manifest_aad(header_prefix_72: &[u8; 72]) -> Vec<u8> {
    let mut aad = Vec::with_capacity(72 + 25);
    aad.extend_from_slice(header_prefix_72);
    aad.extend_from_slice(b"gbrain-backup-v1-manifest");
    aad
}

pub fn validate_rel_path(rel: &str) -> io::Result<PathBuf> {
    if rel.is_empty() || rel.contains('\0') || rel.starts_with('/') || rel.starts_with('\\') {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("invalid relative path in backup manifest: {rel:?}"),
        ));
    }
    let p = Path::new(rel);
    let mut clean = PathBuf::new();
    for comp in p.components() {
        match comp {
            Component::Normal(seg) => clean.push(seg),
            _ => {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    format!("unsafe path component in backup manifest: {rel:?}"),
                ));
            }
        }
    }
    if clean.as_os_str().is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "empty normalized path in backup manifest",
        ));
    }
    Ok(clean)
}

fn collect_store_files(root: &Path) -> io::Result<Vec<(String, PathBuf)>> {
    let mut out = Vec::new();
    fn walk(base: &Path, cur: &Path, out: &mut Vec<(String, PathBuf)>) -> io::Result<()> {
        for entry in std::fs::read_dir(cur)? {
            let entry = entry?;
            let p = entry.path();
            let ft = entry.file_type()?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.contains(".tmp") || name.ends_with(".sock") || name == "store.lock" || name.contains(".restore-staging.") {
                continue;
            }
            if ft.is_symlink() {
                continue;
            }
            if ft.is_dir() {
                walk(base, &p, out)?;
            } else if ft.is_file() {
                let rel = p
                    .strip_prefix(base)
                    .map_err(|e| io::Error::other(e.to_string()))?;
                let rel_str = rel.to_string_lossy().replace('\\', "/");
                out.push((rel_str, p));
            }
        }
        Ok(())
    }
    walk(root, root, &mut out)?;
    out.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(out)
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

fn maybe_trigger_restore_failpoint(stage: &str) {
    if let Ok(target) = std::env::var("GBRAIN_RESTORE_FAILPOINT")
        && target == stage
    {
        let mut out = io::stdout().lock();
        let _ = writeln!(out, "RESTORE_FAILPOINT_READY:{stage}");
        let _ = out.flush();
        loop {
            std::thread::sleep(Duration::from_secs(60));
        }
    }
}

pub(crate) fn fsync_tree_strict(root: &Path) -> io::Result<(usize, usize)> {
    let mut files = Vec::new();
    let mut dirs = Vec::new();
    fn walk(cur: &Path, files: &mut Vec<PathBuf>, dirs: &mut Vec<PathBuf>) -> io::Result<()> {
        for entry in std::fs::read_dir(cur)? {
            let entry = entry?;
            let p = entry.path();
            let ft = entry.file_type()?;
            if ft.is_dir() {
                walk(&p, files, dirs)?;
                dirs.push(p);
            } else if ft.is_file() {
                files.push(p);
            }
        }
        Ok(())
    }
    walk(root, &mut files, &mut dirs)?;
    files.sort();
    for fpath in &files {
        let f = File::open(fpath)?;
        sync_file_strict_full(&f)?;
    }
    for dpath in &dirs {
        sync_dir_strict(dpath)?;
    }
    sync_dir_strict(root)?;
    Ok((files.len(), dirs.len() + 1))
}

fn cleanup_stale_staging_dirs(parent: &Path, target_name: &str) -> io::Result<usize> {
    let prefix = format!("{target_name}.restore-staging.");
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

pub fn backup_store_encrypted(
    db_dir: &Path,
    out_dir: &Path,
    key: &BackupKey,
    opts: &BackupOptions,
) -> io::Result<BackupReceipt> {
    let t0 = Instant::now();
    if !db_dir.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            format!("source db directory not found: {}", db_dir.display()),
        ));
    }
    if out_dir.exists() {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            format!("backup destination already exists: {}", out_dir.display()),
        ));
    }
    let out_parent = out_dir.parent().unwrap_or_else(|| Path::new("."));
    std::fs::create_dir_all(out_parent)?;

    let engine = IntegratedEngine::open_or_create(db_dir, EngineOpenConfig::default())
        .map_err(|e| io::Error::other(e.to_string()))?;
    let (_mgen, _cp_lsn) = engine
        .compact_and_checkpoint(false)
        .map_err(|e| io::Error::other(e.to_string()))?;

    let snap = engine.snapshot();
    let fmt_meta = engine.wal.format_meta();
    let (live_pages, deleted_pages, purged_pages, purged_slots) = engine.meta.count_page_states()?;
    let (fact_count, withdrawal_count, fact_purge_count) = engine.facts.counts();
    let (acl_policy_count, acl_grant_count) = engine.acl.counts();
    let link_count_approx = engine.csr.live_edge_count_approx();
    let chunk_size = opts.chunk_size.unwrap_or(DEFAULT_BACKUP_CHUNK_SIZE);
    if !(4096..=16 * 1024 * 1024).contains(&chunk_size) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("invalid backup chunk_size {chunk_size} (must be 4096..=16777216)"),
        ));
    }

    let slot_count = engine.meta.slot_count();
    let chunk_count = u64::from(engine.vector.fp16.num_vectors())
        .max(engine.bm25.l0_chunk_count() as u64)
        .max(live_pages);

    // Hold `engine` (and its exclusive `store.lock`) across file enumeration and encryption
    // so no concurrent writer can mutate files mid-backup!
    let all_files = collect_store_files(db_dir)?;
    let selected: Vec<(String, PathBuf, FileRole)> = all_files
        .into_iter()
        .filter_map(|(rel, abs)| {
            let role = classify_store_file(&rel);
            if opts.authoritative_only && role == FileRole::DerivedIndex {
                None
            } else {
                Some((rel, abs, role))
            }
        })
        .collect();
    let mut kdf_salt = [0_u8; 32];
    let mut base_nonce = [0_u8; 12];
    let mut stage_rand = [0_u8; 8];
    read_os_random(&mut kdf_salt)?;
    read_os_random(&mut base_nonce)?;
    read_os_random(&mut stage_rand)?;

    let out_name = out_dir
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "invalid backup dir name"))?;
    let staging_dir = out_parent.join(format!(
        "{out_name}.backup-staging.{}.{}",
        std::process::id(),
        encode_hex(&stage_rand)
    ));
    std::fs::create_dir_all(&staging_dir)?;
    let mut guard = StagingCleanupGuard::new(staging_dir.clone());

    let seg_count = selected.len() as u32;
    let mut header_prefix_64 = [0_u8; 64];
    header_prefix_64[0..8].copy_from_slice(BACKUP_MAGIC);
    header_prefix_64[8..12].copy_from_slice(&BACKUP_FORMAT_VERSION.to_le_bytes());
    header_prefix_64[12..16].copy_from_slice(&chunk_size.to_le_bytes());
    header_prefix_64[16..20].copy_from_slice(&seg_count.to_le_bytes());
    header_prefix_64[20..52].copy_from_slice(&kdf_salt);
    header_prefix_64[52..64].copy_from_slice(&base_nonce);

    let mut manifest_files = Vec::with_capacity(selected.len());
    let mut total_plaintext_bytes = 0_u64;
    let mut total_archive_bytes = 0_u64;
    let mut auth_segs = 0_usize;
    let mut deriv_segs = 0_usize;
    let mut read_buf = vec![0_u8; chunk_size as usize];

    for (idx, (rel_path, abs_path, role)) in selected.into_iter().enumerate() {
        let seg_idx = idx as u32;
        if role == FileRole::Authoritative {
            auth_segs += 1;
        } else {
            deriv_segs += 1;
        }
        let seg_info = format!("gbrain-backup-v1/segment/{seg_idx}");
        let seg_key = derive_subkey(key, &kdf_salt, seg_info.as_bytes())?;
        let cipher = ChaCha20Poly1305::new(Key::from_slice(seg_key.as_ref()));

        let mut src_f = File::open(&abs_path)?;
        let plaintext_bytes = src_f.metadata()?.len();
        let total_chunks = if plaintext_bytes == 0 {
            1_u32
        } else {
            plaintext_bytes.div_ceil(u64::from(chunk_size)) as u32
        };

        let seg_path = staging_dir.join(format!("seg_{seg_idx:06}.enc"));
        let mut dst_f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&seg_path)?;

        let mut pt_hasher = Sha256::new();
        let mut ct_hasher = Sha256::new();
        let mut ciphertext_bytes = 0_u64;

        for chunk_idx in 0..total_chunks {
            let is_last = chunk_idx + 1 == total_chunks;
            let expected_len = if plaintext_bytes == 0 {
                0
            } else {
                let off = u64::from(chunk_idx) * u64::from(chunk_size);
                (plaintext_bytes - off).min(u64::from(chunk_size)) as usize
            };
            if expected_len > 0 {
                src_f.read_exact(&mut read_buf[..expected_len])?;
            }
            let pt_slice = &read_buf[..expected_len];
            pt_hasher.update(pt_slice);

            let nonce_bytes = segment_chunk_nonce(&base_nonce, seg_idx, chunk_idx);
            let aad = build_chunk_aad(
                &header_prefix_64,
                seg_idx,
                chunk_idx,
                total_chunks,
                is_last,
                &rel_path,
            );
            let ct = cipher
                .encrypt(
                    Nonce::from_slice(&nonce_bytes),
                    Payload {
                        msg: pt_slice,
                        aad: &aad,
                    },
                )
                .map_err(|_| io::Error::other("AEAD encryption failed"))?;
            let ct_len_b = (ct.len() as u32).to_le_bytes();
            dst_f.write_all(&ct_len_b)?;
            dst_f.write_all(&ct)?;
            ct_hasher.update(ct_len_b);
            ct_hasher.update(&ct);
            ciphertext_bytes += 4 + ct.len() as u64;
        }
        sync_file_strict_full(&dst_f)?;

        let pt_dig: [u8; 32] = pt_hasher.finalize().into();
        let ct_dig: [u8; 32] = ct_hasher.finalize().into();
        total_plaintext_bytes += plaintext_bytes;
        total_archive_bytes += ciphertext_bytes;
        manifest_files.push(BackupFileEntry {
            segment_idx: seg_idx,
            rel_path,
            role,
            plaintext_bytes,
            ciphertext_bytes,
            chunk_count: total_chunks,
            plaintext_sha256: encode_hex(&pt_dig),
            ciphertext_sha256: encode_hex(&ct_dig),
        });
    }
    drop(engine);

    let manifest = BackupManifest {
        format_version: BACKUP_FORMAT_VERSION,
        store_format_version: fmt_meta.format_version,
        backup_durable_lsn: snap.durable_lsn.get(),
        checkpoint_lsn: snap.checkpoint_lsn.get(),
        policy_epoch: snap.policy_epoch,
        caller_grant_epoch: snap.caller_grant_epoch,
        created_utc_us: now_us(),
        authoritative_only: opts.authoritative_only,
        live_pages,
        deleted_pages,
        purged_pages,
        slot_count,
        chunk_count,
        fact_count,
        withdrawal_count,
        fact_purge_count,
        purge_watermark_lsn: snap.durable_lsn.get(),
        purged_slots,
        link_count_approx,
        acl_policy_count,
        acl_grant_count,
        files: manifest_files,
    };

    let manifest_json = serde_json::to_vec(&manifest).map_err(|e| io::Error::other(e.to_string()))?;
    let manifest_ct_len = (manifest_json.len() + AEAD_TAG_BYTES) as u64;
    let mut header_prefix_72 = [0_u8; 72];
    header_prefix_72[0..64].copy_from_slice(&header_prefix_64);
    header_prefix_72[64..72].copy_from_slice(&manifest_ct_len.to_le_bytes());

    let m_key = derive_subkey(key, &kdf_salt, b"gbrain-backup-v1/manifest")?;
    let m_cipher = ChaCha20Poly1305::new(Key::from_slice(m_key.as_ref()));
    let m_nonce = manifest_nonce(&base_nonce);
    let m_aad = build_manifest_aad(&header_prefix_72);
    let manifest_ct = m_cipher
        .encrypt(
            Nonce::from_slice(&m_nonce),
            Payload {
                msg: &manifest_json,
                aad: &m_aad,
            },
        )
        .map_err(|_| io::Error::other("manifest AEAD encryption failed"))?;
    let manifest_ct_sha256: [u8; 32] = Sha256::digest(&manifest_ct).into();
    let header_bytes = ParsedHeader::encode(
        chunk_size,
        seg_count,
        &kdf_salt,
        &base_nonce,
        manifest_ct_len,
        &manifest_ct_sha256,
    );

    {
        let mut mf = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(staging_dir.join("manifest.enc"))?;
        mf.write_all(&manifest_ct)?;
        sync_file_strict_full(&mf)?;
    }
    {
        let mut hf = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(staging_dir.join("backup.header"))?;
        hf.write_all(&header_bytes)?;
        sync_file_strict_full(&hf)?;
    }
    total_archive_bytes += manifest_ct.len() as u64 + BACKUP_HEADER_BYTES as u64;

    sync_dir_strict(&staging_dir)?;
    std::fs::rename(&staging_dir, out_dir)?;
    guard.disarm();
    sync_dir_strict(out_parent)?;

    Ok(BackupReceipt {
        backup_dir: out_dir.display().to_string(),
        backup_durable_lsn: snap.durable_lsn.get(),
        checkpoint_lsn: snap.checkpoint_lsn.get(),
        authoritative_only: opts.authoritative_only,
        segment_count: seg_count as usize,
        authoritative_segments: auth_segs,
        derived_segments: deriv_segs,
        total_plaintext_bytes,
        total_archive_bytes,
        live_pages,
        deleted_pages,
        purged_pages,
        fact_count,
        withdrawal_count,
        link_count_approx,
        manifest_ciphertext_sha256: encode_hex(&manifest_ct_sha256),
        elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
    })
}

fn split_body_into_chunks(body: &str, count: usize) -> Vec<String> {
    if count <= 1 {
        return vec![body.to_string()];
    }
    let paras: Vec<&str> = body
        .split("\n\n")
        .filter(|s| !s.trim().is_empty())
        .collect();
    if paras.len() == count {
        return paras.into_iter().map(|s| s.to_string()).collect();
    }
    if paras.len() > count {
        let mut out = Vec::with_capacity(count);
        for p in &paras[..count - 1] {
            out.push((*p).to_string());
        }
        out.push(paras[count - 1..].join("\n\n"));
        return out;
    }
    let chars: Vec<char> = body.chars().collect();
    if chars.is_empty() {
        return vec![String::new(); count];
    }
    let mut out = Vec::with_capacity(count);
    let step = chars.len().div_ceil(count);
    for i in 0..count {
        let start = (i * step).min(chars.len());
        let end = ((i + 1) * step).min(chars.len());
        let s: String = chars[start..end].iter().collect();
        out.push(if s.is_empty() { body.to_string() } else { s });
    }
    out
}

fn rebuild_derived_indexes_from_authoritative(
    staging_dir: &Path,
    manifest: &BackupManifest,
) -> io::Result<(usize, u64, usize)> {
    let policy_public = Policy5AclCache::load_policy_public_map(staging_dir)?;
    let embedded_cids = VectorEngine::load_embedded_chunk_ids(staging_dir)?;
    let auth_chunks = DemandMetaStore::load_authoritative_chunks(staging_dir)?;

    let mut r_in = RoaringBuildInput::default();
    let mut bm_inputs: Vec<Bm25ChunkInput> = Vec::new();
    let mut slot_chunk_ranges: BTreeMap<u32, PageChunkRange> = BTreeMap::new();

    let (num_slots, mut purged_slots) =
        DemandMetaStore::rebuild_slug_hash_and_scan_authoritative(
            staging_dir,
            |slot, fm, _slug, title, body| {
                if (fm.flags & FLAG_PURGED) != 0 {
                    return;
                }
                if (fm.flags & FLAG_DELETED) != 0 || fm.deleted_at_us != 0 {
                    r_in.deleted_pages.insert(slot);
                    r_in.by_type.entry(u32::from(fm.type_id)).or_default().insert(slot);
                    r_in.by_source.entry(u32::from(fm.source_id)).or_default().insert(slot);
                    r_in.by_acl.entry(fm.acl_ref).or_default().insert(slot);
                    slot_chunk_ranges.insert(
                        slot,
                        PageChunkRange {
                            first_chunk_id: fm.first_chunk_id,
                            chunk_count: fm.chunk_count,
                            flags: fm.flags,
                        },
                    );
                    return;
                }
                r_in.live_pages.insert(slot);
                let eff_public = match policy_public.get(&fm.acl_ref) {
                    Some(&false) => false,
                    Some(&true) if fm.acl_ref != 0 => true,
                    _ => fm.is_public_world(),
                };
                if eff_public {
                    r_in.public_pages.insert(slot);
                }
                if fm.is_quarantined() {
                    r_in.quarantined_pages.insert(slot);
                }
                r_in.by_type.entry(u32::from(fm.type_id)).or_default().insert(slot);
                r_in.by_source.entry(u32::from(fm.source_id)).or_default().insert(slot);
                r_in.by_acl.entry(fm.acl_ref).or_default().insert(slot);
                slot_chunk_ranges.insert(
                    slot,
                    PageChunkRange {
                        first_chunk_id: fm.first_chunk_id,
                        chunk_count: fm.chunk_count,
                        flags: fm.flags,
                    },
                );

                if let Some(exact_chunks) = auth_chunks.get(&slot)
                    && !exact_chunks.is_empty()
                {
                    for &(cid, sec_id, stored_emb_state, ref chunk_text) in exact_chunks {
                        let emb_state = if fm.is_quarantined() || stored_emb_state == EMB_QUARANTINED {
                            EMB_QUARANTINED
                        } else if embedded_cids.contains(&cid) {
                            EMB_READY
                        } else {
                            stored_emb_state
                        };
                        let st_idx = (emb_state as usize).min(4);
                        r_in.emb_states[st_idx].insert(cid as u32);
                        bm_inputs.push(Bm25ChunkInput {
                            chunk_id: cid,
                            dense_slot: slot,
                            section_id: sec_id,
                            emb_state,
                            is_public_at_build: eff_public,
                            text: chunk_text.clone(),
                            pre_tokens: None,
                        });
                    }
                } else {
                    let n_chunks = usize::from(fm.chunk_count).max(1);
                    let base_cid = if fm.first_chunk_id > 0 {
                        u64::from(fm.first_chunk_id)
                    } else {
                        u64::from(slot) + 1
                    };
                    let parts = split_body_into_chunks(&body, n_chunks);
                    for (ci, chunk_text) in parts.into_iter().enumerate() {
                        let cid = base_cid + ci as u64;
                        let emb_state = if fm.is_quarantined() {
                            EMB_QUARANTINED
                        } else if embedded_cids.contains(&cid) {
                            EMB_READY
                        } else {
                            EMB_NULL
                        };
                        let st_idx = (emb_state as usize).min(4);
                        r_in.emb_states[st_idx].insert(cid as u32);
                        let indexed_text = if ci == 0 && !title.is_empty() && !chunk_text.contains(&title) {
                            format!("{title} {chunk_text}")
                        } else {
                            chunk_text
                        };
                        bm_inputs.push(Bm25ChunkInput {
                            chunk_id: cid,
                            dense_slot: slot,
                            section_id: ci as u16,
                            emb_state,
                            is_public_at_build: eff_public,
                            text: indexed_text,
                            pre_tokens: None,
                        });
                    }
                }
            },
        )?;

    for &ps in &manifest.purged_slots {
        purged_slots.insert(ps);
    }

    r_in.page_chunk_ranges = vec![PageChunkRange::default(); num_slots as usize];
    for (slot, range) in slot_chunk_ranges {
        if (slot as usize) < r_in.page_chunk_ranges.len() {
            r_in.page_chunk_ranges[slot as usize] = range;
        }
    }
    let auth_tags = DemandRoaringIndex::load_authoritative_tags(staging_dir)?;
    for (tag_id, slots) in auth_tags {
        let mut live_tagged = roaring::RoaringBitmap::new();
        for s in slots {
            if !purged_slots.contains(&s) && (r_in.live_pages.contains(s) || r_in.deleted_pages.contains(s)) {
                live_tagged.insert(s);
            }
        }
        if !live_tagged.is_empty() {
            r_in.by_tag.insert(tag_id, live_tagged);
        }
    }

    let _roaring = DemandRoaringIndex::build(staging_dir, &r_in)?;
    let rd = staging_dir.join("roaring_deltas.bin");
    if rd.exists() {
        let _ = std::fs::remove_file(&rd);
    }

    let csr_edges = PackedCsrGraph::rebuild_from_authoritative(staging_dir, num_slots, &purged_slots)?;

    let bm25_chunks = bm_inputs.len();
    let cp_lsn = Lsn(manifest.checkpoint_lsn.max(1));
    let bm25_dir = staging_dir.join("bm25");
    if bm25_dir.exists() {
        std::fs::remove_dir_all(&bm25_dir)?;
    }
    if !bm_inputs.is_empty() {
        let _bm25 = TieredBm25Engine::build_initial_segment(staging_dir, cp_lsn, &bm_inputs)?;
    }

    let ivfpq_rebuilt = VectorEngine::rebuild_ivfpq_from_fp16(staging_dir)?;
    Ok((bm25_chunks, csr_edges, ivfpq_rebuilt))
}

pub fn restore_store_encrypted(
    backup_dir: &Path,
    target_dir: &Path,
    key: &BackupKey,
    opts: &RestoreOptions,
) -> io::Result<RestoreReceipt> {
    let t_total = Instant::now();
    if target_dir.exists() {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            format!(
                "refusing to overwrite existing live target directory: {}",
                target_dir.display()
            ),
        ));
    }
    if !backup_dir.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            format!("backup directory not found: {}", backup_dir.display()),
        ));
    }

    let header_path = backup_dir.join("backup.header");
    let header_raw = std::fs::read(&header_path).map_err(|e| {
        io::Error::new(
            e.kind(),
            format!("missing or unreadable backup.header: {e}"),
        )
    })?;
    let header = ParsedHeader::decode(&header_raw)?;

    let manifest_path = backup_dir.join("manifest.enc");
    let manifest_ct = std::fs::read(&manifest_path).map_err(|e| {
        io::Error::new(
            e.kind(),
            format!("missing or unreadable manifest.enc: {e}"),
        )
    })?;
    if manifest_ct.len() as u64 != header.manifest_ct_len {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!(
                "manifest.enc length mismatch: expected {}, got {}",
                header.manifest_ct_len,
                manifest_ct.len()
            ),
        ));
    }
    let actual_manifest_sha: [u8; 32] = Sha256::digest(&manifest_ct).into();
    if actual_manifest_sha != header.manifest_ct_sha256 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "manifest.enc checksum mismatch against backup.header",
        ));
    }

    let mut header_prefix_72 = [0_u8; 72];
    header_prefix_72.copy_from_slice(&header.raw[0..72]);
    let mut header_prefix_64 = [0_u8; 64];
    header_prefix_64.copy_from_slice(&header.raw[0..64]);

    let m_key = derive_subkey(key, &header.kdf_salt, b"gbrain-backup-v1/manifest")?;
    let m_cipher = ChaCha20Poly1305::new(Key::from_slice(m_key.as_ref()));
    let m_nonce = manifest_nonce(&header.base_nonce);
    let m_aad = build_manifest_aad(&header_prefix_72);
    let manifest_pt = Zeroizing::new(
        m_cipher
            .decrypt(
                Nonce::from_slice(&m_nonce),
                Payload {
                    msg: &manifest_ct,
                    aad: &m_aad,
                },
            )
            .map_err(|_| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    "manifest AEAD authentication failed (wrong key or tampered archive)",
                )
            })?,
    );
    let manifest: BackupManifest = serde_json::from_slice(&manifest_pt).map_err(|e| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            format!("invalid decrypted backup manifest JSON: {e}"),
        )
    })?;
    if manifest.format_version != BACKUP_FORMAT_VERSION {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("unsupported manifest version: {}", manifest.format_version),
        ));
    }
    if manifest.files.len() as u32 != header.segment_count {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!(
                "manifest segment_count mismatch: header={} manifest={}",
                header.segment_count,
                manifest.files.len()
            ),
        ));
    }

    let effective_rebuild = opts.rebuild_indexes || manifest.authoritative_only;
    let mut seen_paths = HashSet::new();
    let mut to_restore = Vec::new();
    let mut derived_skipped = 0_usize;
    for entry in &manifest.files {
        let clean_rel = validate_rel_path(&entry.rel_path)?;
        if !seen_paths.insert(entry.rel_path.clone()) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("duplicate path in backup manifest: {}", entry.rel_path),
            ));
        }
        if effective_rebuild && entry.role == FileRole::DerivedIndex {
            derived_skipped += 1;
            continue;
        }
        let seg_path = backup_dir.join(format!("seg_{:06}.enc", entry.segment_idx));
        let meta = std::fs::metadata(&seg_path).map_err(|e| {
            io::Error::new(
                e.kind(),
                format!("missing required backup segment {}: {e}", seg_path.display()),
            )
        })?;
        if meta.len() != entry.ciphertext_bytes {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!(
                    "truncated or oversized segment {}: expected {} bytes, got {}",
                    seg_path.display(),
                    entry.ciphertext_bytes,
                    meta.len()
                ),
            ));
        }
        to_restore.push((entry, clean_rel, seg_path));
    }

    let target_parent = target_dir.parent().unwrap_or_else(|| Path::new("."));
    std::fs::create_dir_all(target_parent)?;
    let target_name = target_dir
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "invalid target dir name"))?;
    let stale_staging_cleaned = cleanup_stale_staging_dirs(target_parent, target_name)?;

    let mut stage_rand = [0_u8; 8];
    read_os_random(&mut stage_rand)?;
    let staging_dir = target_parent.join(format!(
        "{target_name}.restore-staging.{}.{}",
        std::process::id(),
        encode_hex(&stage_rand)
    ));
    std::fs::create_dir_all(&staging_dir)?;
    let mut guard = StagingCleanupGuard::new(staging_dir.clone());

    let t_dec = Instant::now();
    let failpoint_active = std::env::var("GBRAIN_RESTORE_FAILPOINT").is_ok();
    let total_to_restore = to_restore.len();
    let mid_trigger = (total_to_restore / 2).max(1);
    let mut total_pt_restored = 0_u64;

    for (idx, (entry, clean_rel, seg_path)) in to_restore.iter().enumerate() {
        let seg_info = format!("gbrain-backup-v1/segment/{}", entry.segment_idx);
        let seg_key = derive_subkey(key, &header.kdf_salt, seg_info.as_bytes())?;
        let cipher = ChaCha20Poly1305::new(Key::from_slice(seg_key.as_ref()));

        let dst_path = staging_dir.join(clean_rel);
        if let Some(parent) = dst_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut src_f = File::open(seg_path)?;
        let mut dst_f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&dst_path)?;

        let mut ct_hasher = Sha256::new();
        let mut pt_hasher = Sha256::new();
        let mut written_pt = 0_u64;
        let mut read_ct = 0_u64;
        let mut len_buf = [0_u8; 4];

        for chunk_idx in 0..entry.chunk_count {
            let is_last = chunk_idx + 1 == entry.chunk_count;
            src_f.read_exact(&mut len_buf).map_err(|_| {
                io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    format!("truncated chunk length in segment {}", entry.segment_idx),
                )
            })?;
            let ct_len = u32::from_le_bytes(len_buf) as usize;
            let max_allowed = header.chunk_size as usize + AEAD_TAG_BYTES;
            if ct_len < AEAD_TAG_BYTES || ct_len > max_allowed {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!(
                        "invalid ciphertext chunk length {ct_len} in segment {}",
                        entry.segment_idx
                    ),
                ));
            }
            let mut ct_buf = vec![0_u8; ct_len];
            src_f.read_exact(&mut ct_buf).map_err(|_| {
                io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    format!("truncated ciphertext chunk in segment {}", entry.segment_idx),
                )
            })?;
            ct_hasher.update(len_buf);
            ct_hasher.update(&ct_buf);
            read_ct += 4 + ct_len as u64;

            let nonce_bytes = segment_chunk_nonce(&header.base_nonce, entry.segment_idx, chunk_idx);
            let aad = build_chunk_aad(
                &header_prefix_64,
                entry.segment_idx,
                chunk_idx,
                entry.chunk_count,
                is_last,
                &entry.rel_path,
            );
            let pt = cipher
                .decrypt(
                    Nonce::from_slice(&nonce_bytes),
                    Payload {
                        msg: &ct_buf,
                        aad: &aad,
                    },
                )
                .map_err(|_| {
                    io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!(
                            "AEAD tag verification failed on segment {} ({}) chunk {}",
                            entry.segment_idx, entry.rel_path, chunk_idx
                        ),
                    )
                })?;
            if !pt.is_empty() {
                dst_f.write_all(&pt)?;
                pt_hasher.update(&pt);
                written_pt += pt.len() as u64;
            }
        }
        let mut extra = [0_u8; 1];
        if src_f.read(&mut extra)? != 0 || read_ct != entry.ciphertext_bytes {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("trailing bytes or length mismatch in segment {}", entry.segment_idx),
            ));
        }
        let actual_ct_hex = encode_hex(&ct_hasher.finalize());
        if actual_ct_hex != entry.ciphertext_sha256 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("ciphertext SHA-256 mismatch on segment {}", entry.segment_idx),
            ));
        }
        if written_pt != entry.plaintext_bytes {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!(
                    "plaintext size mismatch on {}: expected {}, got {}",
                    entry.rel_path, entry.plaintext_bytes, written_pt
                ),
            ));
        }
        let actual_pt_hex = encode_hex(&pt_hasher.finalize());
        if actual_pt_hex != entry.plaintext_sha256 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("plaintext SHA-256 mismatch on {}", entry.rel_path),
            ));
        }
        drop(dst_f);
        total_pt_restored += written_pt;

        if failpoint_active && idx + 1 == mid_trigger {
            maybe_trigger_restore_failpoint("mid_restore");
        }
    }
    let decrypt_write_ms = t_dec.elapsed().as_secs_f64() * 1000.0;

    let t_reb = Instant::now();
    let (bm25_rebuilt, csr_rebuilt, ivfpq_rebuilt) = if effective_rebuild {
        rebuild_derived_indexes_from_authoritative(&staging_dir, &manifest)?
    } else {
        (0, 0, 0)
    };
    let index_rebuild_ms = t_reb.elapsed().as_secs_f64() * 1000.0;

    // Verify the staged store in read-only mode STRICTLY BEFORE atomic rename so any
    // verification failure cleans up staging_dir without ever publishing a corrupt target_dir!
    let t_open = Instant::now();
    let (restored_durable_lsn, rpo_zero_verified) = if opts.verify_after_restore {
        let mut ro_cfg = EngineOpenConfig::default();
        ro_cfg.wal.read_only = true;
        let eng = IntegratedEngine::open_or_create(&staging_dir, ro_cfg)
            .map_err(|e| io::Error::other(e.to_string()))?;
        let verify = eng.verify_integrity()?;
        let ok = verify["ok"].as_bool().unwrap_or(false);
        let d_lsn = eng.snapshot().durable_lsn.get();
        let restored_live = verify["live_pages"].as_u64().unwrap_or(u64::MAX);
        let (meta_live, meta_del, meta_purged, _) = eng.meta.count_page_states()?;
        if !ok
            || d_lsn < manifest.backup_durable_lsn
            || restored_live != manifest.live_pages
            || meta_live != manifest.live_pages
            || meta_del != manifest.deleted_pages
            || meta_purged != manifest.purged_pages
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!(
                    "pre-publish restore verification failed: ok={ok} restored_lsn={d_lsn} expected>={} live={restored_live}/{meta_live} expected_live={} del={meta_del}/{} purged={meta_purged}/{}",
                    manifest.backup_durable_lsn,
                    manifest.live_pages,
                    manifest.deleted_pages,
                    manifest.purged_pages
                ),
            ));
        }
        drop(eng);
        (d_lsn, true)
    } else {
        (manifest.backup_durable_lsn, false)
    };
    let open_verify_ms = t_open.elapsed().as_secs_f64() * 1000.0;

    let t_fsync = Instant::now();
    let (files_fsynced, dirs_fsynced) = fsync_tree_strict(&staging_dir)?;
    let pre_rename_fsync_done = true;

    maybe_trigger_restore_failpoint("pre_rename");

    std::fs::rename(&staging_dir, target_dir)?;
    guard.disarm();
    sync_dir_strict(target_parent)?;
    let fsync_phase_ms = t_fsync.elapsed().as_secs_f64() * 1000.0;

    Ok(RestoreReceipt {
        target_dir: target_dir.display().to_string(),
        backup_durable_lsn: manifest.backup_durable_lsn,
        restored_durable_lsn,
        rebuild_indexes: effective_rebuild,
        files_restored: total_to_restore,
        derived_segments_skipped: derived_skipped,
        derived_ivfpq_vectors_rebuilt: ivfpq_rebuilt,
        derived_csr_edges_rebuilt: csr_rebuilt,
        derived_bm25_chunks_rebuilt: bm25_rebuilt,
        stale_staging_cleaned,
        total_plaintext_bytes_restored: total_pt_restored,
        decrypt_write_ms,
        index_rebuild_ms,
        open_verify_ms,
        total_restore_ms: t_total.elapsed().as_secs_f64() * 1000.0,
        process_peak_rss_mib: read_process_peak_rss_mib(),
        fsync_ledger: FsyncLedger {
            files_fsynced,
            dirs_fsynced,
            staging_dir_fsynced: true,
            parent_dir_fsynced: true,
            all_pre_rename_fsyncs_completed: pre_rename_fsync_done,
            fsync_phase_ms,
        },
        rpo_zero_verified,
    })
}

pub fn inspect_backup_manifest(backup_dir: &Path, key: &BackupKey) -> io::Result<BackupManifest> {
    let header_raw = std::fs::read(backup_dir.join("backup.header"))?;
    let header = ParsedHeader::decode(&header_raw)?;
    let manifest_ct = std::fs::read(backup_dir.join("manifest.enc"))?;
    if manifest_ct.len() as u64 != header.manifest_ct_len {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "manifest.enc length mismatch",
        ));
    }
    let actual_sha: [u8; 32] = Sha256::digest(&manifest_ct).into();
    if actual_sha != header.manifest_ct_sha256 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "manifest.enc checksum mismatch",
        ));
    }
    let mut header_prefix_72 = [0_u8; 72];
    header_prefix_72.copy_from_slice(&header.raw[0..72]);
    let m_key = derive_subkey(key, &header.kdf_salt, b"gbrain-backup-v1/manifest")?;
    let m_cipher = ChaCha20Poly1305::new(Key::from_slice(m_key.as_ref()));
    let m_nonce = manifest_nonce(&header.base_nonce);
    let m_aad = build_manifest_aad(&header_prefix_72);
    let pt = Zeroizing::new(
        m_cipher
            .decrypt(
                Nonce::from_slice(&m_nonce),
                Payload {
                    msg: &manifest_ct,
                    aad: &m_aad,
                },
            )
            .map_err(|_| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    "manifest AEAD authentication failed",
                )
            })?,
    );
    let manifest: BackupManifest =
        serde_json::from_slice(&pt).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    Ok(manifest)
}
