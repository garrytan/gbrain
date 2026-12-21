#![forbid(unsafe_code)]

use gbrain_contract::{CrashFailpoint, DurableFs};
use std::collections::BTreeMap;
use std::fs::{File, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{FileExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};

static NEXT_TMP_SEQ: AtomicU64 = AtomicU64::new(1);
use std::time::Duration;

/// Deterministic failpoint hook driven by `GBRAIN_CRASH_FAILPOINT=<name>`.
/// Prints `FAILPOINT_READY:<name>` to stdout, flushes, and pauses so a parent
/// harness can deliver `SIGKILL` with zero timing races.
pub struct CrashFailpointHook;

pub fn trigger_failpoint(fp: CrashFailpoint) {
    if let Ok(target) = std::env::var("GBRAIN_CRASH_FAILPOINT")
        && target == fp.as_str() {
            let mut out = io::stdout().lock();
            let _ = writeln!(out, "FAILPOINT_READY:{}", fp.as_str());
            let _ = out.flush();
            // Sleep until SIGKILL terminates this process
            loop {
                std::thread::sleep(Duration::from_secs(60));
            }
        }
}

/// Production pure-safe `DurableFs` backed by `FileExt::{read_at, write_all_at}`,
/// `rustix::fs::fallocate` + zero-fill preallocation, and strict no-swallow `fdatasync` / `F_FULLFSYNC`.
#[derive(Debug)]
pub struct OsDurableFs {
    root: PathBuf,
    fd_cache: RwLock<HashMap<PathBuf, Arc<File>>>,
}

impl OsDurableFs {
    pub fn new(root: impl AsRef<Path>) -> io::Result<Self> {
        let root = root.as_ref().to_path_buf();
        std::fs::create_dir_all(&root)?;
        Ok(Self {
            root,
            fd_cache: RwLock::new(HashMap::new()),
        })
    }

    fn get_or_open_rw(&self, path: &Path) -> io::Result<Arc<File>> {
        if let Some(f) = self.fd_cache.read().unwrap().get(path) {
            return Ok(Arc::clone(f));
        }
        let f = Arc::new(self.open_rw(path)?);
        let mut w = self.fd_cache.write().unwrap();
        if w.len() > 64 {
            w.clear();
        }
        w.insert(path.to_path_buf(), Arc::clone(&f));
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

    fn open_rw(&self, path: &Path) -> io::Result<File> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(path)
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
            std::fs::create_dir_all(parent)?;
        }
        let write_res = (|| -> io::Result<()> {
            let mut f = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&tmp_path)?;
            std::fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(0o600))?;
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
        rustix::fs::fcntl_fullfsync(file).map_err(|e| io::Error::from_raw_os_error(e.raw_os_error()))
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
            let _ = rustix::fs::fallocate(
                &file,
                rustix::fs::FallocateFlags::empty(),
                0,
                size_bytes,
            );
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
            let n = file.read_at(&mut buf[done..], offset + done as u64)?;
            if n == 0 {
                break;
            }
            done += n;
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
        let file = self.get_or_open_rw(&path)?;
        sync_file_strict(&file)
    }

    fn sync_dir(&self, rel_dir: &Path) -> io::Result<()> {
        let path = self.resolve(rel_dir)?;
        std::fs::create_dir_all(&path)?;
        sync_dir_strict(&path)
    }

    fn atomic_rename(&self, from_rel: &Path, to_rel: &Path) -> io::Result<()> {
        let from = self.resolve(from_rel)?;
        let to = self.resolve(to_rel)?;
        if let Some(parent) = to.parent() {
            std::fs::create_dir_all(parent)?;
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
        if !path.exists() {
            return Ok(Vec::new());
        }
        let mut names = Vec::new();
        for entry in std::fs::read_dir(path)? {
            let entry = entry?;
            if let Some(s) = entry.file_name().to_str() {
                names.push(s.to_string());
            }
        }
        names.sort();
        Ok(names)
    }

    fn exists(&self, rel_path: &Path) -> bool {
        self.resolve(rel_path).map(|p| p.exists()).unwrap_or(false)
    }

    fn write_atomic_0600(&self, rel_path: &Path, data: &[u8]) -> io::Result<()> {
        OsDurableFs::write_atomic_0600(self, rel_path, data)
    }
}

/// Co-clocked in-memory power-loss simulator (`SimDiskFs`) implementing `DurableFs`.
#[derive(Debug, Default)]
struct SimDiskInner {
    durable: BTreeMap<String, Vec<u8>>,
    pending: BTreeMap<String, Vec<u8>>,
    last_write: Option<(String, u64, Vec<u8>)>,
    inject_eio: bool,
    inject_enotsup: bool,
    /// Mandatory W1 positive-control switch: when true, `full_sync_file` becomes a no-op!
    skip_fsync_bug: bool,
    sync_count: u64,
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

    /// Simulates sudden power loss dropping all unsynced dirty page-cache writes.
    pub fn crash_drop_unsynced(&self) {
        let mut g = self.inner.lock().unwrap();
        g.pending = g.durable.clone();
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
            g.durable.insert(k, updated);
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
                && let Some(v) = g.pending.get(&k).cloned() {
                    g.durable.insert(k, v);
                }
        }
        g.pending = g.durable.clone();
        g.last_write = None;
    }
}

impl DurableFs for SimDiskFs {
    fn preallocate_file(&self, rel_path: &Path, size_bytes: u64) -> io::Result<()> {
        let mut g = self.inner.lock().unwrap();
        let k = Self::key(rel_path);
        let buf = vec![0_u8; size_bytes as usize];
        g.pending.insert(k.clone(), buf.clone());
        if !g.skip_fsync_bug {
            g.durable.insert(k, buf);
        }
        Ok(())
    }

    fn write_at(&self, rel_path: &Path, offset: u64, data: &[u8]) -> io::Result<()> {
        let mut g = self.inner.lock().unwrap();
        let k = Self::key(rel_path);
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
            g.durable.insert(k, v);
        }
        Ok(())
    }

    fn sync_dir(&self, rel_dir: &Path) -> io::Result<()> {
        let mut g = self.inner.lock().unwrap();
        if g.inject_eio {
            return Err(io::Error::from_raw_os_error(5));
        }
        if g.skip_fsync_bug {
            return Ok(());
        }
        let prefix = Self::key(rel_dir);
        let prefix_slash = if prefix.is_empty() {
            String::new()
        } else {
            format!("{prefix}/")
        };
        // Commit directory-level creations/renames/removals inside rel_dir
        let durable_keys: Vec<String> = g.durable.keys().cloned().collect();
        for dk in durable_keys {
            if (prefix_slash.is_empty() || dk.starts_with(&prefix_slash)) && !g.pending.contains_key(&dk) {
                g.durable.remove(&dk);
            }
        }
        let pending_entries: Vec<(String, Vec<u8>)> = g
            .pending
            .iter()
            .filter(|(k, _)| prefix_slash.is_empty() || k.starts_with(&prefix_slash))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        for (k, v) in pending_entries {
            g.durable.insert(k, v);
        }
        Ok(())
    }

    fn atomic_rename(&self, from_rel: &Path, to_rel: &Path) -> io::Result<()> {
        let mut g = self.inner.lock().unwrap();
        let from_k = Self::key(from_rel);
        let to_k = Self::key(to_rel);
        let data = g
            .pending
            .remove(&from_k)
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, from_k))?;
        g.pending.insert(to_k, data);
        Ok(())
    }

    fn remove_file(&self, rel_path: &Path) -> io::Result<()> {
        let mut g = self.inner.lock().unwrap();
        let k = Self::key(rel_path);
        g.pending.remove(&k);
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
                && !rest.contains('/') && !rest.is_empty() {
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
        let tmp = std::env::temp_dir().join(format!(
            "gbrain_cond_g3_03_fullfsync_{}",
            std::process::id()
        ));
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
