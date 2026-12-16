//! Open-time durability probing, zero-`unsafe` `flock` single-writer locking,
//! `fadvise(DontNeed)` universal reopen barrier (`d33`), and atomic `0600` poison artifacts.

use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use rustix::fs::{FlockOperation, flock};
use rustix::io::Errno;
use serde::{Deserialize, Serialize};

use crate::error::{PoisonRecord, StorageError, StoreUnreadableReason};

/// Authoritative `redb` store filename.
pub const STORE_FILE_NAME: &str = "store.redb";
/// Single-writer non-blocking `flock` filename.
pub const OWNER_LOCK_FILE_NAME: &str = ".gbrain-owner.lock";
/// `fsyncgate` poison marker filename.
pub const POISON_MARKER_FILE_NAME: &str = "poison.marker";
/// Unclean-close marker filename held while a `ReadWrite` handle is active.
pub const DIRTY_MARKER_FILE_NAME: &str = ".dirty.marker";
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

/// Generates an opaque correlation id (`gnx-io-<pid>-<seq>`).
pub fn next_correlation_id() -> String {
    format!(
        "gnx-io-{}-{}",
        std::process::id(),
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

/// Returns true iff `err` is `ENOTSUP`/`EOPNOTSUPP`/`EINVAL`/`Unsupported`.
pub fn is_durability_unsupported(err: &io::Error) -> bool {
    err.kind() == io::ErrorKind::Unsupported
        || Errno::from_io_error(err)
            .is_some_and(|e| e == Errno::NOTSUP || e == Errno::OPNOTSUPP || e == Errno::INVAL)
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
}

/// Non-blocking exclusive `flock` guard on `.gbrain-owner.lock`.
#[derive(Debug)]
pub struct OwnerLock {
    _file: File,
}

impl OwnerLock {
    /// Acquires `.gbrain-owner.lock` non-blockingly; fails with `rust_store_locked` if held.
    pub fn acquire(dir: &Path) -> Result<Self, StorageError> {
        let file = open_0600(&dir.join(OWNER_LOCK_FILE_NAME), false)
            .map_err(|e| StorageError::io(format!("open owner lock: {e}")))?;
        match flock(&file, FlockOperation::NonBlockingLockExclusive) {
            Ok(()) => Ok(Self { _file: file }),
            Err(e) if e == Errno::WOULDBLOCK || e == Errno::AGAIN => {
                Err(StorageError::StoreLocked {
                    message: "store is locked by another writer holding .gbrain-owner.lock".into(),
                })
            }
            Err(e) => Err(StorageError::io(format!("flock .gbrain-owner.lock: {e}"))),
        }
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
        f.write_all(b"p")?;
        f.sync_all()?;
        drop(f);
        let _ = fs::remove_file(&p);
        sync_dir(&self.dir)
    }

    fn evict_page_cache(&self) -> io::Result<()> {
        let p = self.dir.join(STORE_FILE_NAME);
        if !p.exists() {
            return Ok(());
        }
        #[cfg(target_os = "linux")]
        {
            let f = OpenOptions::new().read(true).open(&p)?;
            rustix::fs::fadvise(&f, 0, None, rustix::fs::Advice::DontNeed).map_err(io::Error::from)
        }
        #[cfg(not(target_os = "linux"))]
        {
            Ok(())
        }
    }

    fn has_poison_marker(&self) -> io::Result<bool> {
        Ok(self.dir.join(POISON_MARKER_FILE_NAME).exists())
    }

    fn write_poison_artifacts(&self, record: &PoisonRecord) -> io::Result<Option<PathBuf>> {
        let jp = self
            .dir
            .join(format!("poison-{}.json", record.correlation_id));
        let json = serde_json::to_vec_pretty(record).map_err(io::Error::other)?;
        atomic_write_0600(&self.dir, &jp, &json)?;
        let m = format!("{}\n", record.correlation_id);
        atomic_write_0600(
            &self.dir,
            &self.dir.join(POISON_MARKER_FILE_NAME),
            m.as_bytes(),
        )?;
        Ok(Some(jp))
    }
    fn clear_poison_marker(&self) -> io::Result<()> {
        let p = self.dir.join(POISON_MARKER_FILE_NAME);
        if p.exists() {
            fs::remove_file(&p)?;
            sync_dir(&self.dir)?;
        }
        Ok(())
    }
    fn has_dirty_marker(&self) -> io::Result<bool> {
        Ok(self.dir.join(DIRTY_MARKER_FILE_NAME).exists())
    }
    fn set_dirty_marker(&self) -> io::Result<()> {
        let b = format!("pid={}\n", std::process::id());
        atomic_write_0600(
            &self.dir,
            &self.dir.join(DIRTY_MARKER_FILE_NAME),
            b.as_bytes(),
        )
    }
    fn clear_dirty_marker(&self) -> io::Result<()> {
        let p = self.dir.join(DIRTY_MARKER_FILE_NAME);
        if p.exists() {
            fs::remove_file(&p)?;
            sync_dir(&self.dir)?;
        }
        Ok(())
    }

    fn is_writer_lock_held(&self) -> bool {
        let Ok(f) = OpenOptions::new()
            .read(true)
            .open(self.dir.join(OWNER_LOCK_FILE_NAME))
        else {
            return false;
        };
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
            DurabilityMode::FullSync => Err(StorageError::StoreUnreadable {
                reason: StoreUnreadableReason::DurabilityUnsupported,
                message: format!("open-time full-sync probe unsupported ({e}); refusing downgrade"),
                remediation: Some(
                    "opt in explicitly with DurabilityMode::Barrier (durable=false)".into(),
                ),
            }),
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

pub(crate) fn create_store_dir_0700(dir: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        use rustix::fs::{Mode, OFlags};
        use std::os::unix::fs::DirBuilderExt;
        let existed = dir.try_exists()?;
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)?;
        if !existed {
            let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
            let fd = rustix::fs::open(dir, flags, Mode::empty()).map_err(io::Error::from)?;
            tighten_fd_mode(&File::from(fd), 0o700)?;
        }
        Ok(())
    }
    #[cfg(not(unix))]
    fs::create_dir_all(dir)
}

fn open_0600(path: &Path, truncate: bool) -> io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.read(true).write(true).create(true).truncate(truncate);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
    let f = opts.open(path)?;
    #[cfg(unix)]
    tighten_fd_mode(&f, 0o600)?;
    Ok(f)
}

/// Atomically writes `bytes` via a `0600` temp file + sync + rename + dir sync.
pub fn atomic_write_0600(dir: &Path, target: &Path, bytes: &[u8]) -> io::Result<()> {
    let seq = CORRELATION_SEQ.fetch_add(1, Ordering::Relaxed);
    let name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("artifact");
    let tmp = dir.join(format!(".tmp-{}-{seq}-{name}", std::process::id()));
    let mut f = open_0600(&tmp, true)?;
    f.write_all(bytes)?;
    if let Err(e) = f.sync_all()
        && !is_durability_unsupported(&e)
    {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    drop(f);
    fs::rename(&tmp, target)?;
    sync_dir(dir)
}

/// Syncs directory metadata (ignoring `ENOTSUP`/`EINVAL` on filesystems that disallow dir sync).
pub fn sync_dir(dir: &Path) -> io::Result<()> {
    match File::open(dir)?.sync_all() {
        Ok(()) => Ok(()),
        Err(e) if is_durability_unsupported(&e) => Ok(()),
        Err(e) => Err(e),
    }
}
