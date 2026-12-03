//! Helpers for the unit tests inside this crate: a store on an in-memory file, so a test can call
//! the `pub(crate)` helpers and hooks that the integration tests in `tests/` cannot reach.

use crate::env::Env;
use crate::kv::FileBackend;
use crate::redb_kv::RedbKv;
use crate::{OpenOptions, Store, SystemEnv};
use std::sync::{Arc, Mutex};

/// A byte file held in memory. Nothing survives the store.
#[derive(Debug, Default)]
struct MemFile(Mutex<Vec<u8>>);

impl FileBackend for MemFile {
    fn size(&self) -> std::io::Result<u64> {
        Ok(self.0.lock().unwrap().len() as u64)
    }
    fn read_at(&self, offset: u64, out: &mut [u8]) -> std::io::Result<()> {
        let data = self.0.lock().unwrap();
        let start = offset as usize;
        let end = start + out.len();
        if end > data.len() {
            return Err(std::io::Error::from(std::io::ErrorKind::UnexpectedEof));
        }
        out.copy_from_slice(&data[start..end]);
        Ok(())
    }
    fn write_at(&self, offset: u64, bytes: &[u8]) -> std::io::Result<()> {
        let mut data = self.0.lock().unwrap();
        let start = offset as usize;
        let end = start + bytes.len();
        if end > data.len() {
            data.resize(end, 0);
        }
        data[start..end].copy_from_slice(bytes);
        Ok(())
    }
    fn set_len(&self, len: u64) -> std::io::Result<()> {
        self.0.lock().unwrap().resize(len as usize, 0);
        Ok(())
    }
    fn sync(&self) -> std::io::Result<()> {
        Ok(())
    }
}

/// An empty record file in memory, to open and reopen a brain on.
pub(crate) fn mem_kv() -> Arc<dyn crate::kv::Kv> {
    Arc::new(RedbKv::open_backend(Box::<MemFile>::default()).unwrap())
}

/// A fresh brain on an in-memory file, with the `default` source.
pub(crate) fn store() -> Store {
    store_on(Arc::new(SystemEnv))
}

/// `store()` with the given clock and identifier source.
pub(crate) fn store_on(env: Arc<dyn crate::env::Env>) -> Store {
    let kv = RedbKv::open_backend(Box::<MemFile>::default()).unwrap();
    Store::open_kv(Arc::new(kv), env, OpenOptions::default()).unwrap()
}

/// A fresh brain on an in-memory file whose clock and ids come from `env`.
pub(crate) fn store_with_env(env: Arc<dyn Env>) -> Store {
    let kv = RedbKv::open_backend(Box::<MemFile>::default()).unwrap();
    Store::open_kv(Arc::new(kv), env, OpenOptions::default()).unwrap()
}

/// The concurrent-writer engine (`OccKv`) on an in-memory file, with no brain in it.
pub(crate) fn occ_kv() -> crate::occ_kv::OccKv {
    let kv = RedbKv::open_backend(Box::<MemFile>::default()).unwrap();
    crate::occ_kv::OccKv::new(kv).unwrap()
}

/// A fresh brain on an in-memory file behind the concurrent-writer engine (`OccKv`), so a write
/// that loses a conflict runs again.
pub(crate) fn occ_store() -> Store {
    Store::open_kv(
        Arc::new(occ_kv()),
        Arc::new(SystemEnv),
        OpenOptions::default(),
    )
    .unwrap()
}

/// An in-memory file whose next `sync` fails once `fail_sync` is set, so a commit fails on its
/// durability step. Clones share the bytes and the switch, so a test can arm it and reopen on it.
#[derive(Debug, Default, Clone)]
pub(crate) struct FlakyFile {
    file: Arc<MemFile>,
    pub(crate) fail_sync: Arc<std::sync::atomic::AtomicBool>,
}

impl FileBackend for FlakyFile {
    fn size(&self) -> std::io::Result<u64> {
        self.file.size()
    }
    fn read_at(&self, offset: u64, out: &mut [u8]) -> std::io::Result<()> {
        self.file.read_at(offset, out)
    }
    fn write_at(&self, offset: u64, bytes: &[u8]) -> std::io::Result<()> {
        self.file.write_at(offset, bytes)
    }
    fn set_len(&self, len: u64) -> std::io::Result<()> {
        self.file.set_len(len)
    }
    fn sync(&self) -> std::io::Result<()> {
        if self
            .fail_sync
            .swap(false, std::sync::atomic::Ordering::SeqCst)
        {
            return Err(std::io::Error::other("injected sync failure"));
        }
        Ok(())
    }
}

/// A brain on `file`: created on first open, opened again on the same bytes after that.
pub(crate) fn store_on_file(file: &FlakyFile) -> Store {
    let kv = RedbKv::open_backend(Box::new(file.clone())).unwrap();
    Store::open_kv(Arc::new(kv), Arc::new(SystemEnv), OpenOptions::default()).unwrap()
}

/// An in-memory file that records which 4 KB pages each write touched, so a test can count the
/// distinct pages one commit writes (the pages its disk sync must make durable). Clones share the
/// bytes and the record.
#[derive(Debug, Default, Clone)]
pub(crate) struct CountingFile {
    file: Arc<MemFile>,
    pages: Arc<Mutex<std::collections::BTreeSet<u64>>>,
}

impl CountingFile {
    /// The distinct 4 KB pages written since the last call, and forgets them.
    pub(crate) fn take_pages(&self) -> usize {
        std::mem::take(&mut *self.pages.lock().unwrap()).len()
    }
}

impl FileBackend for CountingFile {
    fn size(&self) -> std::io::Result<u64> {
        self.file.size()
    }
    fn read_at(&self, offset: u64, out: &mut [u8]) -> std::io::Result<()> {
        self.file.read_at(offset, out)
    }
    fn write_at(&self, offset: u64, bytes: &[u8]) -> std::io::Result<()> {
        if !bytes.is_empty() {
            let mut pages = self.pages.lock().unwrap();
            for page in offset / 4096..=(offset + bytes.len() as u64 - 1) / 4096 {
                pages.insert(page);
            }
        }
        self.file.write_at(offset, bytes)
    }
    fn set_len(&self, len: u64) -> std::io::Result<()> {
        self.file.set_len(len)
    }
    fn sync(&self) -> std::io::Result<()> {
        Ok(())
    }
}

/// A brain on `file`: created on first open, opened again on the same bytes after that.
pub(crate) fn store_on_counting_file(file: &CountingFile) -> Store {
    let kv = RedbKv::open_backend(Box::new(file.clone())).unwrap();
    Store::open_kv(Arc::new(kv), Arc::new(SystemEnv), OpenOptions::default()).unwrap()
}

/// The calls of a write transaction `FaultyKv` can fail.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FaultOp {
    /// `get`, with the key read.
    Get,
    /// `scan`, with the start key.
    Scan,
    /// `put`, with the key written.
    Put,
    /// `delete`, with the key deleted.
    Delete,
    /// `commit`, of a transaction that put a key `fail_on` accepts (the commit fails and the
    /// transaction is dropped, so nothing it wrote is kept).
    Commit,
}

/// A record store whose write transactions fail the way a failing disk does: a call in `ops`
/// inside a write transaction returns `code` once `fail_on` accepts its key (a scan's start
/// key), so a test can make one step of a format upgrade hit an I/O or storage error. Reads
/// through a snapshot, and every other call, go to the wrapped store.
pub(crate) struct FaultyKv {
    pub(crate) inner: Arc<dyn crate::kv::Kv>,
    pub(crate) code: &'static str,
    pub(crate) ops: &'static [FaultOp],
    pub(crate) fail_on: fn(&[u8]) -> bool,
}

struct FaultyWrite {
    inner: Box<dyn crate::kv::KvWrite>,
    code: &'static str,
    ops: &'static [FaultOp],
    fail_on: fn(&[u8]) -> bool,
    /// Whether this transaction put a key `fail_on` accepts (what a `Commit` fault waits for).
    wrote_match: bool,
}

impl FaultyWrite {
    fn check(&self, op: FaultOp, key: &[u8]) -> crate::error::Result<()> {
        if self.ops.contains(&op) && (self.fail_on)(key) {
            return Err(crate::StoreError::new(
                self.code,
                "injected storage failure",
            ));
        }
        Ok(())
    }
}

impl crate::kv::KvRead for FaultyWrite {
    fn get(&self, key: &[u8]) -> crate::Result<Option<Vec<u8>>> {
        self.check(FaultOp::Get, key)?;
        self.inner.get(key)
    }
    fn scan(
        &self,
        start: &[u8],
        end: &[u8],
        reverse: bool,
        f: &mut dyn FnMut(&[u8], &[u8]) -> bool,
    ) -> crate::Result<()> {
        self.check(FaultOp::Scan, start)?;
        self.inner.scan(start, end, reverse, f)
    }
}

impl crate::kv::KvWrite for FaultyWrite {
    fn put(&mut self, key: &[u8], value: &[u8]) -> crate::Result<()> {
        self.check(FaultOp::Put, key)?;
        self.wrote_match |= (self.fail_on)(key);
        self.inner.put(key, value)
    }
    fn delete(&mut self, key: &[u8]) -> crate::error::Result<()> {
        self.check(FaultOp::Delete, key)?;
        self.inner.delete(key)
    }
    fn commit(self: Box<Self>) -> crate::Result<u64> {
        if self.ops.contains(&FaultOp::Commit) && self.wrote_match {
            return Err(crate::StoreError::new(
                self.code,
                "injected storage failure",
            ));
        }
        self.inner.commit()
    }
}

impl crate::kv::Kv for FaultyKv {
    fn snapshot(&self) -> crate::Result<Box<dyn crate::kv::KvRead>> {
        self.inner.snapshot()
    }
    fn versioned_snapshot(&self) -> crate::Result<(Box<dyn crate::kv::KvRead + Send>, u64)> {
        self.inner.versioned_snapshot()
    }
    fn begin_write(&self) -> crate::Result<Box<dyn crate::kv::KvWrite>> {
        self.begin_write_exclusive()
    }
    fn begin_write_exclusive(&self) -> crate::Result<Box<dyn crate::kv::KvWrite>> {
        Ok(Box::new(FaultyWrite {
            inner: self.inner.begin_write_exclusive()?,
            code: self.code,
            ops: self.ops,
            fail_on: self.fail_on,
            wrote_match: false,
        }))
    }
    fn version(&self) -> crate::Result<u64> {
        self.inner.version()
    }
    fn serializes_explicit_transactions(&self) -> bool {
        self.inner.serializes_explicit_transactions()
    }
}

/// A brain behind the concurrent store with the multi-user switch resolved on (optimistic explicit
/// transactions, `transactions.rs`).
pub(crate) fn mu_store() -> Store {
    let kv = RedbKv::open_backend(Box::<MemFile>::default()).unwrap();
    mu_store_over(kv)
}

/// [`mu_store`] on `file`: created on first open, opened again on the same bytes after that.
pub(crate) fn mu_store_on_file(file: &FlakyFile) -> Store {
    let kv = RedbKv::open_backend(Box::new(file.clone())).unwrap();
    mu_store_over(kv)
}

/// [`mu_store`], and the concurrent store under it, so a test can see its key waits.
pub(crate) fn mu_store_and_kv() -> (Store, Arc<crate::occ_kv::OccKv>) {
    let kv = RedbKv::open_backend(Box::<MemFile>::default()).unwrap();
    let occ = Arc::new(crate::occ_kv::OccKv::new(kv).unwrap());
    let store = Store::open_kv(
        occ.clone(),
        Arc::new(SystemEnv),
        OpenOptions {
            multiuser: true,
            ..OpenOptions::default()
        },
    )
    .unwrap();
    (store, occ)
}

fn mu_store_over(kv: RedbKv) -> Store {
    Store::open_kv(
        Arc::new(crate::occ_kv::OccKv::new(kv).unwrap()),
        Arc::new(SystemEnv),
        OpenOptions {
            multiuser: true,
            ..OpenOptions::default()
        },
    )
    .unwrap()
}

/// A multi-user store with the commit log on the concurrent store over an in-memory file, on `env` (the primary
/// fence's unit tests, `primary/tests.rs`).
pub(crate) fn mu_logged_store(env: Arc<dyn Env>) -> Store {
    let kv = RedbKv::open_backend(Box::<MemFile>::default()).unwrap();
    Store::open_kv(
        Arc::new(crate::occ_kv::OccKv::new(kv).unwrap()),
        env,
        OpenOptions {
            multiuser: true,
            keyword_index_builder: false,
            multiuser_writes: crate::MultiUserWrites {
                commit_log: true,
                host_id: Some("d0000000-0000-4000-8000-0000000000d1".into()),
                ..Default::default()
            },
            ..OpenOptions::default()
        },
    )
    .unwrap()
}

/// One counter call, for checking a writer's combined counter operations against the calls made
/// one after the other (`counter_reference`).
#[derive(Clone, Copy, Debug)]
pub(crate) enum CounterCall {
    Add(i64),
    AddOrRemove(i64),
}

impl CounterCall {
    /// Every `Add` and `AddOrRemove` of -2, 0 and 1.
    pub(crate) const ALL: [CounterCall; 6] = [
        CounterCall::Add(-2),
        CounterCall::Add(0),
        CounterCall::Add(1),
        CounterCall::AddOrRemove(-2),
        CounterCall::AddOrRemove(0),
        CounterCall::AddOrRemove(1),
    ];

    pub(crate) fn run(
        self,
        w: &mut dyn crate::kv::KvWrite,
        key: &[u8],
    ) -> crate::error::Result<()> {
        match self {
            CounterCall::Add(d) => w.add_i64(key, d),
            CounterCall::AddOrRemove(d) => w.add_i64_or_remove(key, d),
        }
    }
}

/// The counter after `calls` run one at a time on `start` (`None`: no record); adds wrap, as the
/// store's do.
pub(crate) fn counter_reference(start: Option<i64>, calls: &[CounterCall]) -> Option<i64> {
    calls.iter().fold(start, |value, call| {
        let before = value.unwrap_or(0);
        match *call {
            CounterCall::Add(d) => Some(before.wrapping_add(d)),
            CounterCall::AddOrRemove(d) => Some(before.wrapping_add(d)).filter(|v| *v > 0),
        }
    })
}
