#![forbid(unsafe_code)]

use gbrain_contract::{CrashFailpoint, DurableFs};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs::{DirBuilder, File, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, FileExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::Duration;

static NEXT_TMP_SEQ: AtomicU64 = AtomicU64::new(1);
static FAILPOINT_TARGET: OnceLock<Option<String>> = OnceLock::new();

/// Deterministic failpoint hook driven by `GBRAIN_CRASH_FAILPOINT=<name>`.
/// Prints `FAILPOINT_READY:<name>` to stdout, flushes, and pauses so a parent
/// harness can deliver `SIGKILL` with zero timing races.
pub struct CrashFailpointHook;

pub fn trigger_failpoint(fp: CrashFailpoint) {
    let target = FAILPOINT_TARGET.get_or_init(|| std::env::var("GBRAIN_CRASH_FAILPOINT").ok());
    if target.as_deref() == Some(fp.as_str()) {
        let mut out = io::stdout().lock();
        let _ = writeln!(out, "FAILPOINT_READY:{}", fp.as_str());
        let _ = out.flush();
        // Sleep until SIGKILL terminates this process
        loop {
            std::thread::sleep(Duration::from_secs(60));
        }
    }
}

pub const FD_CACHE_MAX_ENTRIES: usize = 64;

/// Production pure-safe `DurableFs` backed by `FileExt::{read_at, write_all_at}`,
/// `rustix::fs::fallocate` + zero-fill preallocation, and strict no-swallow `fdatasync` / `F_FULLFSYNC`.
#[derive(Debug)]
pub struct OsDurableFs {
    root: PathBuf,
    fd_cache: RwLock<HashMap<PathBuf, (Arc<File>, AtomicU64)>>,
    fd_cache_tick: AtomicU64,
}

impl OsDurableFs {
    pub fn new(root: impl AsRef<Path>) -> io::Result<Self> {
        let root = root.as_ref().to_path_buf();
        let existed = root.exists();
        if !existed {
            DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(&root)?;
            std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700))?;
        }
        Ok(Self {
            root,
            fd_cache: RwLock::new(HashMap::new()),
            fd_cache_tick: AtomicU64::new(1),
        })
    }

    /// Returns the number of currently cached open file descriptors.
    pub fn cached_fd_count(&self) -> usize {
        self.fd_cache.read().unwrap().len()
    }

    fn get_or_open_rw(&self, path: &Path) -> io::Result<Arc<File>> {
        if let Some((f, tick)) = self.fd_cache.read().unwrap().get(path) {
            tick.store(
                self.fd_cache_tick.fetch_add(1, Ordering::Relaxed),
                Ordering::Relaxed,
            );
            return Ok(Arc::clone(f));
        }
        // Hold fd_cache write lock across open_rw so concurrent atomic_rename/remove_file
        // cannot unlink the inode between open and cache insertion.
        let mut w = self.fd_cache.write().unwrap();
        if let Some((f, tick)) = w.get(path) {
            tick.store(
                self.fd_cache_tick.fetch_add(1, Ordering::Relaxed),
                Ordering::Relaxed,
            );
            return Ok(Arc::clone(f));
        }
        let f = Arc::new(self.open_rw(path)?);
        while w.len() >= FD_CACHE_MAX_ENTRIES {
            // Evict least-recently-used non-WAL entry first, falling back to overall LRU.
            let victim = w
                .iter()
                .filter(|(k, _)| !k.to_string_lossy().contains("/wal/wal-"))
                .min_by_key(|(_, (_, t))| t.load(Ordering::Relaxed))
                .or_else(|| w.iter().min_by_key(|(_, (_, t))| t.load(Ordering::Relaxed)))
                .map(|(k, _)| k.clone());
            if let Some(v) = victim {
                w.remove(&v);
            } else {
                break;
            }
        }
        let now_tick = self.fd_cache_tick.fetch_add(1, Ordering::Relaxed);
        w.insert(
            path.to_path_buf(),
            (Arc::clone(&f), AtomicU64::new(now_tick)),
        );
        Ok(f)
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    fn resolve(&self, rel: &Path) -> io::Result<PathBuf> {
        if rel.is_absolute() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "DurableFs paths must be relative to store root",
            ));
        }
        for comp in rel.components() {
            if matches!(comp, std::path::Component::ParentDir) {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "path traversal outside store root refused",
                ));
            }
        }
        Ok(self.root.join(rel))
    }

    fn ensure_dir_durable(&self, dir_abs: &Path) -> io::Result<()> {
        if dir_abs.exists() {
            return Ok(());
        }
        let mut missing: Vec<PathBuf> = Vec::new();
        let mut cur = dir_abs.to_path_buf();
        while !cur.exists() {
            missing.push(cur.clone());
            match cur.parent() {
                Some(p) if p.starts_with(&self.root) => cur = p.to_path_buf(),
                _ => break,
            }
        }
        for d in missing.iter().rev() {
            match DirBuilder::new().mode(0o700).create(d) {
                Ok(()) => {}
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
                Err(e) => return Err(e),
            }
            std::fs::set_permissions(d, std::fs::Permissions::from_mode(0o700))?;
            sync_dir_strict(d)?;
            if let Some(p) = d.parent()
                && p.starts_with(&self.root)
            {
                sync_dir_strict(p)?;
            }
        }
        Ok(())
    }

    fn open_rw(&self, path: &Path) -> io::Result<File> {
        if let Some(parent) = path.parent() {
            self.ensure_dir_durable(parent)?;
        }
        let f = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(path)?;
        f.set_permissions(std::fs::Permissions::from_mode(0o600))?;
        Ok(f)
    }

    /// Writes a `0600` marker file atomically (used for `poison.marker`).
    pub fn write_atomic_0600(&self, rel: &Path, data: &[u8]) -> io::Result<()> {
        let seq = NEXT_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp_name = format!(
            "{}.tmp.{}.{}",
            rel.file_name().and_then(|s| s.to_str()).unwrap_or("tmp"),
            std::process::id(),
            seq
        );
        let tmp_rel = rel.with_file_name(tmp_name);
        let tmp_path = self.resolve(&tmp_rel)?;
        if let Some(parent) = tmp_path.parent() {
            self.ensure_dir_durable(parent)?;
        }
        let write_res = (|| -> io::Result<()> {
            let mut f = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&tmp_path)?;
            f.set_permissions(std::fs::Permissions::from_mode(0o600))?;
            f.write_all(data)?;
            sync_file_strict(&f)?;
            Ok(())
        })();
        if let Err(e) = write_res {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(e);
        }
        if let Err(e) = self.atomic_rename(&tmp_rel, rel) {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(e);
        }
        let parent_rel = rel.parent().unwrap_or_else(|| Path::new(""));
        self.sync_dir(parent_rel)?;
        Ok(())
    }
}

/// Strict file durability barrier: macOS `F_FULLFSYNC` via `rustix::fs::fcntl_fullfsync`,
/// Linux `fdatasync(2)` without swallowing errors.
pub fn sync_file_strict(file: &File) -> io::Result<()> {
    #[cfg(target_os = "macos")]
    {
        rustix::fs::fcntl_fullfsync(file)
            .map_err(|e| io::Error::from_raw_os_error(e.raw_os_error()))
    }
    #[cfg(not(target_os = "macos"))]
    {
        // On Linux this calls fdatasync(2) and NEVER swallows ENOTSUP/EIO/EINVAL.
        file.sync_data()
    }
}

/// Strict directory durability barrier: macOS `F_FULLFSYNC` via `rustix::fs::fcntl_fullfsync`
/// on the directory fd (aligned with `sync_file_strict`), Linux `fsync(2)` via `sync_all()`
/// without swallowing errors.
pub fn sync_dir_strict(path: &Path) -> io::Result<()> {
    let dir = File::open(path)?;
    #[cfg(target_os = "macos")]
    {
        rustix::fs::fcntl_fullfsync(&dir)
            .map_err(|e| io::Error::from_raw_os_error(e.raw_os_error()))
    }
    #[cfg(not(target_os = "macos"))]
    {
        dir.sync_all()
    }
}

impl DurableFs for OsDurableFs {
    fn preallocate_file(&self, rel_path: &Path, size_bytes: u64) -> io::Result<()> {
        let path = self.resolve(rel_path)?;
        let file = self.open_rw(&path)?;
        // Reserve contiguous extents first when supported (Linux ext4/xfs)
        #[cfg(target_os = "linux")]
        {
            let _ =
                rustix::fs::fallocate(&file, rustix::fs::FallocateFlags::empty(), 0, size_bytes);
        }
        // Zero-fill so ext4 converts unwritten extents to written upfront,
        // eliminating per-append jbd2 extent-tree journal updates.
        const CHUNK: usize = 256 * 1024;
        let zeros = vec![0_u8; CHUNK];
        let mut off: u64 = 0;
        while off < size_bytes {
            let n = ((size_bytes - off) as usize).min(CHUNK);
            file.write_all_at(&zeros[..n], off)?;
            off += n as u64;
        }
        file.set_len(size_bytes)?;
        sync_file_strict(&file)?;
        if let Some(parent_rel) = rel_path.parent() {
            self.sync_dir(parent_rel)?;
        }
        Ok(())
    }

    fn write_at(&self, rel_path: &Path, offset: u64, data: &[u8]) -> io::Result<()> {
        let path = self.resolve(rel_path)?;
        let file = self.get_or_open_rw(&path)?;
        file.write_all_at(data, offset)
    }

    fn read_at(&self, rel_path: &Path, offset: u64, buf: &mut [u8]) -> io::Result<usize> {
        let path = self.resolve(rel_path)?;
        let file = File::open(&path)?;
        let mut done = 0;
        while done < buf.len() {
            match file.read_at(&mut buf[done..], offset + done as u64) {
                Ok(0) => break,
                Ok(n) => done += n,
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(e) => return Err(e),
            }
        }
        Ok(done)
    }

    fn read_all(&self, rel_path: &Path) -> io::Result<Vec<u8>> {
        let path = self.resolve(rel_path)?;
        std::fs::read(&path)
    }

    fn set_len(&self, rel_path: &Path, len: u64) -> io::Result<()> {
        let path = self.resolve(rel_path)?;
        let file = self.open_rw(&path)?;
        file.set_len(len)
    }

    fn file_len(&self, rel_path: &Path) -> io::Result<u64> {
        let path = self.resolve(rel_path)?;
        Ok(std::fs::metadata(&path)?.len())
    }

    fn full_sync_file(&self, rel_path: &Path) -> io::Result<()> {
        let path = self.resolve(rel_path)?;
        let cached = {
            let r = self.fd_cache.read().unwrap();
            r.get(&path).map(|(file, tick)| {
                tick.store(
                    self.fd_cache_tick.fetch_add(1, Ordering::Relaxed),
                    Ordering::Relaxed,
                );
                Arc::clone(file)
            })
        };
        if let Some(file) = cached {
            return sync_file_strict(&file);
        }
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .open(&path)
            .or_else(|e| {
                if e.kind() == io::ErrorKind::PermissionDenied {
                    File::open(&path)
                } else {
                    Err(e)
                }
            })?;
        sync_file_strict(&file)
    }

    fn sync_dir(&self, rel_dir: &Path) -> io::Result<()> {
        let path = self.resolve(rel_dir)?;
        self.ensure_dir_durable(&path)?;
        sync_dir_strict(&path)
    }

    fn atomic_rename(&self, from_rel: &Path, to_rel: &Path) -> io::Result<()> {
        let from = self.resolve(from_rel)?;
        let to = self.resolve(to_rel)?;
        if let Some(parent) = to.parent() {
            self.ensure_dir_durable(parent)?;
        }
        let mut w = self.fd_cache.write().unwrap();
        w.remove(&from);
        w.remove(&to);
        std::fs::rename(&from, &to)
    }

    fn remove_file(&self, rel_path: &Path) -> io::Result<()> {
        let path = self.resolve(rel_path)?;
        let mut w = self.fd_cache.write().unwrap();
        w.remove(&path);
        match std::fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e),
        }
    }

    fn list_dir(&self, rel_dir: &Path) -> io::Result<Vec<String>> {
        let path = self.resolve(rel_dir)?;
        let rd = match std::fs::read_dir(&path) {
            Ok(rd) => rd,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(e),
        };
        let mut names = Vec::new();
        for entry in rd {
            let entry = entry?;
            if let Some(s) = entry.file_name().to_str() {
                names.push(s.to_string());
            }
        }
        names.sort();
        Ok(names)
    }

    fn exists(&self, rel_path: &Path) -> bool {
        match self.resolve(rel_path) {
            Ok(p) => match std::fs::symlink_metadata(&p) {
                Ok(_) => true,
                Err(e) if e.kind() == io::ErrorKind::NotFound => false,
                // Fail-closed on EACCES / EIO / ELOOP so callers read and surface the error.
                Err(_) => true,
            },
            Err(_) => false,
        }
    }

    fn evict_cached_fd(&self, rel_path: &Path) {
        if let Ok(path) = self.resolve(rel_path) {
            self.fd_cache.write().unwrap().remove(&path);
        }
    }

    fn write_atomic_0600(&self, rel_path: &Path, data: &[u8]) -> io::Result<()> {
        OsDurableFs::write_atomic_0600(self, rel_path, data)
    }
}

/// Co-clocked in-memory power-loss simulator (`SimDiskFs`) implementing `DurableFs`.
#[derive(Debug, Default)]
struct SimDiskInner {
    /// Durably linked AND data-synced files that survive sudden power loss.
    durable: BTreeMap<String, Vec<u8>>,
    /// Files whose data bytes were flushed via `full_sync_file` (even before parent `sync_dir`).
    synced: BTreeMap<String, Vec<u8>>,
    /// Live page-cache view of all files visible to the running process.
    pending: BTreeMap<String, Vec<u8>>,
    durable_dirs: BTreeSet<String>,
    pending_dirs: BTreeSet<String>,
    last_write: Option<(String, u64, Vec<u8>)>,
    inject_eio: bool,
    inject_enotsup: bool,
    /// Mandatory W1 positive-control switch: when true, `full_sync_file` becomes a no-op!
    skip_fsync_bug: bool,
    sync_count: u64,
}

impl SimDiskInner {
    fn record_parent_dirs(&mut self, rel_key: &str) {
        let mut parts = rel_key.split('/').collect::<Vec<_>>();
        if parts.len() <= 1 {
            return;
        }
        parts.pop();
        let mut acc = String::new();
        for p in parts {
            if p.is_empty() {
                continue;
            }
            if !acc.is_empty() {
                acc.push('/');
            }
            acc.push_str(p);
            self.pending_dirs.insert(acc.clone());
        }
    }

    fn record_dir_path(&mut self, dir_key: &str) {
        if dir_key.is_empty() {
            return;
        }
        let mut acc = String::new();
        for p in dir_key.split('/') {
            if p.is_empty() {
                continue;
            }
            if !acc.is_empty() {
                acc.push('/');
            }
            acc.push_str(p);
            self.pending_dirs.insert(acc.clone());
        }
    }

    fn all_ancestors_durable(&self, rel_key: &str) -> bool {
        let mut parts = rel_key.split('/').collect::<Vec<_>>();
        if parts.len() <= 1 {
            return true;
        }
        parts.pop();
        let mut acc = String::new();
        for p in parts {
            if p.is_empty() {
                continue;
            }
            if !acc.is_empty() {
                acc.push('/');
            }
            acc.push_str(p);
            if !self.durable_dirs.contains(&acc) {
                return false;
            }
        }
        true
    }
}

#[derive(Debug, Default)]
pub struct SimDiskFs {
    inner: Mutex<SimDiskInner>,
}

impl SimDiskFs {
    pub fn new() -> Self {
        Self::default()
    }

    fn key(p: &Path) -> String {
        p.to_string_lossy().trim_start_matches("./").to_string()
    }

    pub fn set_inject_eio(&self, v: bool) {
        self.inner.lock().unwrap().inject_eio = v;
    }

    pub fn set_inject_enotsup(&self, v: bool) {
        self.inner.lock().unwrap().inject_enotsup = v;
    }

    pub fn set_skip_fsync_bug(&self, v: bool) {
        self.inner.lock().unwrap().skip_fsync_bug = v;
    }

    pub fn sync_count(&self) -> u64 {
        self.inner.lock().unwrap().sync_count
    }

    /// Simulates sudden power loss dropping all unsynced dirty page-cache writes and unsynced subdirectories.
    pub fn crash_drop_unsynced(&self) {
        let mut g = self.inner.lock().unwrap();
        let durable_dirs = g.durable_dirs.clone();
        let surviving: BTreeMap<String, Vec<u8>> = g
            .durable
            .iter()
            .filter(|(k, _)| g.all_ancestors_durable(k))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        g.durable = surviving.clone();
        g.synced = surviving.clone();
        g.pending = surviving;
        g.pending_dirs = durable_dirs;
        g.last_write = None;
    }

    /// Simulates a torn last write (only `keep_bytes` of the last write landed on platter).
    pub fn crash_tear_last_write(&self, keep_bytes: usize) {
        let mut g = self.inner.lock().unwrap();
        let last = g.last_write.clone();
        g.pending = g.durable.clone();
        if let Some((k, off, data)) = last {
            let updated = {
                let entry = g.pending.entry(k.clone()).or_default();
                let off = off as usize;
                let tear = keep_bytes.min(data.len());
                if entry.len() < off + tear {
                    entry.resize(off + tear, 0);
                }
                entry[off..off + tear].copy_from_slice(&data[..tear]);
                entry.clone()
            };
            g.durable.insert(k.clone(), updated.clone());
            g.synced.insert(k, updated);
        }
        g.last_write = None;
    }

    /// Simulates flushing a deterministic pseudo-random subset of dirty files on power loss.
    pub fn crash_flush_random_subset(&self, seed: u64) {
        let mut g = self.inner.lock().unwrap();
        let mut state = seed ^ 0x9E37_79B9_7F4A_7C15;
        let pending_keys: Vec<String> = g.pending.keys().cloned().collect();
        for k in pending_keys {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            if (state & 1) == 0
                && let Some(v) = g.pending.get(&k).cloned()
            {
                g.durable.insert(k.clone(), v.clone());
                g.synced.insert(k, v);
            }
        }
        g.pending = g.durable.clone();
        g.last_write = None;
    }
}

impl DurableFs for SimDiskFs {
    fn preallocate_file(&self, rel_path: &Path, size_bytes: u64) -> io::Result<()> {
        let mut g = self.inner.lock().unwrap();
        if g.inject_eio {
            return Err(io::Error::from_raw_os_error(5));
        }
        if g.inject_enotsup {
            return Err(io::Error::new(io::ErrorKind::Unsupported, "ENOTSUP"));
        }
        let k = Self::key(rel_path);
        g.record_parent_dirs(&k);
        let buf = vec![0_u8; size_bytes as usize];
        g.pending.insert(k.clone(), buf.clone());
        if !g.skip_fsync_bug {
            g.synced.insert(k.clone(), buf.clone());
            g.durable.insert(k, buf);
        }
        Ok(())
    }

    fn write_at(&self, rel_path: &Path, offset: u64, data: &[u8]) -> io::Result<()> {
        let mut g = self.inner.lock().unwrap();
        let k = Self::key(rel_path);
        g.record_parent_dirs(&k);
        let entry = g.pending.entry(k.clone()).or_default();
        let off = offset as usize;
        if entry.len() < off + data.len() {
            entry.resize(off + data.len(), 0);
        }
        entry[off..off + data.len()].copy_from_slice(data);
        g.last_write = Some((k, offset, data.to_vec()));
        Ok(())
    }

    fn read_at(&self, rel_path: &Path, offset: u64, buf: &mut [u8]) -> io::Result<usize> {
        let g = self.inner.lock().unwrap();
        let k = Self::key(rel_path);
        let data = g
            .pending
            .get(&k)
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, k))?;
        let off = offset as usize;
        if off >= data.len() {
            return Ok(0);
        }
        let n = buf.len().min(data.len() - off);
        buf[..n].copy_from_slice(&data[off..off + n]);
        Ok(n)
    }

    fn read_all(&self, rel_path: &Path) -> io::Result<Vec<u8>> {
        let g = self.inner.lock().unwrap();
        let k = Self::key(rel_path);
        g.pending
            .get(&k)
            .cloned()
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, k))
    }

    fn set_len(&self, rel_path: &Path, len: u64) -> io::Result<()> {
        let mut g = self.inner.lock().unwrap();
        let k = Self::key(rel_path);
        let entry = g.pending.entry(k).or_default();
        entry.resize(len as usize, 0);
        Ok(())
    }

    fn file_len(&self, rel_path: &Path) -> io::Result<u64> {
        let g = self.inner.lock().unwrap();
        let k = Self::key(rel_path);
        g.pending
            .get(&k)
            .map(|v| v.len() as u64)
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, k))
    }

    fn full_sync_file(&self, rel_path: &Path) -> io::Result<()> {
        let mut g = self.inner.lock().unwrap();
        if g.inject_eio {
            return Err(io::Error::from_raw_os_error(5)); // EIO
        }
        if g.inject_enotsup {
            return Err(io::Error::new(io::ErrorKind::Unsupported, "ENOTSUP"));
        }
        g.sync_count += 1;
        if g.skip_fsync_bug {
            return Ok(());
        }
        let k = Self::key(rel_path);
        if let Some(v) = g.pending.get(&k).cloned() {
            g.synced.insert(k.clone(), v.clone());
            // Update durable bytes only when the directory entry is already durable (or synced via sync_dir).
            if g.durable.contains_key(&k) {
                g.durable.insert(k, v);
            }
        }
        Ok(())
    }

    fn sync_dir(&self, rel_dir: &Path) -> io::Result<()> {
        let mut g = self.inner.lock().unwrap();
        if g.inject_eio {
            return Err(io::Error::from_raw_os_error(5));
        }
        if g.inject_enotsup {
            return Err(io::Error::new(io::ErrorKind::Unsupported, "ENOTSUP"));
        }
        if g.skip_fsync_bug {
            return Ok(());
        }
        let prefix = Self::key(rel_dir);
        g.record_dir_path(&prefix);
        let prefix_slash = if prefix.is_empty() {
            String::new()
        } else {
            format!("{prefix}/")
        };
        // Commit direct subdirectory entries created under rel_dir
        let child_dirs: Vec<String> = g
            .pending_dirs
            .iter()
            .filter(|d| {
                if prefix.is_empty() {
                    !d.contains('/')
                } else {
                    d.strip_prefix(&prefix_slash)
                        .is_some_and(|rest| !rest.is_empty() && !rest.contains('/'))
                }
            })
            .cloned()
            .collect();
        for cd in child_dirs {
            g.durable_dirs.insert(cd);
        }
        // Commit ONLY directory entries (creations/renames/removals) inside rel_dir using
        // previously data-synced bytes — NEVER flushing unsynced dirty page-cache data!
        let is_direct_entry = |k: &str| -> bool {
            if prefix.is_empty() {
                !k.contains('/')
            } else {
                k.strip_prefix(&prefix_slash)
                    .is_some_and(|rest| !rest.is_empty() && !rest.contains('/'))
            }
        };
        let durable_keys: Vec<String> = g.durable.keys().cloned().collect();
        for dk in durable_keys {
            if is_direct_entry(&dk) && !g.pending.contains_key(&dk) {
                g.durable.remove(&dk);
            }
        }
        let direct_pending_keys: Vec<String> = g
            .pending
            .keys()
            .filter(|k| is_direct_entry(k))
            .cloned()
            .collect();
        for k in direct_pending_keys {
            let synced_bytes = g.synced.get(&k).cloned().unwrap_or_default();
            g.durable.insert(k, synced_bytes);
        }
        Ok(())
    }

    fn atomic_rename(&self, from_rel: &Path, to_rel: &Path) -> io::Result<()> {
        let mut g = self.inner.lock().unwrap();
        let from_k = Self::key(from_rel);
        let to_k = Self::key(to_rel);
        g.record_parent_dirs(&to_k);
        let data = g
            .pending
            .remove(&from_k)
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, from_k.clone()))?;
        g.pending.insert(to_k.clone(), data);
        if let Some(sdata) = g.synced.remove(&from_k) {
            g.synced.insert(to_k, sdata);
        } else {
            g.synced.remove(&to_k);
        }
        Ok(())
    }

    fn remove_file(&self, rel_path: &Path) -> io::Result<()> {
        let mut g = self.inner.lock().unwrap();
        let k = Self::key(rel_path);
        g.pending.remove(&k);
        g.synced.remove(&k);
        Ok(())
    }

    fn list_dir(&self, rel_dir: &Path) -> io::Result<Vec<String>> {
        let g = self.inner.lock().unwrap();
        let prefix = Self::key(rel_dir);
        let prefix_slash = if prefix.is_empty() {
            String::new()
        } else {
            format!("{prefix}/")
        };
        let mut out = Vec::new();
        for k in g.pending.keys() {
            if let Some(rest) = k.strip_prefix(&prefix_slash)
                && !rest.contains('/')
                && !rest.is_empty()
            {
                out.push(rest.to_string());
            }
        }
        out.sort();
        Ok(out)
    }

    fn exists(&self, rel_path: &Path) -> bool {
        let g = self.inner.lock().unwrap();
        g.pending.contains_key(&Self::key(rel_path))
    }
}

#[cfg(test)]
mod macos_fullfsync_tests {
    use super::*;
    use gbrain_contract::DurableFs;

    /// Exercises `OsDurableFs::full_sync_file` and `OsDurableFs::sync_dir` / `sync_dir_strict`
    /// (invoking `fcntl_fullfsync` on macOS and `fdatasync`/`fsync` on Linux) plus error
    /// propagation on missing directories.
    #[test]
    fn macos_fullfsync_file_and_dir_durability() {
        let tmp = std::env::temp_dir().join(format!("gbrain_wal_fullfsync_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let fs = OsDurableFs::new(&tmp).expect("create OsDurableFs");
        fs.write_at(Path::new("nested/wal_probe.bin"), 0, b"durability-payload")
            .expect("write file");
        fs.full_sync_file(Path::new("nested/wal_probe.bin"))
            .expect("full_sync_file must succeed");
        fs.sync_dir(Path::new("nested"))
            .expect("sync_dir must succeed");
        sync_dir_strict(&tmp).expect("sync_dir_strict root must succeed");

        // Error propagation: syncing a non-existent directory must return Err (never swallowed).
        let missing = tmp.join("does_not_exist_dir");
        let err = sync_dir_strict(&missing).expect_err("missing dir must return Err");
        assert_eq!(err.kind(), io::ErrorKind::NotFound);

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
