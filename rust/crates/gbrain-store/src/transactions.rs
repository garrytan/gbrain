//! Transactions and the page-key lock queue (core).
//!
//! Members: transaction, transactionDirect, lockPageKeys. The TypeScript wrapper
//! (`src/core/rust-engine.ts`) owns the callback, the writer gate and the re-entry guard; this file
//! owns what the store does while a transaction is open. The full contract is in
//! `rust/docs/store/transactions.md`.
//!
//! One open transaction is a [`Transaction`]: the store's single write transaction (the `base`,
//! taken with `Kv::begin_write_exclusive`, so it holds the writer until it ends) plus a stack of in-memory
//! layers above it. A [`Store`] bound to a transaction ([`Store::begin_transaction`]) runs every
//! family method against it unchanged:
//!
//! - `Store::write(f)` runs `f` as one statement: a layer is pushed, `f` writes into it, and the
//!   layer merges into the layer below when `f` returns `Ok` and is dropped when it returns `Err`.
//!   A failed statement leaves the transaction usable, as a PGLite savepoint does.
//! - `Store::read()` reads the merged view (statement, then savepoints top down, then the base),
//!   so the transaction reads its own writes.
//! - A savepoint ([`Store::savepoint`]) is another layer. Releasing it merges it into its parent;
//!   rolling it back drops it. Only [`Store::commit_transaction`] calls the record store's commit.
//!
//! Allocators never roll back. A counter is a meta record (`keys::meta`) whose name starts with
//! `next_` and whose value is 8 bytes (the big-endian next id). Ids come from `KvWrite::allocate`,
//! which a bound statement sends straight to the base, under every layer, so dropping a layer
//! does not give its ids back (and, with concurrent writes on, the ids are shared with the other
//! writers). A counter written directly is remembered at its highest value and written back into
//! the layer below when a layer is dropped. When the whole transaction rolls back (or its last
//! handle goes away without ending it), the base write that held the writer puts back every key the
//! transaction wrote, raises every counter it advanced (`KvWrite::raise_counter`) and commits, so
//! the writer is released only after the counters are saved. An id handed out inside a
//! rolled-back transaction is never handed out again, also after a reopen.
//!
//! Keys: `keys::LOCK_QUEUE` (`w`) is reserved for this file. No `w` record is written: a page-key
//! lock is held in memory by the transaction that took it, because an explicit transaction holds
//! the store's writer exclusively (`Kv::begin_write_exclusive`; with concurrent writes on, no
//! other commit lands until it ends), so no other writer can reach a held key before the
//! transaction ends. The tag stays reserved for a lock queue that outlives a transaction; its
//! bytes after the tag are this file's to define then.
//!
//! A scan callback must not call the store: the merged scan holds the transaction's state lock
//! while it runs.
//!
//! Time: a bound store reads one time for the whole transaction, the time it began
//! ([`TransactionClock`]), as PGLite's `now()` returns the transaction's start time. Two rows written
//! in one transaction carry the same `created_at`. Fresh identifiers still come from the brain's
//! own source.

use std::collections::{BTreeMap, BTreeSet};
use std::ops::Bound;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use serde::{Deserialize, Serialize};

use crate::env::Env;
use crate::error::{
    INVALID_STATE, READ_ONLY_TRANSACTION, Result, SOURCE_CHANGED, SOURCE_NOT_FOUND, STORE_CLOSED,
    StoreError,
};
use crate::kv::{Kv, KvRead, KvWrite};
use crate::{Store, keys, sources};

/// The clock of a bound store: the transaction's start time for every read of the time, and the
/// brain's own identifiers.
pub(crate) struct TransactionClock {
    started_us: i64,
    inner: Arc<dyn Env>,
}

impl TransactionClock {
    pub(crate) fn starting_now(inner: Arc<dyn Env>) -> Self {
        TransactionClock {
            started_us: inner.now_micros(),
            inner,
        }
    }
}

impl Env for TransactionClock {
    fn now_micros(&self) -> i64 {
        self.started_us
    }

    /// The moment of the call, never before the transaction's start.
    fn clock_micros(&self) -> i64 {
        self.inner.clock_micros().max(self.started_us)
    }

    fn new_uuid(&self) -> String {
        self.inner.new_uuid()
    }
}

/// Overlay writes: `None` is a delete.
type Writes = BTreeMap<Vec<u8>, Option<Vec<u8>>>;

/// A page key a transaction holds: `(source_id, slug)`. Ordered by source, then slug.
pub type HeldKey = (String, String);

/// One page key to lock, as `lockPageKeys` passes it after its checks (exact source, valid slug).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct PageKeyHint {
    pub source_id: String,
    pub slug: String,
    /// The source incarnation the caller expects. Checked only when the call is `hinted`.
    pub incarnation: Option<String>,
}

#[derive(Default)]
struct Layer {
    writes: Writes,
    locks: BTreeSet<HeldKey>,
}

struct State {
    /// The record store's write transaction. `None` once the transaction has ended.
    base: Option<Box<dyn KvWrite>>,
    /// Page keys held by the transaction itself (taken outside any savepoint).
    root_locks: BTreeSet<HeldKey>,
    savepoints: Vec<Layer>,
    /// The layer of the statement that is running, above every savepoint.
    statement: Option<Layer>,
    /// The highest value each counter took in this transaction.
    counters: BTreeMap<Vec<u8>, u64>,
    /// The highest value each sequence took through `allocate`. Allocations go to the base
    /// directly and never roll back with a layer; only a whole-transaction rollback writes
    /// these forward.
    allocated: BTreeMap<Vec<u8>, u64>,
    /// The value each key held before the transaction first wrote it into the base (`None`:
    /// absent). A rollback that must write sequences forward puts these back in the same base
    /// write, so it never releases the writer before the sequences are saved.
    undo: BTreeMap<Vec<u8>, Option<Vec<u8>>>,
    /// Set when a statement or a savepoint, commit or page-key change panicked, when a statement's
    /// merge into the base failed part way, or when a dropped layer's id counters could not be
    /// written back. From then on every read, write, savepoint and commit refuses (Postgres's
    /// "current transaction is aborted", SQLSTATE 25P02); only a rollback ends the transaction.
    aborted: bool,
    /// The transaction in the brain's record of writes in flight (`write_watch.rs`); released once the transaction has
    /// committed or rolled back. Declared last, so a transaction dropped without an end releases it after its rollback.
    in_flight: Option<crate::write_watch::WatchGuard>,
}

/// An open transaction. Shared by the bound [`Store`] and every reader it hands out.
pub struct Transaction {
    state: Mutex<State>,
    /// Held for a whole statement, savepoint change, commit or rollback, so two of them never
    /// interleave on one layer stack. Readers do not take it.
    exclusive: Mutex<()>,
    kv: Arc<dyn Kv>,
    /// Set at `begin_transaction` or by `set_transaction_read_only`; never cleared while it is open.
    read_only: AtomicBool,
    /// Opened read-only, so it never wrote and its commit writes nothing.
    opened_read_only: bool,
    /// The tag (`thread_tag`) of the thread running a statement, 0 when none runs: a read that
    /// waits for statements to end (`Store::statement_turn`) does not wait for its own.
    statement_thread: AtomicU64,
}

/// A number for the current thread, never 0 and never reused.
fn thread_tag() -> u64 {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    thread_local! {
        static TAG: u64 = NEXT.fetch_add(1, Ordering::SeqCst);
    }
    TAG.with(|tag| *tag)
}

/// A transaction whose handles all went away without a commit or a rollback rolls back the same
/// way, so its ids are written forward before the writer is released.
impl Drop for Transaction {
    fn drop(&mut self) {
        let state = self.state.get_mut().unwrap_or_else(|e| e.into_inner());
        let _ = state.roll_back();
    }
}

fn closed() -> StoreError {
    StoreError::new(STORE_CLOSED, "the transaction has ended")
}

fn aborted() -> StoreError {
    StoreError::new(
        INVALID_STATE,
        "the transaction is aborted: a statement panicked or could not be undone; only a rollback can end it",
    )
}

/// The transaction's exclusive lock for one statement, savepoint change, commit or page-key
/// change ([`Transaction::exclusive`]). A panic that unwinds out of that step drops the running
/// statement's layer and leaves the transaction rollback-only, before the lock is released. That
/// only touches memory: a store call that failed or panicked during the unwind could leave a
/// half-made change or abort the process. The id counters the statement raised stay in
/// `State::counters`, so the rollback writes them forward.
struct Exclusive<'a> {
    tx: &'a Transaction,
    /// The thread was already unwinding when the step began (a call from a `Drop`), so that
    /// panic is not the step's.
    panicking_before: bool,
    /// Declared last: released after `drop` has marked the transaction.
    _lock: MutexGuard<'a, ()>,
}

impl Drop for Exclusive<'_> {
    fn drop(&mut self) {
        if std::thread::panicking() && !self.panicking_before {
            let mut state = lock(&self.tx.state);
            state.statement = None;
            state.aborted = true;
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// A test seam's hook, given the key it runs for and whether the transaction reads as aborted then.
#[cfg(test)]
type MergeSeam = std::cell::RefCell<Option<Box<dyn FnMut(&[u8], bool)>>>;
/// A test seam's hook that may fail, given the key it runs for.
#[cfg(test)]
type FallibleKeySeam = std::cell::RefCell<Option<Box<dyn FnMut(&[u8]) -> Result<()>>>>;

#[cfg(test)]
thread_local! {
    /// Test probe: the most bytes one batch of a merged scan copied on this thread.
    static MAX_BATCH_BYTES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    /// Test probe: the value bytes merged scans copied on this thread, in all.
    pub(crate) static SCAN_VALUE_BYTES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
thread_local! {
    /// Test seam: runs before each write a statement's merge sends to the base, with its key and
    /// the transaction's aborted flag; a test panics from it to stand for a store that panics part
    /// way through the merge.
    static MERGE_BASE_WRITE: MergeSeam = std::cell::RefCell::new(None);
    /// Test seam: runs before each read that writes a counter floor back after a dropped layer; a
    /// test fails or panics from it to stand for a store read that fails there.
    static RESTORE_READ: FallibleKeySeam = std::cell::RefCell::new(None);
    /// Test seam: runs on a reader's thread when `Store::statement_turn` finds a statement of the
    /// transaction running on another thread, just before it waits for it.
    pub(crate) static WAITING_FOR_STATEMENT: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        std::cell::RefCell::new(None);
    /// Test seam: runs on the rolling-back thread right after the rollback releases the writer.
    static ROLLBACK_RELEASED_WRITER: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        std::cell::RefCell::new(None);
    /// Test seam: runs after a commit is durable, just before the seeded format is published; a
    /// test panics from it to stand for a publication that panics.
    static PUBLISH_AFTER_COMMIT: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        std::cell::RefCell::new(None);
}

/// Where a rollback has released the store's writer: the test seam runs here.
fn rollback_released_writer() {
    #[cfg(test)]
    if let Some(hook) = ROLLBACK_RELEASED_WRITER.with(|h| h.borrow_mut().take()) {
        hook();
    }
}

/// True for an allocator record: `M` + `next_...` holding 8 bytes.
fn counter_value(key: &[u8], value: &[u8]) -> Option<u64> {
    if key.first() != Some(&keys::META) || !key[1..].starts_with(b"next_") {
        return None;
    }
    keys::be8(value)
}

/// One layer's writes in a key range, in scan order: a key and its value, `None` for a delete.
type LayerEntries<'a> = Box<dyn Iterator<Item = (&'a Vec<u8>, &'a Option<Vec<u8>>)> + 'a>;

/// The writes of a transaction's overlay layers in one key range, merged in scan order without copying a value: the
/// first layer given (the top one) wins a key several layers wrote. `None` is a delete.
struct Overlay<'a> {
    layers: Vec<std::iter::Peekable<LayerEntries<'a>>>,
    reverse: bool,
}

impl<'a> Overlay<'a> {
    fn new(
        layers: impl Iterator<Item = &'a Layer>,
        start: &[u8],
        end: &[u8],
        reverse: bool,
    ) -> Self {
        let range = (
            Bound::Included(start.to_vec()),
            Bound::Excluded(end.to_vec()),
        );
        let layers = layers
            .map(|layer| {
                let entries = layer.writes.range::<Vec<u8>, _>(range.clone());
                let entries: LayerEntries<'a> = if reverse {
                    Box::new(entries.rev())
                } else {
                    Box::new(entries)
                };
                entries.peekable()
            })
            .collect();
        Overlay { layers, reverse }
    }

    /// The layer holding the next key in scan order (the top one on a tie), if any is left.
    fn leader(&mut self) -> Option<usize> {
        let reverse = self.reverse;
        let mut best: Option<(usize, &'a Vec<u8>)> = None;
        for (i, layer) in self.layers.iter_mut().enumerate() {
            if let Some(&(key, _)) = layer.peek() {
                let first = match best {
                    None => true,
                    Some((_, b)) => {
                        if reverse {
                            key > b
                        } else {
                            key < b
                        }
                    }
                };
                if first {
                    best = Some((i, key));
                }
            }
        }
        best.map(|(i, _)| i)
    }

    /// The next entry in scan order, without consuming it.
    fn peek(&mut self) -> Option<(&'a [u8], Option<&'a [u8]>)> {
        let i = self.leader()?;
        self.layers[i]
            .peek()
            .map(|&(key, value)| (key.as_slice(), value.as_deref()))
    }

    /// Consumes the next key in scan order from every layer that wrote it.
    fn advance(&mut self) {
        let Some(i) = self.leader() else { return };
        let Some(&(key, _)) = self.layers[i].peek() else {
            return;
        };
        for layer in &mut self.layers {
            if layer.peek().is_some_and(|&(k, _)| k == key) {
                layer.next();
            }
        }
    }
}

impl State {
    /// The base, while the transaction is open and not aborted.
    fn base(&self) -> Result<&dyn KvWrite> {
        let base = self.base.as_deref().ok_or_else(closed)?;
        if self.aborted {
            return Err(aborted());
        }
        Ok(base)
    }

    /// The overlay layers, top first.
    fn layers_top_down(&self) -> impl Iterator<Item = &Layer> {
        self.statement.iter().chain(self.savepoints.iter().rev())
    }

    fn get(&self, key: &[u8]) -> Result<Option<Vec<u8>>> {
        let base = self.base()?;
        for layer in self.layers_top_down() {
            if let Some(value) = layer.writes.get(key) {
                return Ok(value.clone());
            }
        }
        base.get(key)
    }

    fn scan(
        &self,
        start: &[u8],
        end: &[u8],
        reverse: bool,
        f: &mut dyn FnMut(&[u8], &[u8]) -> bool,
    ) -> Result<()> {
        let base = self.base()?;
        if start >= end {
            return Ok(());
        }
        // The overlay entries in range, read in place, the higher layer winning; nothing is copied before `f` runs.
        let mut overlay = Overlay::new(self.layers_top_down(), start, end, reverse);
        if overlay.peek().is_none() {
            return base.scan(start, end, reverse, f);
        }
        // `before(a, b)`: `a` comes first in scan order.
        let before = |a: &[u8], b: &[u8]| if reverse { a > b } else { a < b };
        let mut stopped = false;
        base.scan(start, end, reverse, &mut |key, value| {
            while let Some((k, v)) = overlay.peek()
                && before(k, key)
            {
                overlay.advance();
                if let Some(v) = v
                    && !f(k, v)
                {
                    stopped = true;
                    return false;
                }
            }
            if let Some((k, v)) = overlay.peek()
                && k == key
            {
                overlay.advance();
                return match v {
                    Some(v) => {
                        let go = f(k, v);
                        stopped = !go;
                        go
                    }
                    None => true,
                };
            }
            let go = f(key, value);
            stopped = !go;
            go
        })?;
        if !stopped {
            while let Some((key, value)) = overlay.peek() {
                overlay.advance();
                if let Some(value) = value
                    && !f(key, value)
                {
                    break;
                }
            }
        }
        Ok(())
    }

    /// Writes into the top layer: the statement, else the top savepoint, else the base.
    fn write_top(&mut self, key: &[u8], value: Option<&[u8]>) -> Result<()> {
        self.base()?;
        if let Some(v) = value.and_then(|v| counter_value(key, v)) {
            let seen = self.counters.entry(key.to_vec()).or_insert(v);
            *seen = (*seen).max(v);
        }
        let layer = match self.statement.as_mut() {
            Some(layer) => Some(layer),
            None => self.savepoints.last_mut(),
        };
        match layer {
            Some(layer) => {
                layer.writes.insert(key.to_vec(), value.map(<[u8]>::to_vec));
                Ok(())
            }
            None => self.write_base(key, value),
        }
    }

    /// Writes into the base, first keeping what the key held before (`undo`).
    fn write_base(&mut self, key: &[u8], value: Option<&[u8]>) -> Result<()> {
        self.base()?;
        self.put_base(key, value)
    }

    /// `write_base` without the rollback-only check: `merge_down` marks the transaction aborted
    /// while it merges, and writes through this.
    fn put_base(&mut self, key: &[u8], value: Option<&[u8]>) -> Result<()> {
        let base = self.base.as_mut().ok_or_else(closed)?;
        if !self.undo.contains_key(key) {
            self.undo.insert(key.to_vec(), base.get(key)?);
        }
        match value {
            Some(v) => base.put(key, v),
            None => base.delete(key),
        }
    }

    /// Takes `count` ids from the base's allocator and remembers the highest value the sequence
    /// took, so a rollback writes it forward.
    fn allocate(&mut self, key: &[u8], count: u64) -> Result<u64> {
        self.base()?;
        if self
            .layers_top_down()
            .any(|layer| layer.writes.contains_key(key))
        {
            return Err(StoreError::new(
                INVALID_STATE,
                "an id sequence key was also written directly inside the transaction",
            ));
        }
        let base = self.base.as_mut().ok_or_else(closed)?;
        let first = base.allocate(key, count)?;
        let end = first + count;
        let seen = self.allocated.entry(key.to_vec()).or_insert(end);
        *seen = (*seen).max(end);
        Ok(first)
    }

    /// Merges `layer` into what is now the top (the statement's parent savepoint, or the base). A
    /// merge into the base that fails part way leaves the transaction rollback-only, so the half
    /// of it already in the base is never committed.
    fn merge_down(&mut self, layer: Layer) -> Result<()> {
        if let Some(parent) = self.savepoints.last_mut() {
            parent.writes.extend(layer.writes);
            parent.locks.extend(layer.locks);
            return Ok(());
        }
        self.root_locks.extend(layer.locks);
        self.base()?;
        // Rollback-only until the whole layer is in the base: a store error or a panic part way
        // leaves the base holding only some of the statement's writes, which no commit may keep.
        // The state lock is held for the whole merge, so no other caller sees the mark.
        self.aborted = true;
        for (key, value) in layer.writes {
            #[cfg(test)]
            MERGE_BASE_WRITE.with(|seam| {
                if let Some(seam) = seam.borrow_mut().as_mut() {
                    seam(&key, self.aborted);
                }
            });
            self.put_base(&key, value.as_deref())?;
        }
        self.aborted = false;
        Ok(())
    }

    /// Ends the transaction without keeping its writes. With no sequence to write forward the
    /// base is dropped. Otherwise, in the same base write and so before the writer is released,
    /// every key the transaction wrote gets its earlier value back, every sequence is raised to
    /// the highest value the transaction took, and that write commits: no other writer can take
    /// an id the transaction handed out. Rolling back an ended transaction does nothing.
    fn roll_back(&mut self) -> Result<()> {
        let Some(mut base) = self.base.take() else {
            return Ok(());
        };
        self.savepoints.clear();
        self.statement = None;
        self.aborted = false;
        self.root_locks.clear();
        let undo = std::mem::take(&mut self.undo);
        let mut counters = std::mem::take(&mut self.counters);
        for (key, value) in std::mem::take(&mut self.allocated) {
            let seen = counters.entry(key).or_insert(value);
            *seen = (*seen).max(value);
        }
        if counters.is_empty() {
            return Ok(());
        }
        for (key, before) in undo {
            match before {
                Some(v) => base.put(&key, &v)?,
                None => base.delete(&key)?,
            }
        }
        for (key, value) in counters {
            base.raise_counter(&key, value)?;
        }
        base.commit()?;
        Ok(())
    }

    /// After a layer is dropped: every counter is at least the highest value this transaction
    /// gave it, so an id handed out by the dropped layer is not handed out again. A counter no
    /// open savepoint wrote goes back into the base (kept in `undo`), so a savepoint never holds
    /// it as a direct write and the sequence still allocates. When this fails the transaction is
    /// rollback-only: it might otherwise hand out an id below a counter it raised.
    fn restore_counters(&mut self) -> Result<()> {
        let restored = self.write_counters_back();
        if restored.is_err() {
            self.aborted = true;
        }
        restored
    }

    fn write_counters_back(&mut self) -> Result<()> {
        let counters: Vec<(Vec<u8>, u64)> =
            self.counters.iter().map(|(k, v)| (k.clone(), *v)).collect();
        for (key, value) in counters {
            #[cfg(test)]
            RESTORE_READ.with(|seam| match seam.borrow_mut().as_mut() {
                Some(seam) => seam(&key),
                None => Ok(()),
            })?;
            let visible = self
                .get(&key)?
                .and_then(|bytes| keys::be8(&bytes))
                .unwrap_or(0);
            if visible >= value {
                continue;
            }
            let bytes = value.to_be_bytes();
            if self.layers_top_down().any(|l| l.writes.contains_key(&key)) {
                self.write_top(&key, Some(&bytes))?;
            } else {
                // A raise, not a direct write: an optimistic base refuses to allocate from a
                // sequence key the transaction also wrote directly. Rollback writes counters
                // forward on its own, so no undo entry is needed.
                self.base()?;
                self.base
                    .as_mut()
                    .ok_or_else(closed)?
                    .raise_counter(&key, value)?;
            }
        }
        Ok(())
    }

    fn held(&self) -> Vec<HeldKey> {
        let mut all = self.root_locks.clone();
        for layer in &self.savepoints {
            all.extend(layer.locks.iter().cloned());
        }
        all.into_iter().collect()
    }
}

/// Entries a scan copies out under the state lock before it hands them to the caller.
const SCAN_BATCH: usize = 256;
/// The most bytes of entries one batch of a merged scan copies (a batch always holds at least one entry): a scan over
/// large values, such as segment texts, would otherwise copy `SCAN_BATCH` of them at once.
const SCAN_BATCH_BYTES: usize = 4 * 1024 * 1024;

/// A merged scan that holds the state lock only while it copies a batch of entries, never while
/// `f` runs, so `f` may read through the same transaction (a vector scan reads each take's row).
/// The next batch starts after the last key handed out.
fn scan_unlocked(
    state: &Mutex<State>,
    start: &[u8],
    end: &[u8],
    reverse: bool,
    f: &mut dyn FnMut(&[u8], &[u8]) -> bool,
) -> Result<()> {
    scan_batches(state, start, end, reverse, false, f)
}

/// `scan_unlocked` for a caller that needs only the keys (`KvRead::scan_keys`): a batch copies keys, no value.
fn scan_keys_unlocked(
    state: &Mutex<State>,
    start: &[u8],
    end: &[u8],
    reverse: bool,
    f: &mut dyn FnMut(&[u8]) -> bool,
) -> Result<()> {
    scan_batches(state, start, end, reverse, true, &mut |key, _| f(key))
}

/// Copies a batch of entries under the lock (keys only, with an empty value, when `keys_only`), then hands them to `f`
/// without it.
fn scan_batches(
    state: &Mutex<State>,
    start: &[u8],
    end: &[u8],
    reverse: bool,
    keys_only: bool,
    f: &mut dyn FnMut(&[u8], &[u8]) -> bool,
) -> Result<()> {
    let (mut lo, mut hi) = (start.to_vec(), end.to_vec());
    loop {
        let mut batch: Vec<(Vec<u8>, Vec<u8>)> = Vec::new();
        let mut bytes = 0usize;
        let mut full = false;
        lock(state).scan(&lo, &hi, reverse, &mut |k, v| {
            let v = if keys_only { &[][..] } else { v };
            bytes += k.len() + v.len();
            batch.push((k.to_vec(), v.to_vec()));
            full = batch.len() >= SCAN_BATCH || bytes >= SCAN_BATCH_BYTES;
            #[cfg(test)]
            MAX_BATCH_BYTES.with(|m| m.set(m.get().max(bytes)));
            #[cfg(test)]
            SCAN_VALUE_BYTES.with(|n| n.set(n.get() + v.len()));
            !full
        })?;
        let Some((last, _)) = batch.last() else {
            return Ok(());
        };
        if reverse {
            hi = last.clone();
        } else {
            lo = last.clone();
            lo.push(0);
        }
        for (k, v) in &batch {
            if !f(k, v) {
                return Ok(());
            }
        }
        if !full {
            return Ok(());
        }
    }
}

/// The view a bound store reads through: the transaction's merged state, read under its lock for
/// each call (a scan only while it copies a batch: `scan_unlocked`).
struct TxReader(Arc<Transaction>);

impl KvRead for TxReader {
    fn get(&self, key: &[u8]) -> Result<Option<Vec<u8>>> {
        lock(&self.0.state).get(key)
    }
    fn scan(
        &self,
        start: &[u8],
        end: &[u8],
        reverse: bool,
        f: &mut dyn FnMut(&[u8], &[u8]) -> bool,
    ) -> Result<()> {
        scan_unlocked(&self.0.state, start, end, reverse, f)
    }
    fn scan_keys(
        &self,
        start: &[u8],
        end: &[u8],
        reverse: bool,
        f: &mut dyn FnMut(&[u8]) -> bool,
    ) -> Result<()> {
        scan_keys_unlocked(&self.0.state, start, end, reverse, f)
    }
}

/// The `KvWrite` a statement's closure gets: writes go to the statement layer, reads see the
/// merged view. `commit` is the statement's end, not the caller's to call.
struct StatementWriter<'a>(&'a Transaction);

impl KvRead for StatementWriter<'_> {
    fn get(&self, key: &[u8]) -> Result<Option<Vec<u8>>> {
        lock(&self.0.state).get(key)
    }
    fn scan(
        &self,
        start: &[u8],
        end: &[u8],
        reverse: bool,
        f: &mut dyn FnMut(&[u8], &[u8]) -> bool,
    ) -> Result<()> {
        scan_unlocked(&self.0.state, start, end, reverse, f)
    }
    fn scan_keys(
        &self,
        start: &[u8],
        end: &[u8],
        reverse: bool,
        f: &mut dyn FnMut(&[u8]) -> bool,
    ) -> Result<()> {
        scan_keys_unlocked(&self.0.state, start, end, reverse, f)
    }
}

impl KvWrite for StatementWriter<'_> {
    fn put(&mut self, key: &[u8], value: &[u8]) -> Result<()> {
        lock(&self.0.state).write_top(key, Some(value))
    }
    fn delete(&mut self, key: &[u8]) -> Result<()> {
        lock(&self.0.state).write_top(key, None)
    }
    /// Ids come from the record store's own allocator, under every layer: an allocator never
    /// rolls back, and on a store with concurrent writers the ids are shared with them.
    fn allocate(&mut self, key: &[u8], count: u64) -> Result<u64> {
        lock(&self.0.state).allocate(key, count)
    }
    fn commit(self: Box<Self>) -> Result<u64> {
        Err(StoreError::new(
            INVALID_STATE,
            "a statement inside a transaction commits with the transaction",
        ))
    }
}

impl Transaction {
    pub(crate) fn reader(self: &Arc<Self>) -> Box<dyn KvRead> {
        Box::new(TxReader(self.clone()))
    }

    /// Takes the exclusive lock for one step; a panic out of the step leaves the transaction
    /// rollback-only ([`Exclusive`]).
    fn exclusive(&self) -> Exclusive<'_> {
        let lock = lock(&self.exclusive);
        Exclusive {
            tx: self,
            panicking_before: std::thread::panicking(),
            _lock: lock,
        }
    }

    /// Runs `f` as one statement of the transaction (see the module docs).
    pub(crate) fn statement<T>(&self, f: impl FnOnce(&mut dyn KvWrite) -> Result<T>) -> Result<T> {
        let _exclusive = self.exclusive();
        struct Running<'a>(&'a AtomicU64);
        impl Drop for Running<'_> {
            fn drop(&mut self) {
                self.0.store(0, Ordering::SeqCst);
            }
        }
        self.statement_thread.store(thread_tag(), Ordering::SeqCst);
        let _running = Running(&self.statement_thread);
        {
            let mut state = lock(&self.state);
            state.base()?;
            if self.read_only.load(Ordering::SeqCst) {
                return Err(StoreError::new(
                    READ_ONLY_TRANSACTION,
                    "cannot execute a write in a read-only transaction",
                ));
            }
            state.statement = Some(Layer::default());
        }
        let result = f(&mut StatementWriter(self));
        let mut state = lock(&self.state);
        let Some(layer) = state.statement.take() else {
            return Err(closed());
        };
        match result {
            Ok(value) => {
                state.merge_down(layer)?;
                Ok(value)
            }
            Err(error) => {
                drop(layer);
                if state.base.is_some() {
                    state.restore_counters()?;
                }
                Err(error)
            }
        }
    }
}

impl Store {
    /// On a transaction's store, waits until no statement of the transaction runs on another
    /// thread and holds that turn until the guard drops: statements on one Postgres connection run
    /// one at a time, so a read made of several reads (a vector search) never sees a sibling
    /// statement's writes half made, or writes it then takes back. A read inside a statement on
    /// the statement's own thread does not wait (it sees its own writes, as Postgres does).
    /// `None` on a store with no transaction, whose reads are snapshots.
    pub(crate) fn statement_turn(&self) -> Option<MutexGuard<'_, ()>> {
        let tx = self.bound.as_ref()?;
        if tx.statement_thread.load(Ordering::SeqCst) == thread_tag() {
            return None;
        }
        #[cfg(test)]
        match tx.exclusive.try_lock() {
            Ok(turn) => return Some(turn),
            Err(std::sync::TryLockError::Poisoned(held)) => return Some(held.into_inner()),
            Err(std::sync::TryLockError::WouldBlock) => {
                if let Some(seam) = WAITING_FOR_STATEMENT.with(|seam| seam.borrow_mut().take()) {
                    seam();
                }
            }
        }
        Some(lock(&tx.exclusive))
    }

    fn transaction(&self) -> Result<&Arc<Transaction>> {
        self.bound.as_ref().ok_or_else(|| {
            StoreError::new(INVALID_STATE, "this store is not bound to a transaction")
        })
    }

    /// Opens the write transaction and returns a store bound to it. Waits for the writer (a write
    /// that is already running) before it returns. `read_only` refuses every write with
    /// `read_only_transaction`; it still holds the writer, so its reads see one consistent state.
    pub fn begin_transaction(&self, read_only: bool) -> Result<Store> {
        if self.bound.is_some() {
            return Err(StoreError::new(
                INVALID_STATE,
                "a transaction is already open on this store; nest with a savepoint",
            ));
        }
        let base = self.kv.begin_write_exclusive()?;
        // Noted before the transaction's clock starts, so the start it holds back is never later than the clock's.
        let in_flight = Some(self.writes.begin(self.env.now_micros()));
        let tx = Arc::new(Transaction {
            state: Mutex::new(State {
                base: Some(base),
                root_locks: BTreeSet::new(),
                savepoints: Vec::new(),
                statement: None,
                counters: BTreeMap::new(),
                allocated: BTreeMap::new(),
                undo: BTreeMap::new(),
                aborted: false,
                in_flight,
            }),
            exclusive: Mutex::new(()),
            kv: self.kv.clone(),
            read_only: AtomicBool::new(read_only),
            opened_read_only: read_only,
            statement_thread: AtomicU64::new(0),
        });
        Ok(self.bound_to(tx))
    }

    /// `SET TRANSACTION READ ONLY`: from this call on, the bound transaction refuses every write
    /// with `read_only_transaction`, as Postgres refuses one with SQLSTATE 25006. The writes it
    /// already made stay; it commits nothing more. `store_closed` once the transaction ended.
    pub fn set_transaction_read_only(&self) -> Result<()> {
        let tx = self.transaction()?;
        let _exclusive = lock(&tx.exclusive);
        lock(&tx.state).base()?;
        tx.read_only.store(true, Ordering::SeqCst);
        Ok(())
    }

    /// Checks the bound transaction for a call that reads or writes no record (the transaction
    /// settings): `store_closed` once it has ended, and the aborted error (`invalid_state`) once it
    /// is rollback-only, as a read or write gets. Ok on a store with no transaction. Memory only.
    pub fn check_transaction(&self) -> Result<()> {
        let Some(tx) = self.bound.as_ref() else {
            return Ok(());
        };
        lock(&tx.state).base().map(|_| ())
    }

    /// Makes the bound transaction rollback-only after a member panicked outside its statements
    /// (the binding calls this from its panic boundary, `call_store`): a statement the member ran
    /// before the panic has merged, and nothing after the panic may commit it. Memory only, so it
    /// is safe while the panic unwinds. Does nothing on a store with no transaction or an ended one.
    pub fn abort_after_panic(&self) {
        let Some(tx) = self.bound.as_ref() else {
            return;
        };
        let mut state = lock(&tx.state);
        if state.base.is_some() {
            state.aborted = true;
        }
    }

    /// True while the bound transaction is open.
    pub fn transaction_open(&self) -> bool {
        self.bound
            .as_ref()
            .is_some_and(|tx| lock(&tx.state).base.is_some())
    }

    /// The depth of the innermost open savepoint: 0 outside every savepoint or transaction.
    pub(crate) fn savepoint_depth(&self) -> u32 {
        self.bound
            .as_ref()
            .map_or(0, |tx| lock(&tx.state).savepoints.len() as u32)
    }

    /// Opens a savepoint and returns its depth (1 for the first).
    pub fn savepoint(&self) -> Result<u32> {
        let tx = self.transaction()?;
        let _exclusive = tx.exclusive();
        let mut state = lock(&tx.state);
        state.base()?;
        state.savepoints.push(Layer::default());
        Ok(state.savepoints.len() as u32)
    }

    fn top_savepoint(state: &State, depth: u32) -> Result<()> {
        state.base()?;
        if depth == 0 || state.savepoints.len() as u32 != depth {
            return Err(StoreError::new(
                INVALID_STATE,
                format!(
                    "savepoint {depth} is not the innermost open savepoint ({} open)",
                    state.savepoints.len()
                ),
            ));
        }
        Ok(())
    }

    /// Releases the innermost savepoint: its writes and page keys move to its parent.
    pub fn release_savepoint(&self, depth: u32) -> Result<()> {
        let tx = self.transaction()?;
        let _exclusive = tx.exclusive();
        let mut state = lock(&tx.state);
        Self::top_savepoint(&state, depth)?;
        let layer = state.savepoints.pop().unwrap_or_default();
        state.merge_down(layer)?;
        self.write_context.release_fences(depth);
        Ok(())
    }

    /// Rolls back the innermost savepoint: its writes and page keys are dropped; the counters it
    /// advanced stay advanced.
    pub fn rollback_savepoint(&self, depth: u32) -> Result<()> {
        let tx = self.transaction()?;
        let _exclusive = tx.exclusive();
        let mut state = lock(&tx.state);
        Self::top_savepoint(&state, depth)?;
        state.savepoints.pop();
        self.write_context.roll_back_fences(depth);
        // The dropped writes take the vector generation back with them; the cached index was
        // built from them.
        self.vectors.clear();
        state.restore_counters()
    }

    /// Commits the transaction and returns the commit sequence. Savepoints still open are
    /// released first. A transaction opened read-only commits nothing and returns the current
    /// sequence; one made read-only later commits the writes it made before.
    pub fn commit_transaction(&self) -> Result<u64> {
        let tx = self.transaction()?;
        let _exclusive = tx.exclusive();
        let mut state = lock(&tx.state);
        state.base()?;
        while let Some(layer) = state.savepoints.pop() {
            state.merge_down(layer)?;
        }
        self.prepare_seeded_format(&**state.base.as_ref().ok_or_else(closed)?)?;
        let base = state.base.take().ok_or_else(closed)?;
        state.root_locks.clear();
        state.counters.clear();
        state.allocated.clear();
        state.undo.clear();
        if tx.opened_read_only {
            drop(base);
            state.in_flight = None;
            return tx.kv.version();
        }
        let committed = base.commit();
        // The pages the transaction wrote are visible now (or it failed and wrote none).
        state.in_flight = None;
        let version = committed?;
        // The format-28 rollback barrier was published before base.commit(). This post-commit publication
        // aligns the sidecar and handle with committed records. The commit is durable here, so a failure to write `FORMAT`
        // does not fail it: the handle keeps the number `FORMAT` holds and the next writable open repairs `FORMAT`. A
        // panic there does not fail it either: the caller would roll back a commit that is already durable. The panic's
        // payload is dropped inside its own catch, since a payload's destructor may panic too; the payload that destructor
        // panics with is forgotten, not dropped, since its destructor may panic again and nothing would catch that one.
        let published = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            #[cfg(test)]
            if let Some(seam) = PUBLISH_AFTER_COMMIT.with(|seam| seam.borrow_mut().take()) {
                seam();
            }
            self.publish_seeded_format()
        }));
        if let Err(payload) = published
            && let Err(second) =
                std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || drop(payload)))
        {
            std::mem::forget(second);
        }
        Ok(version)
    }

    /// Rolls the transaction back. Counters it advanced are written forward before the writer is
    /// released (`State::roll_back`), so no id it handed out is reused. Rolling back an ended
    /// transaction is a no-op.
    pub fn rollback_transaction(&self) -> Result<()> {
        let tx = self.transaction()?;
        let _exclusive = lock(&tx.exclusive);
        let ended = {
            let mut state = lock(&tx.state);
            let open = state.base.is_some();
            let result = state.roll_back();
            state.in_flight = None;
            if open {
                self.vectors.clear();
            }
            result
        };
        rollback_released_writer();
        ended
    }

    /// `lockPageKeys` inside a transaction (`pages.rs` keeps the plain key check `lock_page_keys`). `keys` arrive checked, deduplicated and sorted by the
    /// wrapper; keys the transaction already holds may be passed again. Each source must exist
    /// (`source_not_found`, message `Page source does not exist: <id>`); when `hinted`, its
    /// incarnation must match the hint (`source_changed`, message `Page source was recreated:
    /// <id>`). The keys are held by the innermost savepoint (or the transaction) until it ends.
    /// Returns every key the transaction holds, sorted.
    pub fn hold_page_keys(&self, keys: &[PageKeyHint], hinted: bool) -> Result<Vec<HeldKey>> {
        let tx = self.transaction()?;
        let _exclusive = tx.exclusive();
        let mut state = lock(&tx.state);
        state.base()?;
        let mut ordered: Vec<&PageKeyHint> = keys.iter().collect();
        ordered.sort_by(|a, b| (&a.source_id, &a.slug).cmp(&(&b.source_id, &b.slug)));
        // Each source is read once; every key is checked against it, so a later hinted key of a
        // source is held to the same incarnation check as the first.
        let mut incarnations: BTreeMap<&str, String> = BTreeMap::new();
        for key in &ordered {
            if !incarnations.contains_key(key.source_id.as_str()) {
                let record = sources::read_source(&StateRead(&state), &key.source_id)?;
                let Some(record) = record else {
                    return Err(StoreError::new(
                        SOURCE_NOT_FOUND,
                        format!("Page source does not exist: {}", key.source_id),
                    ));
                };
                incarnations.insert(&key.source_id, record.incarnation);
            }
            let incarnation = &incarnations[key.source_id.as_str()];
            if hinted && key.incarnation.as_deref() != Some(incarnation.as_str()) {
                return Err(StoreError::new(
                    SOURCE_CHANGED,
                    format!("Page source was recreated: {}", key.source_id),
                ));
            }
        }
        let held: BTreeSet<HeldKey> = ordered
            .iter()
            .map(|k| (k.source_id.clone(), k.slug.clone()))
            .collect();
        match state.savepoints.last_mut() {
            Some(layer) => layer.locks.extend(held),
            None => state.root_locks.extend(held),
        }
        Ok(state.held())
    }

    /// Every page key the transaction holds, sorted by source then slug.
    pub fn held_page_keys(&self) -> Result<Vec<HeldKey>> {
        let tx = self.transaction()?;
        let state = lock(&tx.state);
        state.base()?;
        Ok(state.held())
    }
}

/// Reads the merged state through a guard the caller already holds.
struct StateRead<'a>(&'a State);

impl KvRead for StateRead<'_> {
    fn get(&self, key: &[u8]) -> Result<Option<Vec<u8>>> {
        self.0.get(key)
    }
    fn scan(
        &self,
        start: &[u8],
        end: &[u8],
        reverse: bool,
        f: &mut dyn FnMut(&[u8], &[u8]) -> bool,
    ) -> Result<()> {
        self.0.scan(start, end, reverse, f)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::STORE_IO;
    use crate::test_support::store;

    fn collect(read: &dyn KvRead, start: &[u8], end: &[u8], reverse: bool) -> Vec<Vec<u8>> {
        let mut out = Vec::new();
        read.scan(start, end, reverse, &mut |k, _| {
            out.push(k.to_vec());
            true
        })
        .unwrap();
        out
    }

    /// MF-2: a scan inside a transaction copies a batch of entries at a time; over large values (segment texts of up to
    /// 1 MiB, twice that as stored hex) a batch of 256 entries would be hundreds of MiB. A batch stops at its byte bound.
    #[test]
    fn a_merged_scan_over_large_values_copies_a_bounded_batch_and_still_visits_every_entry() {
        let s = store();
        let value = vec![7u8; 1024 * 1024];
        s.write(|tx| {
            for i in 0..20u8 {
                tx.put(&[b'y', i], &value)?;
            }
            Ok(())
        })
        .unwrap();
        let t = s.begin_transaction(false).unwrap();
        t.write(|tx| tx.put(b"yz", b"overlay")).unwrap();
        MAX_BATCH_BYTES.with(|m| m.set(0));
        let read = t.read().unwrap();
        let keys = collect(&*read, b"y", b"z", false);
        assert_eq!(keys.len(), 21);
        assert!(keys.windows(2).all(|w| w[0] < w[1]), "in key order");
        let most = MAX_BATCH_BYTES.with(|m| m.get());
        assert!(
            most <= SCAN_BATCH_BYTES + value.len() + 16,
            "a batch copied {most} bytes"
        );
        assert!(most >= SCAN_BATCH_BYTES, "the bound was reached: {most}");
    }

    /// The merged scan reads the transaction's own writes in place, layer by layer (tests/transaction_scan_memory.rs
    /// measures that it copies none of them up front): the top layer wins, a delete hides the key, both directions hold
    /// key order, and a scan that stops early stops.
    #[test]
    fn a_merged_scan_over_writes_in_several_layers_keeps_order_deletes_and_early_stops() {
        let s = store();
        let value = vec![7u8; 1024 * 1024];
        let t = s.begin_transaction(false).unwrap();
        t.write(|tx| {
            for i in 0..10u8 {
                tx.put(&[b'y', i], &value)?;
            }
            Ok(())
        })
        .unwrap();
        t.savepoint().unwrap();
        t.write(|tx| {
            for i in 10..20u8 {
                tx.put(&[b'y', i], &value)?;
            }
            tx.delete(&[b'y', 3])
        })
        .unwrap();
        MAX_BATCH_BYTES.with(|m| m.set(0));
        let read = t.read().unwrap();
        let mut first = Vec::new();
        crate::kv::scan_prefix(&*read, b"y", false, &mut |k, _| {
            first.push(k.to_vec());
            false
        })
        .unwrap();
        assert_eq!(first, vec![vec![b'y', 0]]);
        let keys = collect(&*read, b"y", b"z", false);
        assert_eq!(
            keys.len(),
            19,
            "every write but the deleted one, in key order"
        );
        assert!(keys.windows(2).all(|w| w[0] < w[1]));
        let reversed = collect(&*read, b"y", b"z", true);
        assert_eq!(reversed, keys.iter().rev().cloned().collect::<Vec<_>>());
        let most = MAX_BATCH_BYTES.with(|m| m.get());
        assert!(
            most <= SCAN_BATCH_BYTES + value.len() + 16,
            "a batch copied {most} bytes"
        );
    }

    #[test]
    fn the_merged_scan_interleaves_overlay_and_base_in_both_directions() {
        // Tag `y` holds no record (keys.rs), so a fresh brain's seeded records stay out of the scan.
        let s = store();
        s.write(|tx| {
            for k in [b"ya", b"yc", b"ye"] {
                tx.put(k, b"base")?;
            }
            Ok(())
        })
        .unwrap();
        let t = s.begin_transaction(false).unwrap();
        t.write(|tx| tx.put(b"yb", b"one")).unwrap();
        let depth = t.savepoint().unwrap();
        t.write(|tx| {
            tx.put(b"yd", b"two")?;
            tx.delete(b"yc")?;
            tx.put(b"yf", b"three")
        })
        .unwrap();
        let read = t.read().unwrap();
        let forward = collect(&*read, b"y", b"z", false);
        assert_eq!(
            forward,
            vec![
                b"ya".to_vec(),
                b"yb".to_vec(),
                b"yd".to_vec(),
                b"ye".to_vec(),
                b"yf".to_vec()
            ]
        );
        let mut backward = forward.clone();
        backward.reverse();
        assert_eq!(collect(&*read, b"y", b"z", true), backward);
        // Early stop is honored inside the overlay and inside the base.
        let mut first_two = Vec::new();
        read.scan(b"y", b"z", false, &mut |k, _| {
            first_two.push(k.to_vec());
            first_two.len() < 2
        })
        .unwrap();
        assert_eq!(first_two, vec![b"ya".to_vec(), b"yb".to_vec()]);
        // A range cut excludes overlay keys outside it.
        assert_eq!(
            collect(&*read, b"yc", b"yf", false),
            vec![b"yd".to_vec(), b"ye".to_vec()]
        );
        t.rollback_savepoint(depth).unwrap();
        assert_eq!(
            collect(&*t.read().unwrap(), b"y", b"z", false),
            vec![
                b"ya".to_vec(),
                b"yb".to_vec(),
                b"yc".to_vec(),
                b"ye".to_vec()
            ]
        );
        // Nothing is visible outside before commit; everything after.
        assert_eq!(s.read().unwrap().get(b"yb").unwrap(), None);
        t.commit_transaction().unwrap();
        assert_eq!(s.read().unwrap().get(b"yb").unwrap(), Some(b"one".to_vec()));
        assert_eq!(s.read().unwrap().get(b"yd").unwrap(), None);
    }

    #[test]
    fn a_failed_statement_drops_only_its_own_writes() {
        let s = store();
        let t = s.begin_transaction(false).unwrap();
        t.write(|tx| tx.put(b"xa", b"kept")).unwrap();
        let err = t
            .write(|tx| -> Result<()> {
                tx.put(b"xb", b"lost")?;
                Err(StoreError::invalid("boom"))
            })
            .unwrap_err();
        assert_eq!(err.message, "boom");
        let read = t.read().unwrap();
        assert_eq!(read.get(b"xa").unwrap(), Some(b"kept".to_vec()));
        assert_eq!(read.get(b"xb").unwrap(), None);
        t.commit_transaction().unwrap();
        assert_eq!(
            s.read().unwrap().get(b"xa").unwrap(),
            Some(b"kept".to_vec())
        );
    }

    #[test]
    fn a_counter_never_goes_back_after_a_dropped_layer() {
        let s = store();
        let t = s.begin_transaction(false).unwrap();
        let first = t
            .write(|tx| crate::pages::next_id(tx, "next_probe_id"))
            .unwrap();
        let depth = t.savepoint().unwrap();
        let second = t
            .write(|tx| crate::pages::next_id(tx, "next_probe_id"))
            .unwrap();
        t.rollback_savepoint(depth).unwrap();
        let _ = t.write(|tx| -> Result<()> {
            crate::pages::next_id(tx, "next_probe_id")?;
            Err(StoreError::invalid("boom"))
        });
        let fourth = t
            .write(|tx| crate::pages::next_id(tx, "next_probe_id"))
            .unwrap();
        assert_eq!((first, second, fourth), (1, 2, 4));
        t.rollback_transaction().unwrap();
        let after = s
            .write(|tx| crate::pages::next_id(tx, "next_probe_id"))
            .unwrap();
        assert_eq!(after, 5);
    }

    /// A rollback writes its id sequences forward before it lets another writer in: a writer that
    /// starts the moment the rollback releases the writer never gets an id the rolled-back
    /// transaction handed out.
    #[test]
    fn a_rollback_writes_its_ids_forward_before_another_writer_can_take_one() {
        let s = std::sync::Arc::new(store());
        let t = s.begin_transaction(false).unwrap();
        let handed = t
            .write(|tx| crate::pages::next_id(tx, "next_probe_id"))
            .unwrap();
        let taken = std::sync::Arc::new(std::sync::Mutex::new(None));
        let (other, seen) = (s.clone(), taken.clone());
        ROLLBACK_RELEASED_WRITER.with(|h| {
            *h.borrow_mut() = Some(Box::new(move || {
                let id = other
                    .write(|tx| crate::pages::next_id(tx, "next_probe_id"))
                    .unwrap();
                *seen.lock().unwrap() = Some(id);
            }))
        });
        t.rollback_transaction().unwrap();
        let taken = taken.lock().unwrap().expect("the next writer ran");
        assert!(
            taken > handed,
            "the next writer took id {taken}, which the rolled-back transaction handed out ({handed})"
        );
    }

    /// A transaction whose last handle goes away without a commit or a rollback writes its id
    /// sequences forward too.
    #[test]
    fn a_dropped_transaction_writes_its_ids_forward() {
        let s = store();
        let t = s.begin_transaction(false).unwrap();
        let handed = t
            .write(|tx| crate::pages::next_id(tx, "next_probe_id"))
            .unwrap();
        drop(t);
        let next = s
            .write(|tx| crate::pages::next_id(tx, "next_probe_id"))
            .unwrap();
        assert!(next > handed, "id {next} was handed out again");
    }

    /// True when `f` panicked.
    fn panics<T>(f: impl FnOnce() -> T) -> bool {
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)).is_err()
    }

    /// A statement that panics leaves the transaction rollback-only, as Postgres leaves a
    /// transaction after an error until `ROLLBACK`: no later read on it sees the half-made writes,
    /// no later write, savepoint or commit runs, and the rollback keeps nothing of it.
    #[test]
    fn a_statement_that_panics_makes_the_transaction_rollback_only() {
        let s = store();
        let t = s.begin_transaction(false).unwrap();
        t.write(|tx| tx.put(b"xa", b"kept")).unwrap();
        assert!(panics(|| t.write(|tx| -> Result<()> {
            tx.put(b"xb", b"half")?;
            panic!("a member panics mid-statement")
        })));
        let seen = t.read().and_then(|read| read.get(b"xb"));
        assert!(
            !matches!(seen, Ok(Some(_))),
            "a read after the panic sees the panicked statement's write"
        );
        let read = t.read().and_then(|read| read.get(b"xa"));
        assert_eq!(read.map_err(|e| e.code), Err(INVALID_STATE));
        let write = t.write(|tx| tx.put(b"xc", b"later"));
        assert_eq!(write.map_err(|e| e.code), Err(INVALID_STATE));
        assert_eq!(t.savepoint().map_err(|e| e.code), Err(INVALID_STATE));
        assert_eq!(
            t.commit_transaction().map_err(|e| e.code),
            Err(INVALID_STATE)
        );
        t.rollback_transaction().unwrap();
        let after = s.read().unwrap();
        for key in [b"xa", b"xb", b"xc"] {
            assert_eq!(after.get(key).unwrap(), None);
        }
        s.write(|tx| tx.put(b"xd", b"next")).unwrap();
    }

    /// A panic part way through a statement's merge into the base (the store panics on its second
    /// write) never commits the half of it that reached the base.
    #[test]
    fn a_panic_while_a_statement_merges_into_the_base_commits_none_of_it() {
        let s = store();
        let t = s.begin_transaction(false).unwrap();
        let mut writes = 0;
        MERGE_BASE_WRITE.with(|seam| {
            *seam.borrow_mut() = Some(Box::new(move |_, _| {
                writes += 1;
                if writes == 2 {
                    panic!("the store panics part way through the merge")
                }
            }))
        });
        let panicked = panics(|| {
            t.write(|tx| {
                tx.put(b"ya", b"one")?;
                tx.put(b"yb", b"two")
            })
        });
        MERGE_BASE_WRITE.with(|seam| seam.borrow_mut().take());
        assert!(panicked);
        assert_eq!(
            t.commit_transaction().map_err(|e| e.code),
            Err(INVALID_STATE),
            "a commit after a half-made merge"
        );
        t.rollback_transaction().unwrap();
        let read = s.read().unwrap();
        assert_eq!(
            (read.get(b"ya").unwrap(), read.get(b"yb").unwrap()),
            (None, None)
        );
    }

    /// A failed statement that raised an id counter directly, whose counter cannot be written
    /// back (the read fails), leaves the transaction rollback-only: it never hands out an id below
    /// the counter, and the rollback still raises the counter.
    #[test]
    fn a_counter_that_cannot_be_written_back_makes_the_transaction_rollback_only() {
        let s = store();
        let t = s.begin_transaction(false).unwrap();
        let key = keys::meta("next_probe_id");
        RESTORE_READ.with(|seam| {
            *seam.borrow_mut() = Some(Box::new(|_| {
                Err(StoreError::new(STORE_IO, "the read fails"))
            }))
        });
        let failed = t.write(|tx| -> Result<()> {
            tx.put(&key, &5u64.to_be_bytes())?;
            Err(StoreError::invalid("boom"))
        });
        RESTORE_READ.with(|seam| seam.borrow_mut().take());
        assert!(failed.is_err());
        let next = t.write(|tx| crate::pages::next_id(tx, "next_probe_id"));
        assert!(
            !matches!(next, Ok(id) if id < 5),
            "the transaction handed out {next:?}, below the counter 5 a failed statement raised"
        );
        assert_eq!(
            t.commit_transaction().map_err(|e| e.code),
            Err(INVALID_STATE)
        );
        t.rollback_transaction().unwrap();
        let after = s
            .write(|tx| crate::pages::next_id(tx, "next_probe_id"))
            .unwrap();
        assert!(after >= 5, "id {after} was below the raised counter 5");
    }

    /// A statement that panics makes no store call while the panic unwinds: a store read that
    /// panicked there would abort the process. Its id counters are raised by the rollback.
    #[test]
    fn a_panicking_statement_makes_no_store_call_while_it_unwinds() {
        let s = store();
        let t = s.begin_transaction(false).unwrap();
        let key = keys::meta("next_probe_id");
        RESTORE_READ.with(|seam| {
            *seam.borrow_mut() = Some(Box::new(|_| panic!("a store call while unwinding")))
        });
        let panicked = panics(|| {
            t.write(|tx| -> Result<()> {
                tx.put(&key, &5u64.to_be_bytes())?;
                panic!("a member panics mid-statement")
            })
        });
        RESTORE_READ.with(|seam| seam.borrow_mut().take());
        assert!(panicked);
        t.rollback_transaction().unwrap();
        let after = s
            .write(|tx| crate::pages::next_id(tx, "next_probe_id"))
            .unwrap();
        assert!(after >= 5, "id {after} was below the raised counter 5");
    }

    /// A failed statement inside a savepoint that raised an id counter directly leaves the
    /// sequence usable: the next id comes from at or above the raised counter, and the savepoint
    /// is not left holding the counter as a direct write that refuses later ids.
    #[test]
    fn a_failed_statement_in_a_savepoint_leaves_the_id_sequence_usable() {
        let s = store();
        let t = s.begin_transaction(false).unwrap();
        t.savepoint().unwrap();
        let failed = t.write(|tx| -> Result<()> {
            tx.put(&keys::meta("next_probe_id"), &5u64.to_be_bytes())?;
            Err(StoreError::invalid("boom"))
        });
        assert!(failed.is_err());
        let next = t
            .write(|tx| crate::pages::next_id(tx, "next_probe_id"))
            .unwrap();
        assert!(next >= 5, "id {next} was below the raised counter 5");
        t.commit_transaction().unwrap();
    }

    fn note(title: &str) -> crate::pages::PageInput {
        serde_json::from_value(
            serde_json::json!({"type": "note", "title": title, "compiled_truth": "b"}),
        )
        .unwrap()
    }

    // Why a failed commit cannot hand out a reused id (RA1 fix 8, the failed-commit edge): a
    // commit that fails releases the writer without raising the id sequences, but no writer can
    // use that gap. redb poisons the store on a failed commit, so every later write in the
    // process fails until it is reopened (this test); and the sequence and the rows are written
    // in one commit, so after a reopen the counter matches the stored rows (the next test). A
    // future backend that does not poison the store on a failed commit must revisit this: there,
    // a writer could start in the gap and take an id the failed transaction handed out.
    #[test]
    fn a_failed_commit_poisons_every_later_write_in_the_process() {
        let file = crate::test_support::FlakyFile::default();
        let s = crate::test_support::store_on_file(&file);
        let t = s.begin_transaction(false).unwrap();
        t.put_page("notes/t", &note("t"), &Default::default())
            .unwrap();
        file.fail_sync
            .store(true, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(t.commit_transaction().unwrap_err().code, STORE_IO);
        for _ in 0..2 {
            let refused = s
                .write(|tx| crate::pages::next_id(tx, "next_page_id"))
                .unwrap_err();
            assert_eq!(refused.code, STORE_IO);
            assert!(refused.message.contains("re-open"), "{}", refused.message);
        }
    }

    // See the comment above: the id sequence and the rows commit atomically, so after a reopen a
    // failed commit left both or neither, and the next id follows the stored rows.
    #[test]
    fn after_a_failed_commit_and_a_reopen_the_id_counter_matches_the_stored_rows() {
        let file = crate::test_support::FlakyFile::default();
        let s = crate::test_support::store_on_file(&file);
        let t = s.begin_transaction(false).unwrap();
        let handed = t
            .put_page("notes/t", &note("t"), &Default::default())
            .unwrap()["id"]
            .as_u64()
            .unwrap();
        file.fail_sync
            .store(true, std::sync::atomic::Ordering::SeqCst);
        assert!(t.commit_transaction().is_err());
        drop(t);
        drop(s);
        let s = crate::test_support::store_on_file(&file);
        let stored = s
            .read_page_snapshot("notes/t", &Default::default())
            .unwrap()
            .map(|p| p["page"]["id"].as_u64().unwrap());
        let next = s
            .put_page("notes/o", &note("o"), &Default::default())
            .unwrap()["id"]
            .as_u64()
            .unwrap();
        match stored {
            // The bytes reached the file before the sync failed: the row and its id step are kept.
            Some(id) => assert_eq!((id, next), (handed, handed + 1)),
            // Neither reached it: the id is free again and nothing stored refers to it.
            None => assert_eq!(next, handed),
        }
    }

    #[test]
    fn a_transaction_reads_one_time_its_start_while_the_brain_clock_moves_on() {
        let s = store();
        let t = s.begin_transaction(false).unwrap();
        let started = t.env.now_micros();
        std::thread::sleep(std::time::Duration::from_millis(3));
        assert_eq!(t.env.now_micros(), started);
        assert!(s.env.now_micros() > started);
        assert_ne!(t.env.new_uuid(), t.env.new_uuid());
        t.rollback_transaction().unwrap();
    }

    #[test]
    fn a_read_only_transaction_refuses_writes_and_an_ended_one_is_closed() {
        let s = store();
        let t = s.begin_transaction(true).unwrap();
        assert_eq!(
            t.write(|tx| tx.put(b"xa", b"v")).unwrap_err().code,
            READ_ONLY_TRANSACTION
        );
        assert!(t.read().unwrap().get(b"xa").unwrap().is_none());
        t.commit_transaction().unwrap();
        assert!(!t.transaction_open());
        assert_eq!(t.read().unwrap().get(b"xa").unwrap_err().code, STORE_CLOSED);
        assert_eq!(t.savepoint().unwrap_err().code, STORE_CLOSED);
        t.rollback_transaction().unwrap();
        // The writer was given back: a plain write goes through.
        s.write(|tx| tx.put(b"xa", b"v")).unwrap();
    }

    #[test]
    fn set_transaction_read_only_refuses_later_writes_and_keeps_earlier_ones() {
        let s = store();
        let t = s.begin_transaction(false).unwrap();
        t.write(|tx| tx.put(b"xb", b"before")).unwrap();
        t.set_transaction_read_only().unwrap();
        let refused = t.write(|tx| tx.put(b"xc", b"after")).unwrap_err();
        assert_eq!(refused.code, READ_ONLY_TRANSACTION);
        assert!(t.read().unwrap().get(b"xc").unwrap().is_none());
        t.commit_transaction().unwrap();
        let read = s.read().unwrap();
        assert_eq!(read.get(b"xb").unwrap().as_deref(), Some(&b"before"[..]));
        assert!(read.get(b"xc").unwrap().is_none());
        assert_eq!(
            t.set_transaction_read_only().unwrap_err().code,
            STORE_CLOSED
        );
        assert_eq!(
            s.set_transaction_read_only().unwrap_err().code,
            INVALID_STATE
        );
    }

    #[test]
    fn page_keys_are_held_sorted_and_dropped_with_their_savepoint() {
        let s = store();
        let t = s.begin_transaction(false).unwrap();
        let key = |slug: &str| PageKeyHint {
            source_id: "default".into(),
            slug: slug.into(),
            incarnation: None,
        };
        t.hold_page_keys(&[key("b"), key("a")], false).unwrap();
        let depth = t.savepoint().unwrap();
        let held = t.hold_page_keys(&[key("c")], false).unwrap();
        assert_eq!(
            held.iter().map(|k| k.1.as_str()).collect::<Vec<_>>(),
            ["a", "b", "c"]
        );
        t.rollback_savepoint(depth).unwrap();
        assert_eq!(t.held_page_keys().unwrap().len(), 2);
        let missing = PageKeyHint {
            source_id: "nope".into(),
            ..key("a")
        };
        let err = t.hold_page_keys(&[missing], false).unwrap_err();
        assert_eq!(
            (err.code, err.message.as_str()),
            (SOURCE_NOT_FOUND, "Page source does not exist: nope")
        );
        let stale = PageKeyHint {
            incarnation: Some("old".into()),
            ..key("a")
        };
        assert_eq!(
            t.hold_page_keys(&[stale], true).unwrap_err().code,
            SOURCE_CHANGED
        );
        t.commit_transaction().unwrap();
    }

    /// While a statement merges into the base the transaction reads as aborted, and it reads as
    /// usable again once the merge ends. A panic part way through the merge drops the state lock
    /// before the step's `Exclusive` guard marks the transaction; a reader that takes the state
    /// lock in between must find it aborted, never half of the merge.
    #[test]
    fn a_statement_merging_into_the_base_is_rollback_only_until_the_merge_ends() {
        let s = store();
        let t = s.begin_transaction(false).unwrap();
        let seen = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
        let record = seen.clone();
        MERGE_BASE_WRITE.with(|seam| {
            *seam.borrow_mut() = Some(Box::new(move |_, aborted| {
                record.borrow_mut().push(aborted)
            }))
        });
        let merged = t.write(|tx| {
            tx.put(b"ma", b"one")?;
            tx.put(b"mb", b"two")
        });
        MERGE_BASE_WRITE.with(|seam| seam.borrow_mut().take());
        merged.unwrap();
        assert_eq!(
            *seen.borrow(),
            [true, true],
            "aborted during each base write"
        );
        t.write(|tx| tx.put(b"mc", b"three")).unwrap();
        t.commit_transaction().unwrap();
        let read = s.read().unwrap();
        assert_eq!(read.get(b"mb").unwrap(), Some(b"two".to_vec()));
        assert_eq!(read.get(b"mc").unwrap(), Some(b"three".to_vec()));
    }

    /// A statement whose merge into the base fails with a store error part way (the second key's
    /// write) leaves the transaction rollback-only, so the half already in the base is never
    /// committed, and the rollback keeps none of it.
    #[test]
    fn a_statement_whose_merge_into_the_base_fails_makes_the_transaction_rollback_only() {
        use crate::test_support::{FaultOp, FaultyKv, mem_kv};
        let kv: Arc<dyn Kv> = Arc::new(FaultyKv {
            inner: mem_kv(),
            code: STORE_IO,
            ops: &[FaultOp::Put],
            fail_on: |key| key == b"zb",
        });
        let s = Store::open_kv(
            kv,
            Arc::new(crate::SystemEnv),
            crate::OpenOptions::default(),
        )
        .unwrap();
        let t = s.begin_transaction(false).unwrap();
        let failed = t.write(|tx| {
            tx.put(b"za", b"one")?;
            tx.put(b"zb", b"two")
        });
        assert_eq!(failed.map_err(|e| e.code), Err(STORE_IO));
        let read = t.read().and_then(|read| read.get(b"za"));
        assert_eq!(read.map_err(|e| e.code), Err(INVALID_STATE));
        assert_eq!(
            t.commit_transaction().map_err(|e| e.code),
            Err(INVALID_STATE)
        );
        t.rollback_transaction().unwrap();
        let read = s.read().unwrap();
        assert_eq!(
            (read.get(b"za").unwrap(), read.get(b"zb").unwrap()),
            (None, None)
        );
    }

    /// With concurrent writers on, a failed statement that raised an id counter directly leaves
    /// the sequence usable: the counter goes back to the base as a raise the shared allocator
    /// accepts, not as a direct write that refuses every later id. The next id, inside the
    /// transaction and after it, is at or above the raised counter, also when the shared
    /// allocator already holds a lower value.
    #[test]
    fn with_concurrent_writers_a_failed_statement_leaves_the_id_sequence_usable() {
        let s = crate::test_support::occ_store();
        let earlier = s
            .write(|tx| crate::pages::next_id(tx, "next_probe_id"))
            .unwrap();
        assert!(earlier < 5);
        let t = s.begin_transaction(false).unwrap();
        let failed = t.write(|tx| -> Result<()> {
            tx.put(&keys::meta("next_probe_id"), &5u64.to_be_bytes())?;
            Err(StoreError::invalid("boom"))
        });
        assert!(failed.is_err());
        let next = t.write(|tx| crate::pages::next_id(tx, "next_probe_id"));
        assert!(
            matches!(next, Ok(id) if id >= 5),
            "the next id was {next:?}, not at or above the raised counter 5"
        );
        t.commit_transaction().unwrap();
        let after = s
            .write(|tx| crate::pages::next_id(tx, "next_probe_id"))
            .unwrap();
        assert!(after > next.unwrap(), "id {after} was reused");
    }

    /// With concurrent writers on, an id sequence whose staged floor is the largest id refuses the
    /// next id with `invalid_state` instead of wrapping to zero and handing the same id out again.
    #[test]
    fn with_concurrent_writers_an_exhausted_id_sequence_refuses_instead_of_wrapping() {
        let s = crate::test_support::occ_store();
        let t = s.begin_transaction(false).unwrap();
        let failed = t.write(|tx| -> Result<()> {
            tx.put(&keys::meta("next_probe_id"), &u64::MAX.to_be_bytes())?;
            Err(StoreError::invalid("boom"))
        });
        assert!(failed.is_err());
        for _ in 0..2 {
            let next = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                t.write(|tx| crate::pages::next_id(tx, "next_probe_id"))
            }));
            assert!(
                matches!(&next, Ok(Err(e)) if e.code == crate::error::INVALID_STATE),
                "an exhausted sequence gave {next:?}, not an invalid_state refusal"
            );
        }
        t.rollback_transaction().unwrap();
        // A refused batch leaves the shared counter where it was: the next id follows the last one.
        let key = keys::meta("next_other_id");
        assert_eq!(s.write(|tx| tx.allocate(&key, 1)).unwrap(), 1);
        assert!(s.write(|tx| tx.allocate(&key, u64::MAX)).is_err());
        let next = s
            .write(|tx| crate::pages::next_id(tx, "next_other_id"))
            .unwrap();
        assert_eq!(next, 2, "a refused allocation moved the shared counter");
    }

    /// A panic while the seeded format is published, after the commit is durable, does not fail
    /// the commit: the call returns the commit's sequence, as it does when the publication fails.
    #[test]
    fn a_panic_after_the_commit_is_durable_still_reports_the_commit() {
        let s = store();
        let t = s.begin_transaction(false).unwrap();
        t.write(|tx| tx.put(b"pa", b"kept")).unwrap();
        PUBLISH_AFTER_COMMIT
            .with(|seam| *seam.borrow_mut() = Some(Box::new(|| panic!("the publication panics"))));
        let committed =
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| t.commit_transaction()));
        PUBLISH_AFTER_COMMIT.with(|seam| seam.borrow_mut().take());
        assert!(
            matches!(committed, Ok(Ok(_))),
            "a durable commit was reported as {committed:?}"
        );
        assert_eq!(
            s.read().unwrap().get(b"pa").unwrap(),
            Some(b"kept".to_vec())
        );
    }

    /// A post-commit panic whose payload panics again when it is dropped still reports the commit:
    /// the payload is dropped inside its own catch.
    #[test]
    fn a_post_commit_panic_whose_payload_panics_on_drop_still_reports_the_commit() {
        struct PanicsOnDrop;
        impl Drop for PanicsOnDrop {
            fn drop(&mut self) {
                panic!("the payload panics when it is dropped");
            }
        }
        let s = store();
        let t = s.begin_transaction(false).unwrap();
        t.write(|tx| tx.put(b"pb", b"kept")).unwrap();
        PUBLISH_AFTER_COMMIT.with(|seam| {
            *seam.borrow_mut() = Some(Box::new(|| std::panic::panic_any(PanicsOnDrop)))
        });
        let committed =
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| t.commit_transaction()));
        PUBLISH_AFTER_COMMIT.with(|seam| seam.borrow_mut().take());
        assert!(
            matches!(committed, Ok(Ok(_))),
            "a durable commit was not reported as committed"
        );
        assert_eq!(
            s.read().unwrap().get(b"pb").unwrap(),
            Some(b"kept".to_vec())
        );
    }

    /// A post-commit panic whose payload panics on drop with a second payload that panics on drop
    /// too still reports the commit: the second payload is never dropped, so the caller does not
    /// roll back (or retry) a commit that is already durable.
    #[test]
    fn a_post_commit_panic_whose_second_payload_panics_on_drop_still_reports_the_commit() {
        struct SecondPanicsOnDrop;
        impl Drop for SecondPanicsOnDrop {
            fn drop(&mut self) {
                panic!("the second payload panics when it is dropped");
            }
        }
        struct FirstPanicsOnDrop;
        impl Drop for FirstPanicsOnDrop {
            fn drop(&mut self) {
                std::panic::panic_any(SecondPanicsOnDrop);
            }
        }
        let s = store();
        let t = s.begin_transaction(false).unwrap();
        t.write(|tx| tx.put(b"pc", b"kept")).unwrap();
        PUBLISH_AFTER_COMMIT.with(|seam| {
            *seam.borrow_mut() = Some(Box::new(|| std::panic::panic_any(FirstPanicsOnDrop)))
        });
        let committed =
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| t.commit_transaction()));
        PUBLISH_AFTER_COMMIT.with(|seam| seam.borrow_mut().take());
        assert!(
            matches!(committed, Ok(Ok(_))),
            "a durable commit was not reported as committed"
        );
        assert_eq!(
            s.read().unwrap().get(b"pc").unwrap(),
            Some(b"kept".to_vec())
        );
    }

    /// A panic outside every statement (in a member's own code after its last statement returned)
    /// leaves the transaction rollback-only once the binding marks it (`abort_after_panic`), and
    /// the rollback keeps nothing of the member's statements.
    #[test]
    fn a_member_that_panics_after_its_statement_leaves_the_transaction_rollback_only() {
        let s = store();
        let t = s.begin_transaction(false).unwrap();
        t.write(|tx| tx.put(b"qa", b"half")).unwrap();
        t.abort_after_panic();
        assert_eq!(
            t.check_transaction().map_err(|e| e.code),
            Err(INVALID_STATE)
        );
        let read = t.read().and_then(|read| read.get(b"qa"));
        assert_eq!(read.map_err(|e| e.code), Err(INVALID_STATE));
        assert_eq!(
            t.commit_transaction().map_err(|e| e.code),
            Err(INVALID_STATE)
        );
        t.rollback_transaction().unwrap();
        assert_eq!(s.read().unwrap().get(b"qa").unwrap(), None);
        assert_eq!(t.check_transaction().map_err(|e| e.code), Err(STORE_CLOSED));
        // A store with no transaction has nothing to mark.
        s.abort_after_panic();
        s.check_transaction().unwrap();
    }

    /// The write trust members refuse on a rollback-only transaction, in the same store call that
    /// would change or read the context, as Postgres refuses `set_config` and `current_setting`
    /// in an aborted transaction. One call keeps the order the caller made the calls in.
    #[test]
    fn the_write_trust_members_refuse_on_a_rollback_only_transaction() {
        let s = store();
        let t = s.begin_transaction(false).unwrap();
        let tier = vec!["gbrain.write_trust_tier".to_string()];
        t.apply_write_trust(&tier, &["operator_curated".to_string()])
            .unwrap();
        t.abort_after_panic();
        let applied = t.apply_write_trust(&tier, &["agent_written".to_string()]);
        assert_eq!(applied.map_err(|e| e.code), Err(INVALID_STATE));
        assert_eq!(
            t.read_write_trust(&tier).map_err(|e| e.code),
            Err(INVALID_STATE)
        );
        t.rollback_transaction().unwrap();
    }

    /// Known limit A (master behaviour, not changed here): a plain read on another thread does not
    /// wait for a running statement, so it sees that statement's writes before the statement
    /// ends. Only a read that takes the statement turn (`Store::statement_turn`, vector search)
    /// waits. This test passes on master too; it pins that this branch does not widen it.
    #[test]
    fn known_limit_a_plain_read_on_another_thread_sees_a_running_statements_writes() {
        use std::sync::mpsc::channel;
        use std::time::Duration;
        let s = store();
        let t = s.begin_transaction(false).unwrap();
        let (ready_tx, ready) = channel();
        let (go, go_rx) = channel::<()>();
        let seen = std::thread::scope(|scope| {
            let bound = &t;
            let writer = scope.spawn(move || {
                bound.write(|tx| {
                    tx.put(b"ra", b"running")?;
                    ready_tx.send(()).unwrap();
                    let _ = go_rx.recv_timeout(Duration::from_secs(10));
                    Ok(())
                })
            });
            ready
                .recv_timeout(Duration::from_secs(10))
                .expect("the statement started");
            let seen = t.read().and_then(|read| read.get(b"ra"));
            go.send(()).unwrap();
            writer.join().unwrap().unwrap();
            seen
        });
        assert_eq!(seen.unwrap(), Some(b"running".to_vec()));
        t.rollback_transaction().unwrap();
    }

    /// Known limit D (master behaviour, not changed here): a rollback whose own store write fails
    /// (here its commit) reports the error and ends the transaction, and the id floors it was
    /// writing forward are lost, so the next writer can take an id the transaction handed out.
    /// Tracked in the follow-up "Rust counter correctness". This test passes on master too; it
    /// pins that this branch does not widen it. When that follow-up lands, the last assertion
    /// flips.
    #[test]
    fn known_limit_d_a_rollback_whose_commit_fails_loses_its_id_floors() {
        use crate::test_support::{FaultOp, FaultyKv, mem_kv};
        let kv: Arc<dyn Kv> = Arc::new(FaultyKv {
            inner: mem_kv(),
            code: STORE_IO,
            ops: &[FaultOp::Commit],
            fail_on: |key| key == keys::meta("next_probe_id").as_slice(),
        });
        let s = Store::open_kv(
            kv,
            Arc::new(crate::SystemEnv),
            crate::OpenOptions::default(),
        )
        .unwrap();
        let t = s.begin_transaction(false).unwrap();
        let handed = t
            .write(|tx| crate::pages::next_id(tx, "next_probe_id"))
            .unwrap();
        assert_eq!(t.rollback_transaction().map_err(|e| e.code), Err(STORE_IO));
        assert_eq!(
            t.commit_transaction().map_err(|e| e.code),
            Err(STORE_CLOSED)
        );
        let read = s.read().unwrap();
        assert_eq!(read.get(&keys::meta("next_probe_id")).unwrap(), None);
        assert_eq!(
            handed, 1,
            "the known loss: the floor above id {handed} is gone"
        );
    }
}
