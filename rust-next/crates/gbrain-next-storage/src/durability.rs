//! Open-time durability probing, zero-`unsafe` `flock` single-writer locking,
//! `fadvise(DontNeed)` universal reopen barrier (`d33`), and atomic `0600` poison artifacts.

use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use rustix::fs::{FlockOperation, flock};
use rustix::io::Errno;
use serde::{Deserialize, Serialize};

use crate::error::{PoisonRecord, StorageError, StoreUnreadableReason};

/// Authoritative `redb` store filename.
pub const STORE_FILE_NAME: &str = "store.redb";
/// Single-writer non-blocking `flock` filename (exclusive among writers only).
pub const OWNER_LOCK_FILE_NAME: &str = ".gbrain-owner.lock";
/// Writer liveness `flock` filename probed by `ReadOnly` handles without contesting `OWNER_LOCK_FILE_NAME`.
pub const WRITER_LIVE_LOCK_FILE_NAME: &str = ".gbrain-writer-live.lock";
/// `fsyncgate` poison marker filename.
pub const POISON_MARKER_FILE_NAME: &str = "poison.marker";
/// Unclean-close marker filename held while a `ReadWrite` handle is active.
pub const DIRTY_MARKER_FILE_NAME: &str = ".dirty.marker";
/// Monotonic recovery generation counter bumped on every unclean/poisoned `ReadWrite` recovery.
pub const RECOVERY_GEN_FILE_NAME: &str = ".recovery.gen";
const DURABILITY_PROBE_FILE_NAME: &str = ".durability-probe";

static CORRELATION_SEQ: AtomicU64 = AtomicU64::new(1);

/// Storage open mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OpenMode {
    /// Exclusive single-writer handle (acquires `.gbrain-owner.lock`).
    ReadWrite,
    /// Concurrent read-only snapshot handle.
    ReadOnly,
}

/// Configured commit durability regime.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DurabilityMode {
    /// Default fail-closed full sync probed ONCE at open.
    #[default]
    FullSync,
    /// Explicit opt-in barrier mode; ALWAYS stamps `durable: false` on receipts and health.
    Barrier,
}

/// Generates an opaque correlation id (`gnx-io-<pid>-<ts>-<seq>`).
pub fn next_correlation_id() -> String {
    format!(
        "gnx-io-{}-{}-{}",
        std::process::id(),
        now_utc_us(),
        CORRELATION_SEQ.fetch_add(1, Ordering::Relaxed)
    )
}

/// Current UTC microseconds since Unix epoch.
pub fn now_utc_us() -> i64 {
    let dur = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    i64::try_from(dur.as_micros()).unwrap_or(i64::MAX)
}

/// Returns true iff `err` is `ENOTSUP`/`EOPNOTSUPP`/`EINVAL`/`ENOTTY`/`Unsupported`.
pub fn is_durability_unsupported(err: &io::Error) -> bool {
    err.kind() == io::ErrorKind::Unsupported
        || Errno::from_io_error(err).is_some_and(|e| {
            e == Errno::NOTSUP || e == Errno::OPNOTSUPP || e == Errno::INVAL || e == Errno::NOTTY
        })
}

/// Performs a strict no-fallback durability flush: `F_FULLFSYNC` on Apple targets,
/// `fdatasync` on other Unix targets, and `sync_all` elsewhere.
pub(crate) fn full_sync_file(file: &File) -> io::Result<()> {
    #[cfg(target_vendor = "apple")]
    {
        rustix::fs::fcntl_fullfsync(file).map_err(io::Error::from)
    }
    #[cfg(all(unix, not(target_vendor = "apple")))]
    {
        rustix::fs::fdatasync(file).map_err(io::Error::from)
    }
    #[cfg(not(unix))]
    {
        file.sync_all()
    }
}

/// Open-time durability probe, `d33` cache-drop barrier, and poison-marker lifecycle hooks.
pub trait StorageHooks: Send + Sync + fmt::Debug {
    /// Runs a 1-byte full-sync probe ONCE during `Storage::open`.
    fn probe_full_sync(&self) -> io::Result<()>;

    /// Universal `d33` cache eviction (`fadvise(DontNeed)` on Linux).
    fn evict_page_cache(&self) -> io::Result<()>;
    /// Whether `poison.marker` currently exists.
    fn has_poison_marker(&self) -> io::Result<bool>;
    /// Atomically persists `0600` `poison-<id>.json` + `poison.marker`.
    fn write_poison_artifacts(&self, record: &PoisonRecord) -> io::Result<Option<PathBuf>>;
    /// Atomically removes `poison.marker` after reopen verification succeeds.
    fn clear_poison_marker(&self) -> io::Result<()>;
    /// Whether the unclean-close marker exists.
    fn has_dirty_marker(&self) -> io::Result<bool>;
    /// Creates and syncs `.dirty.marker`.
    fn set_dirty_marker(&self) -> io::Result<()>;
    /// Removes `.dirty.marker` after clean close.
    fn clear_dirty_marker(&self) -> io::Result<()>;
    /// Whether a live writer currently holds `.gbrain-owner.lock`.
    fn is_writer_lock_held(&self) -> bool;
    /// Reads/sets/clears explicit init-in-progress marker for single-file backends.
    fn has_init_marker(&self) -> io::Result<bool> {
        Ok(false)
    }
    /// Sets init-in-progress marker before creating a brand-new backend store.
    fn set_init_marker(&self) -> io::Result<()> {
        Ok(())
    }
    /// Clears init-in-progress marker once initial store tables are committed.
    fn clear_init_marker(&self) -> io::Result<()> {
        Ok(())
    }
    /// Returns a bounded unique fingerprint of `poison.marker` when present, or `None` when absent.
    fn poison_marker_fingerprint(&self) -> io::Result<Option<String>>;
    /// Returns a bounded unique fingerprint of `.dirty.marker` when present, or `None` when absent.
    fn dirty_marker_fingerprint(&self) -> io::Result<Option<String>>;
    /// Returns the monotonic unclean/poisoned recovery generation counter (`0` if never recovered).
    fn recovery_generation(&self) -> io::Result<u64>;
    /// Atomically increments and persists the recovery generation counter on unclean/poisoned recovery.
    fn bump_recovery_generation(&self) -> io::Result<u64>;
}

/// Non-blocking exclusive `flock` guard on `.gbrain-owner.lock` paired with a reader-visible
/// liveness lock on `.gbrain-writer-live.lock` so `ReadOnly` probes never contest writer acquisition.
#[derive(Debug)]
pub struct OwnerLock {
    dir: PathBuf,
    live_file: Option<File>,
    _owner_file: File,
}

impl OwnerLock {
    /// Acquires `.gbrain-owner.lock` non-blockingly (exclusive among writers), then acquires
    /// `.gbrain-writer-live.lock` exclusively for reader liveness probes.
    pub fn acquire(dir: &Path) -> Result<Self, StorageError> {
        let mut lock = Self::acquire_owner_only(dir)?;
        lock.mark_writer_live()?;
        Ok(lock)
    }

    pub(crate) fn acquire_owner_only(dir: &Path) -> Result<Self, StorageError> {
        let owner_file = open_0600(&dir.join(OWNER_LOCK_FILE_NAME), false)
            .map_err(|e| StorageError::io(format!("open owner lock: {e}")))?;
        match flock(&owner_file, FlockOperation::NonBlockingLockExclusive) {
            Ok(()) => {}
            Err(e) if e == Errno::WOULDBLOCK || e == Errno::AGAIN => {
                return Err(StorageError::StoreLocked {
                    message: "store is locked by another writer holding .gbrain-owner.lock".into(),
                });
            }
            Err(e) => return Err(StorageError::io(format!("flock .gbrain-owner.lock: {e}"))),
        }
        Ok(Self {
            dir: dir.to_path_buf(),
            live_file: None,
            _owner_file: owner_file,
        })
    }

    pub(crate) fn mark_writer_live(&mut self) -> Result<(), StorageError> {
        if self.live_file.is_some() {
            return Ok(());
        }
        let live_file = open_0600(&self.dir.join(WRITER_LIVE_LOCK_FILE_NAME), false)
            .map_err(|e| StorageError::io(format!("open writer live lock: {e}")))?;
        loop {
            match flock(&live_file, FlockOperation::LockExclusive) {
                Ok(()) => break,
                Err(Errno::INTR) => {}
                Err(e) => {
                    return Err(StorageError::io(format!(
                        "flock .gbrain-writer-live.lock: {e}"
                    )));
                }
            }
        }
        self.live_file = Some(live_file);
        Ok(())
    }

    pub(crate) fn release_writer_live(&mut self) {
        let _ = self.live_file.take();
    }
}

/// Real filesystem implementation of `StorageHooks` using zero-`unsafe` `rustix`.
#[derive(Debug, Clone)]
pub struct OsStorageHooks {
    dir: PathBuf,
}

impl OsStorageHooks {
    /// Creates OS hooks rooted at `dir`.
    pub const fn new(dir: PathBuf) -> Self {
        Self { dir }
    }
}

impl StorageHooks for OsStorageHooks {
    fn probe_full_sync(&self) -> io::Result<()> {
        let p = self.dir.join(DURABILITY_PROBE_FILE_NAME);
        let mut f = open_0600(&p, true)?;
        let res = f.write_all(b"p").and_then(|()| full_sync_file(&f));
        drop(f);
        let _ = fs::remove_file(&p);
        res?;
        sync_dir(&self.dir)
    }

    fn evict_page_cache(&self) -> io::Result<()> {
        let p = self.dir.join(STORE_FILE_NAME);
        #[cfg(target_os = "linux")]
        {
            let mut opts = OpenOptions::new();
            opts.read(true);
            std::os::unix::fs::OpenOptionsExt::custom_flags(
                &mut opts,
                (rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::NONBLOCK)
                    .bits()
                    .cast_signed(),
            );
            let f = match opts.open(&p) {
                Ok(f) => f,
                Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
                Err(e) => return Err(e),
            };
            if !f.metadata()?.is_file() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "store.redb is not a regular file",
                ));
            }
            rustix::fs::fadvise(&f, 0, None, rustix::fs::Advice::DontNeed).map_err(io::Error::from)
        }
        #[cfg(not(target_os = "linux"))]
        {
            match fs::symlink_metadata(&p) {
                Ok(m) if m.file_type().is_file() => Ok(()),
                Ok(_) => Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "store.redb is not a regular file",
                )),
                Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
                Err(e) => Err(e),
            }
        }
    }

    fn has_poison_marker(&self) -> io::Result<bool> {
        path_entry_exists(&self.dir.join(POISON_MARKER_FILE_NAME))
    }

    fn write_poison_artifacts(&self, record: &PoisonRecord) -> io::Result<Option<PathBuf>> {
        let m = format!("{}\n", record.correlation_id);
        atomic_write_0600(
            &self.dir,
            &self.dir.join(POISON_MARKER_FILE_NAME),
            m.as_bytes(),
        )?;
        let jp = self
            .dir
            .join(format!("poison-{}.json", record.correlation_id));
        match serde_json::to_vec_pretty(record)
            .map_err(io::Error::other)
            .and_then(|json| atomic_write_0600(&self.dir, &jp, &json))
        {
            Ok(()) => Ok(Some(jp)),
            Err(_) => Ok(None),
        }
    }
    fn clear_poison_marker(&self) -> io::Result<()> {
        match fs::remove_file(self.dir.join(POISON_MARKER_FILE_NAME)) {
            Ok(()) => sync_dir(&self.dir),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e),
        }
    }
    fn has_dirty_marker(&self) -> io::Result<bool> {
        path_entry_exists(&self.dir.join(DIRTY_MARKER_FILE_NAME))
    }
    fn set_dirty_marker(&self) -> io::Result<()> {
        let seq = CORRELATION_SEQ.fetch_add(1, Ordering::Relaxed);
        let b = format!("pid={} ts={} seq={seq}\n", std::process::id(), now_utc_us());
        atomic_write_0600(
            &self.dir,
            &self.dir.join(DIRTY_MARKER_FILE_NAME),
            b.as_bytes(),
        )
    }
    fn poison_marker_fingerprint(&self) -> io::Result<Option<String>> {
        read_marker_fingerprint(&self.dir.join(POISON_MARKER_FILE_NAME))
    }
    fn dirty_marker_fingerprint(&self) -> io::Result<Option<String>> {
        read_marker_fingerprint(&self.dir.join(DIRTY_MARKER_FILE_NAME))
    }
    fn recovery_generation(&self) -> io::Result<u64> {
        let Some(raw) = read_marker_raw(&self.dir.join(RECOVERY_GEN_FILE_NAME), 64)? else {
            return Ok(0);
        };
        raw.trim().parse::<u64>().map_err(|_| {
            io::Error::new(io::ErrorKind::InvalidData, "corrupt .recovery.gen counter")
        })
    }
    fn bump_recovery_generation(&self) -> io::Result<u64> {
        let cur = self.recovery_generation()?;
        let next = cur.checked_add(1).ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidData, "recovery generation overflow")
        })?;
        let body = format!("{next}\n");
        atomic_write_0600(
            &self.dir,
            &self.dir.join(RECOVERY_GEN_FILE_NAME),
            body.as_bytes(),
        )?;
        Ok(next)
    }
    fn clear_dirty_marker(&self) -> io::Result<()> {
        match fs::remove_file(self.dir.join(DIRTY_MARKER_FILE_NAME)) {
            Ok(()) => sync_dir(&self.dir),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e),
        }
    }

    fn is_writer_lock_held(&self) -> bool {
        let mut opts = OpenOptions::new();
        opts.read(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::custom_flags(
            &mut opts,
            (rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::NONBLOCK)
                .bits()
                .cast_signed(),
        );
        let Ok(f) = opts.open(self.dir.join(WRITER_LIVE_LOCK_FILE_NAME)) else {
            return false;
        };
        if !f.metadata().is_ok_and(|m| m.is_file()) {
            return false;
        }
        match flock(&f, FlockOperation::NonBlockingLockShared) {
            Ok(()) => {
                let _ = flock(&f, FlockOperation::Unlock);
                false
            }
            Err(e) if e == Errno::WOULDBLOCK || e == Errno::AGAIN => true,
            Err(_) => false,
        }
    }
}

/// Executes the open-time durability probe and enforces fail-closed `FullSync` vs opt-in `Barrier`.
pub fn run_open_durability_probe(
    hooks: &dyn StorageHooks,
    requested: DurabilityMode,
) -> Result<bool, StorageError> {
    match hooks.probe_full_sync() {
        Ok(()) => Ok(true),
        Err(e) if is_durability_unsupported(&e) => match requested {
            DurabilityMode::FullSync => Err(StorageError::unreadable(
                StoreUnreadableReason::DurabilityUnsupported,
                format!("open-time full-sync probe unsupported ({e}); refusing downgrade"),
                Some("opt in explicitly with DurabilityMode::Barrier (durable=false)"),
            )),
            DurabilityMode::Barrier => Ok(false),
        },
        Err(e) => Err(StorageError::io(format!(
            "open-time durability probe failed: {e}"
        ))),
    }
}

#[cfg(unix)]
pub(crate) fn tighten_fd_mode(file: &File, expected: u32) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    if (file.metadata()?.permissions().mode() & 0o777) != expected {
        file.set_permissions(fs::Permissions::from_mode(expected))?;
    }
    Ok(())
}

fn read_marker_with_meta(path: &Path, limit: u64) -> io::Result<Option<(fs::Metadata, String)>> {
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::custom_flags(
        &mut opts,
        (rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::NONBLOCK)
            .bits()
            .cast_signed(),
    );
    let f = match opts.open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    let meta = f.metadata()?;
    if !meta.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "marker path is not a regular file",
        ));
    }
    let mut buf = Vec::new();
    f.take(limit).read_to_end(&mut buf)?;
    Ok(Some((meta, String::from_utf8_lossy(&buf).into_owned())))
}

fn read_marker_raw(path: &Path, limit: u64) -> io::Result<Option<String>> {
    Ok(read_marker_with_meta(path, limit)?.map(|(_, s)| s))
}

fn read_marker_fingerprint(path: &Path) -> io::Result<Option<String>> {
    let Some((meta, text)) = read_marker_with_meta(path, 512)? else {
        return Ok(None);
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok(Some(format!(
            "meta:{}:{}:{}:{}|{text}",
            meta.dev(),
            meta.ino(),
            meta.mtime(),
            meta.mtime_nsec()
        )))
    }
    #[cfg(not(unix))]
    {
        Ok(Some(format!("len:{}|{text}", meta.len())))
    }
}

pub(crate) fn path_entry_exists(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}

pub(crate) fn create_store_dir_0700(dir: &Path) -> io::Result<Vec<PathBuf>> {
    if dir.try_exists()? {
        return Ok(Vec::new());
    }
    let mut missing = Vec::new();
    let mut cur = dir;
    while !cur.try_exists()? {
        missing.push(cur.to_path_buf());
        let Some(p) = cur.parent() else {
            break;
        };
        if p.as_os_str().is_empty() {
            break;
        }
        cur = p;
    }
    missing.reverse();
    for d in &missing {
        let mut b = fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut b, 0o700);
        match b.create(d) {
            Ok(()) => {
                #[cfg(unix)]
                {
                    use rustix::fs::{Mode, OFlags};
                    let flags =
                        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
                    let fd = rustix::fs::open(d, flags, Mode::empty()).map_err(io::Error::from)?;
                    tighten_fd_mode(&File::from(fd), 0o700)?;
                }
            }
            Err(e)
                if e.kind() == io::ErrorKind::AlreadyExists
                    && fs::symlink_metadata(d).is_ok_and(|m| m.is_dir()) => {}
            Err(e) => return Err(e),
        }
    }
    Ok(missing)
}

pub(crate) fn sync_created_dir_hierarchy(created: &[PathBuf]) -> io::Result<()> {
    let Some(first) = created.first() else {
        return Ok(());
    };
    if let Some(p) = first.parent() {
        let anchor = if p.as_os_str().is_empty() {
            Path::new(".")
        } else {
            p
        };
        sync_dir(anchor)?;
    }
    for d in created {
        sync_dir(d)?;
    }
    Ok(())
}

fn open_0600_inner(path: &Path, truncate: bool, create_new: bool) -> io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.read(true).write(true);
    if create_new {
        opts.create_new(true);
    } else {
        opts.create(true).truncate(truncate);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        opts.mode(0o600);
        opts.custom_flags(
            (rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::NONBLOCK)
                .bits()
                .cast_signed(),
        );
    }
    let f = opts.open(path)?;
    if !f.metadata()?.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "path is not a regular file",
        ));
    }
    #[cfg(unix)]
    tighten_fd_mode(&f, 0o600)?;
    Ok(f)
}

fn open_0600(path: &Path, truncate: bool) -> io::Result<File> {
    open_0600_inner(path, truncate, false)
}

fn atomic_write_0600_with_seq(
    dir: &Path,
    target: &Path,
    bytes: &[u8],
    ts: i64,
    seq_gen: &AtomicU64,
) -> io::Result<()> {
    let name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("artifact");
    let pid = std::process::id();
    let (tmp, mut f) = {
        let mut opened = None;
        for _ in 0..64 {
            let seq = seq_gen.fetch_add(1, Ordering::Relaxed);
            let cand = dir.join(format!(".tmp-{pid}-{ts}-{seq}-{name}"));
            match open_0600_inner(&cand, false, true) {
                Ok(file) => {
                    opened = Some((cand, file));
                    break;
                }
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
                Err(e) => return Err(e),
            }
        }
        opened.ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::AlreadyExists,
                "exhausted unique temp file attempts",
            )
        })?
    };
    let write_res = f.write_all(bytes).and_then(|()| match f.sync_all() {
        Ok(()) => Ok(()),
        Err(e) if is_durability_unsupported(&e) => Ok(()),
        Err(e) => Err(e),
    });
    drop(f);
    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    if let Err(e) = fs::rename(&tmp, target) {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    sync_dir(dir)
}

/// Atomically writes `bytes` via a `0600` temp file + sync + rename + dir sync.
pub fn atomic_write_0600(dir: &Path, target: &Path, bytes: &[u8]) -> io::Result<()> {
    atomic_write_0600_with_seq(dir, target, bytes, now_utc_us(), &CORRELATION_SEQ)
}

/// Syncs directory metadata (ignoring `ENOTSUP`/`EINVAL` on filesystems that disallow dir sync).
pub fn sync_dir(dir: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        use rustix::fs::{Mode, OFlags};
        let fd = rustix::fs::open(
            dir,
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map_err(io::Error::from)?;
        match File::from(fd).sync_all() {
            Ok(()) => Ok(()),
            Err(e) if is_durability_unsupported(&e) => Ok(()),
            Err(e) => Err(e),
        }
    }
    #[cfg(not(unix))]
    {
        let _ = dir;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn atomic_write_0600_retries_and_exhausts_on_already_exists() {
        let dir = std::env::temp_dir().join(format!(
            "gbrain-p4-atomic-retry-{}-{}",
            std::process::id(),
            now_utc_us()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let pid = std::process::id();
        let fixed_ts = 1_700_000_000_000_i64;
        let target = dir.join(DIRTY_MARKER_FILE_NAME);

        let seq_ok = AtomicU64::new(1);
        fs::write(
            dir.join(format!(".tmp-{pid}-{fixed_ts}-1-{DIRTY_MARKER_FILE_NAME}")),
            b"orphan",
        )
        .unwrap();
        atomic_write_0600_with_seq(&dir, &target, b"pid=1\n", fixed_ts, &seq_ok)
            .expect("retry on AlreadyExists must succeed on next seq");
        assert_eq!(fs::read(&target).unwrap(), b"pid=1\n");

        let seq_exhaust = AtomicU64::new(100);
        for s in 100..164 {
            fs::write(
                dir.join(format!(
                    ".tmp-{pid}-{fixed_ts}-{s}-{DIRTY_MARKER_FILE_NAME}"
                )),
                b"orphan",
            )
            .unwrap();
        }
        let err = atomic_write_0600_with_seq(&dir, &target, b"pid=2\n", fixed_ts, &seq_exhaust)
            .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::AlreadyExists);

        let _ = fs::remove_dir_all(&dir);
    }
}
