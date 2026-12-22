//! Deterministic simulated block device with `redb::StorageBackend`, shared OS `page_cache`
//! modeling for Linux `fsyncgate`, and `StorageHooks` integration.

use std::collections::BTreeMap;
use std::io;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};

use gbrain_next_storage::{PoisonRecord, StorageHooks};
use redb::{BackendError, StorageBackend};

use crate::rng::SimRng;

/// Simulated disk sector size in bytes.
pub const SECTOR: usize = 512;

/// Power-loss crash behavior applied to unsynced dirty writes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CrashMode {
    /// Drop every write after the last successful `sync`.
    DropUnsynced,
    /// Apply a random prefix of dirty ops and sector-tear the next write.
    TearLast,
    /// Apply an arbitrary random subset of dirty ops (reordered writes).
    Subset,
}

/// Fault-injection parameters for `SimDisk`.
#[derive(Debug, Clone, Copy)]
pub struct FaultPlan {
    /// Per-mille (`0..=1000`) probability of `fsync` returning `EIO`.
    pub fsync_error_pm: u32,
    /// Per-mille (`0..=1000`) probability of `fsync` succeeding without flushing to `durable`.
    pub fsync_lie_pm: u32,
    /// Optional 1-based I/O op counter that triggers an automatic power-loss crash.
    pub crash_at_op: Option<u64>,
    /// Crash behavior used on automatic or default power loss.
    pub crash_mode: CrashMode,
    /// When `true`, `SimStorageHooks::probe_full_sync` returns `ENOTSUP`.
    pub probe_returns_enotsup: bool,
    /// When `true`, `fsync` `EIO` clears dirty flags while leaving stale bytes in `page_cache`.
    pub fsyncgate_clear_dirty_on_eio: bool,
}

impl FaultPlan {
    /// Clean fault plan with zero injected errors or crashes.
    pub const fn none() -> Self {
        Self {
            fsync_error_pm: 0,
            fsync_lie_pm: 0,
            crash_at_op: None,
            crash_mode: CrashMode::DropUnsynced,
            probe_returns_enotsup: false,
            fsyncgate_clear_dirty_on_eio: true,
        }
    }
}

/// Cumulative I/O and fault counters recorded by `SimDisk`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct DiskStats {
    /// Total mutating I/O operations.
    pub io_ops: u64,
    /// Total `write_at` calls.
    pub writes: u64,
    /// Total `sync` calls.
    pub fsyncs: u64,
    /// Total injected `fsync` `EIO` errors.
    pub fsync_errors: u64,
    /// Total injected `fsync` lies.
    pub fsync_lies: u64,
    /// Total simulated crashes.
    pub crashes: u64,
    /// Unsynced writes dropped across crashes.
    pub dropped_writes: u64,
    /// Sector-torn writes across crashes.
    pub torn_writes: u64,
    /// `fadvise_dontneed` page-cache evictions executed.
    pub page_cache_evictions: u64,
    /// Poison artifact writes recorded via `SimStorageHooks`.
    pub poison_writes: u64,
}

#[derive(Clone)]
enum Op {
    Write { offset: usize, data: Vec<u8> },
    SetLen(usize),
}

fn apply(img: &mut Vec<u8>, op: &Op) {
    match op {
        Op::Write { offset, data } => {
            if offset + data.len() > img.len() {
                img.resize(offset + data.len(), 0);
            }
            img[*offset..*offset + data.len()].copy_from_slice(data);
        }
        Op::SetLen(n) => img.resize(*n, 0),
    }
}

#[derive(Default)]
struct FileImage {
    durable: Vec<u8>,
    page_cache: Vec<u8>,
    dirty: Vec<Op>,
}

struct Inner {
    files: BTreeMap<String, FileImage>,
    epoch: u64,
    crashed: bool,
    rng: SimRng,
    plan: FaultPlan,
    stats: DiskStats,
    poison_marker: Option<String>,
    poison_records: Vec<PoisonRecord>,
    dirty_marker: bool,
    dirty_seq: u64,
    recovery_gen: u64,
    init_marker: bool,
}

/// Deterministic in-memory block device modeling physical `durable` storage and OS `page_cache`.
#[derive(Clone)]
pub struct SimDisk(Arc<Mutex<Inner>>);

impl std::fmt::Debug for SimDisk {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SimDisk").finish_non_exhaustive()
    }
}

fn dead_io() -> io::Error {
    io::Error::new(io::ErrorKind::BrokenPipe, "simulated disk crashed")
}

impl SimDisk {
    /// Creates a new empty `SimDisk` seeded by `seed`.
    pub fn new(seed: u64, plan: FaultPlan) -> Self {
        Self(Arc::new(Mutex::new(Inner {
            files: BTreeMap::new(),
            epoch: 0,
            crashed: false,
            rng: SimRng::new(seed ^ 0x51a0_d15c),
            plan,
            stats: DiskStats::default(),
            poison_marker: None,
            poison_records: Vec::new(),
            dirty_marker: false,
            dirty_seq: 0,
            recovery_gen: 0,
            init_marker: false,
        })))
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Opens or creates a `SimFile` handle bound to the current disk epoch.
    pub fn open(&self, name: &str) -> SimFile {
        let mut g = self.lock();
        g.files.entry(name.into()).or_default();
        SimFile {
            disk: self.clone(),
            name: name.into(),
            epoch: g.epoch,
        }
    }
    /// Opens a `redb::StorageBackend` adapter for `name`.
    pub fn open_backend(&self, name: &str) -> SimStorageBackend {
        SimStorageBackend(self.open(name))
    }
    /// Creates `StorageHooks` wired to this `SimDisk` for `name`.
    pub fn storage_hooks(&self, name: &str) -> Arc<SimStorageHooks> {
        Arc::new(SimStorageHooks {
            disk: self.clone(),
            file_name: name.into(),
        })
    }

    /// Returns a snapshot of cumulative disk statistics.
    pub fn stats(&self) -> DiskStats {
        self.lock().stats
    }
    /// Returns whether the disk is currently in a power-lost crashed state.
    pub fn is_crashed(&self) -> bool {
        self.lock().crashed
    }
    /// Updates the active `FaultPlan`.
    pub fn set_plan(&self, plan: FaultPlan) {
        self.lock().plan = plan;
    }
    /// Returns whether `poison.marker` is currently set.
    pub fn has_poison_marker(&self) -> bool {
        self.lock().poison_marker.is_some()
    }
    /// Returns all persisted `PoisonRecord`s.
    pub fn poison_records(&self) -> Vec<PoisonRecord> {
        self.lock().poison_records.clone()
    }
    fn file_bytes(&self, name: &str, durable: bool) -> Vec<u8> {
        self.lock()
            .files
            .get(name)
            .map(|f| if durable { &f.durable } else { &f.page_cache }.clone())
            .unwrap_or_default()
    }
    /// Returns physical `durable` bytes for `name`.
    pub fn durable_bytes(&self, name: &str) -> Vec<u8> {
        self.file_bytes(name, true)
    }
    /// Returns current OS `page_cache` bytes for `name`.
    pub fn page_cache_bytes(&self, name: &str) -> Vec<u8> {
        self.file_bytes(name, false)
    }

    /// Triggers a sudden power-loss crash using the active `FaultPlan::crash_mode`.
    pub fn crash_power_loss(&self) {
        let mut g = self.lock();
        let m = g.plan.crash_mode;
        Self::crash_locked(&mut g, m);
    }
    /// Triggers a sudden power-loss crash using `mode`.
    pub fn crash_power_loss_with(&self, mode: CrashMode) {
        Self::crash_locked(&mut self.lock(), mode);
    }

    fn advance_clear(g: &mut Inner) {
        g.epoch += 1;
        (
            g.plan.crash_at_op,
            g.plan.fsync_error_pm,
            g.plan.fsync_lie_pm,
        ) = (None, 0, 0);
    }

    /// Simulates process crash / exit while OS `page_cache` survives (models Linux `fsyncgate`).
    pub fn crash_process_keep_page_cache(&self) {
        let mut g = self.lock();
        g.stats.crashes += 1;
        Self::advance_clear(&mut g);
    }

    /// Models `posix_fadvise(POSIX_FADV_DONTNEED)`: drops `page_cache` back to `durable`.
    pub fn fadvise_dontneed(&self, name: &str) {
        let mut g = self.lock();
        if let Some(f) = g.files.get_mut(name) {
            f.page_cache = f.durable.clone();
            f.dirty.clear();
        }
        g.stats.page_cache_evictions += 1;
    }

    /// Reboots after power loss, clearing faults and advancing epoch.
    pub fn reboot(&self) {
        let mut g = self.lock();
        for f in g.files.values_mut() {
            f.dirty.clear();
            f.page_cache = f.durable.clone();
        }
        g.crashed = false;
        Self::advance_clear(&mut g);
    }

    fn crash_locked(g: &mut Inner, mode: CrashMode) {
        if g.crashed {
            return;
        }
        let Inner {
            files, rng, stats, ..
        } = g;
        for f in files.values_mut() {
            let dirty = std::mem::take(&mut f.dirty);
            match mode {
                CrashMode::DropUnsynced => stats.dropped_writes += dirty.len() as u64,
                CrashMode::TearLast => {
                    let keep = rng.below(dirty.len() + 1);
                    for op in &dirty[..keep] {
                        apply(&mut f.durable, op);
                    }
                    if let Some(Op::Write { offset, data }) = dirty.get(keep) {
                        let cut = rng.below(data.len().div_ceil(SECTOR)) * SECTOR;
                        if cut > 0 {
                            apply(
                                &mut f.durable,
                                &Op::Write {
                                    offset: *offset,
                                    data: data[..cut.min(data.len())].to_vec(),
                                },
                            );
                        }
                        stats.torn_writes += 1;
                    }
                    stats.dropped_writes += (dirty.len() - keep) as u64;
                }
                CrashMode::Subset => {
                    for op in &dirty {
                        if rng.chance(500) {
                            apply(&mut f.durable, op);
                        } else {
                            stats.dropped_writes += 1;
                        }
                    }
                }
            }
            f.page_cache = f.durable.clone();
        }
        g.crashed = true;
        g.stats.crashes += 1;
    }

    fn tick(g: &mut Inner, epoch: u64) -> io::Result<()> {
        if g.crashed || epoch != g.epoch {
            return Err(dead_io());
        }
        g.stats.io_ops += 1;
        if g.plan.crash_at_op == Some(g.stats.io_ops) {
            let m = g.plan.crash_mode;
            Self::crash_locked(g, m);
            return Err(dead_io());
        }
        Ok(())
    }

    fn sync_locked(g: &mut Inner, name: &str, epoch: u64) -> io::Result<()> {
        Self::tick(g, epoch)?;
        g.stats.fsyncs += 1;
        let (epm, lpm, clr) = (
            g.plan.fsync_error_pm,
            g.plan.fsync_lie_pm,
            g.plan.fsyncgate_clear_dirty_on_eio,
        );
        if g.rng.chance(epm) {
            g.stats.fsync_errors += 1;
            if clr && let Some(f) = g.files.get_mut(name) {
                f.dirty.clear();
            }
            return Err(io::Error::from_raw_os_error(5));
        }
        if g.rng.chance(lpm) {
            g.stats.fsync_lies += 1;
            return Ok(());
        }
        if let Some(f) = g.files.get_mut(name) {
            for op in std::mem::take(&mut f.dirty) {
                apply(&mut f.durable, &op);
            }
        }
        Ok(())
    }
}

/// Epoch-bound file handle on `SimDisk`.
#[derive(Clone)]
pub struct SimFile {
    disk: SimDisk,
    name: String,
    epoch: u64,
}

impl std::fmt::Debug for SimFile {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "SimFile({}, epoch {})", self.name, self.epoch)
    }
}

fn to_usize(v: u64) -> io::Result<usize> {
    usize::try_from(v).map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "range"))
}

impl SimFile {
    fn with<R>(&self, f: impl FnOnce(&mut Inner, &str) -> io::Result<R>) -> io::Result<R> {
        let mut g = self.disk.lock();
        if g.crashed || self.epoch != g.epoch {
            return Err(dead_io());
        }
        f(&mut g, &self.name)
    }

    fn push_op(&self, op: Op, is_write: bool) -> io::Result<()> {
        self.with(|g, n| {
            SimDisk::tick(g, self.epoch)?;
            if is_write {
                g.stats.writes += 1;
            }
            let f = g.files.get_mut(n).expect("file");
            apply(&mut f.page_cache, &op);
            f.dirty.push(op);
            Ok(())
        })
    }

    /// Returns file length in the OS `page_cache`.
    pub fn len(&self) -> io::Result<u64> {
        self.with(|g, n| Ok(g.files[n].page_cache.len() as u64))
    }
    /// Returns whether the file is empty.
    pub fn is_empty(&self) -> io::Result<bool> {
        Ok(self.len()? == 0)
    }

    /// Reads bytes from the OS `page_cache`.
    pub fn read_at(&self, offset: u64, out: &mut [u8]) -> io::Result<()> {
        self.with(|g, n| {
            let v = &g.files[n].page_cache;
            let start = to_usize(offset)?;
            let end = start
                .checked_add(out.len())
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "range"))?;
            if end > v.len() {
                return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "EOF"));
            }
            out.copy_from_slice(&v[start..end]);
            Ok(())
        })
    }

    /// Writes bytes into the OS `page_cache` and queues them as dirty.
    pub fn write_at(&self, offset: u64, data: &[u8]) -> io::Result<()> {
        self.push_op(
            Op::Write {
                offset: to_usize(offset)?,
                data: data.to_vec(),
            },
            true,
        )
    }

    /// Resizes the file in `page_cache` and queues the resize as dirty.
    pub fn set_len(&self, len: u64) -> io::Result<()> {
        self.push_op(Op::SetLen(to_usize(len)?), false)
    }

    /// Flushes dirty writes to `durable`, subject to `fsync_error_pm` and `fsync_lie_pm`.
    pub fn sync(&self) -> io::Result<()> {
        self.with(|g, n| SimDisk::sync_locked(g, n, self.epoch))
    }
}

/// `redb 5.0.1` `StorageBackend` adapter backed by `SimFile`.
#[derive(Debug)]
pub struct SimStorageBackend(pub SimFile);

macro_rules! sim_io {
    ($($fn:ident($($a:ident: $t:ty),*) -> $r:ty => $m:ident),+ $(,)?) => { $(
        fn $fn(&self, $($a: $t),*) -> Result<$r, BackendError> { self.0.$m($($a),*).map_err(BackendError::Io) }
    )+ };
}
impl StorageBackend for SimStorageBackend {
    sim_io!(len() -> u64 => len, read(o: u64, out: &mut [u8]) -> () => read_at, set_len(l: u64) -> () => set_len, sync_data() -> () => sync, write(o: u64, d: &[u8]) -> () => write_at);
}

/// `StorageHooks` implementation wired to `SimDisk`.
#[derive(Debug)]
pub struct SimStorageHooks {
    disk: SimDisk,
    file_name: String,
}

macro_rules! sim_flag {
    ($f:ident => $has:ident, $set:ident, $clr:ident) => {
        fn $has(&self) -> io::Result<bool> {
            Ok(self.disk.lock().$f)
        }
        fn $set(&self) -> io::Result<()> {
            self.disk.lock().$f = true;
            Ok(())
        }
        fn $clr(&self) -> io::Result<()> {
            self.disk.lock().$f = false;
            Ok(())
        }
    };
}
impl StorageHooks for SimStorageHooks {
    fn probe_full_sync(&self) -> io::Result<()> {
        if self.disk.lock().plan.probe_returns_enotsup {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "simulated ENOTSUP on probe",
            ));
        }
        Ok(())
    }
    fn evict_page_cache(&self) -> io::Result<()> {
        self.disk.fadvise_dontneed(&self.file_name);
        Ok(())
    }
    fn has_poison_marker(&self) -> io::Result<bool> {
        Ok(self.disk.lock().poison_marker.is_some())
    }
    fn write_poison_artifacts(&self, record: &PoisonRecord) -> io::Result<Option<PathBuf>> {
        let mut g = self.disk.lock();
        g.poison_marker = Some(record.correlation_id.clone());
        g.poison_records.push(record.clone());
        g.stats.poison_writes += 1;
        Ok(Some(PathBuf::from(format!(
            "sim://poison-{}.json",
            record.correlation_id
        ))))
    }
    fn clear_poison_marker(&self) -> io::Result<()> {
        self.disk.lock().poison_marker = None;
        Ok(())
    }
    fn is_writer_lock_held(&self) -> bool {
        false
    }
    fn has_dirty_marker(&self) -> io::Result<bool> {
        Ok(self.disk.lock().dirty_marker)
    }
    fn set_dirty_marker(&self) -> io::Result<()> {
        let mut g = self.disk.lock();
        g.dirty_seq = g.dirty_seq.saturating_add(1);
        g.dirty_marker = true;
        Ok(())
    }
    fn clear_dirty_marker(&self) -> io::Result<()> {
        self.disk.lock().dirty_marker = false;
        Ok(())
    }
    fn poison_marker_fingerprint(&self) -> io::Result<Option<String>> {
        Ok(self.disk.lock().poison_marker.clone())
    }
    fn dirty_marker_fingerprint(&self) -> io::Result<Option<String>> {
        let g = self.disk.lock();
        Ok(if g.dirty_marker {
            Some(format!("sim-dirty-{}", g.dirty_seq))
        } else {
            None
        })
    }
    fn recovery_generation(&self) -> io::Result<u64> {
        Ok(self.disk.lock().recovery_gen)
    }
    fn bump_recovery_generation(&self) -> io::Result<u64> {
        let mut g = self.disk.lock();
        g.recovery_gen = g.recovery_gen.saturating_add(1);
        Ok(g.recovery_gen)
    }
    sim_flag!(init_marker => has_init_marker, set_init_marker, clear_init_marker);
}
