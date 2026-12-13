//! Many writers at once over the single-writer record file (optimistic transactions with one
//! group-commit pipeline).
//!
//! `RedbKv` admits one write transaction at a time: a second `begin_write` waits until the first
//! commits. `OccKv` removes that wait. A write transaction here reads from a snapshot (it never
//! blocks) and keeps its writes in memory, together with every key and key range it read. Its
//! commit goes to one pipeline thread. For each transaction, in arrival order, the pipeline checks
//! the read set against every write committed after the transaction's snapshot and every write it
//! already accepted for the same batch. A transaction that read something that changed gets the
//! internal `write_conflict` error; `Store::write` then runs it again from a fresh snapshot. The
//! accepted transactions of one round are written to the record file as one durable redb commit
//! (one fsync for the whole batch), and only then are their callers told that they committed.
//!
//! This gives the result Postgres gives with row locks (`SELECT ... FOR UPDATE` plus `UPDATE`):
//! every committed history is equal to running the committed transactions one after another in
//! commit order, so a later writer of the same page is the last writer and nothing it read went
//! stale. Writers that touch different keys never wait for each other.
//!
//! Three kinds of write do not read the key they change, so they never conflict:
//! - `allocate`: an id sequence (Postgres `nextval`). Ids are handed out from memory and are
//!   never handed out twice; an id taken by a transaction that does not commit is lost, as in
//!   Postgres.
//! - `add_i64`: an atomic add on a counter.
//! - `counter_below`: an admission check (`value < cap`). It conflicts only when a later commit
//!   makes the check come out differently.
//!
//! Row-lock queueing for hot keys: a retried transaction first takes an in-memory lock on each
//! key it lost a conflict on (in key order, so two retries cannot deadlock). A first attempt that
//! reads a key another transaction holds this way stops at once with `write_conflict` and is
//! retried behind the lock. Many writers of one page then wait in line, as on a Postgres row
//! lock, instead of all retrying together.
//!
//! An exclusive write (`Kv::begin_write_exclusive`, the base of an explicit transaction) stops the
//! pipeline after the commits queued before it and holds it until the exclusive write commits or
//! is dropped. It reads the latest state, nothing else commits while it is open, so it never
//! conflicts and never runs again; commits that arrive meanwhile wait, then are checked against
//! it. Its id allocations still come from the shared sequences, so a concurrent writer never gets
//! the same id.
//!
//! A failed record-file commit stops the pipeline: every later commit fails with `store_io` until
//! the brain is opened again (the Postgres answer to a failed WAL flush is the same: stop).

use crate::error::{Result, STORE_CLOSED, STORE_CORRUPT, StoreError, WRITE_CONFLICT};
use crate::kv::{Kv, KvRead, KvWrite};
use crate::redb_kv::{RedbKv, reject_reserved};
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::ops::Bound;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, Sender, SyncSender, channel, sync_channel};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;

/// Largest number of transactions the pipeline puts in one record-file commit.
const MAX_BATCH_TXNS: usize = 512;
/// Largest number of written bytes the pipeline puts in one record-file commit.
const MAX_BATCH_BYTES: usize = 64 << 20;
/// The conflict index forgets old writes once it holds this many keys and no open transaction
/// needs them. When open transactions do need them it keeps them up to `HARD_HISTORY_KEYS`, and
/// past that a transaction older than the forgotten history conflicts (it is retried, never
/// wrongly accepted).
const SOFT_HISTORY_KEYS: usize = 100_000;
const HARD_HISTORY_KEYS: usize = 2_000_000;

/// The message prefix of a `write_conflict` error; the hex of the key follows it.
const CONFLICT_PREFIX: &str = "write conflict on key ";

fn conflict(key: &[u8]) -> StoreError {
    let mut hex = String::with_capacity(key.len() * 2);
    for b in key {
        hex.push_str(&format!("{b:02x}"));
    }
    StoreError::new(WRITE_CONFLICT, format!("{CONFLICT_PREFIX}{hex}"))
}

/// The key a `write_conflict` error names, when it names one.
pub(crate) fn conflict_key(error: &StoreError) -> Option<Vec<u8>> {
    if error.code != WRITE_CONFLICT {
        return None;
    }
    let hex = error.message.strip_prefix(CONFLICT_PREFIX)?;
    if hex.len() % 2 != 0 {
        return None;
    }
    (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).ok())
        .collect()
}

fn key_successor(key: &[u8]) -> Vec<u8> {
    let mut k = key.to_vec();
    k.push(0);
    k
}

fn decode_i64(bytes: Option<&[u8]>) -> Result<i64> {
    match bytes {
        None => Ok(0),
        Some(b) => Ok(i64::from_le_bytes(b.try_into().map_err(|_| {
            StoreError::new(STORE_CORRUPT, "a counter record is not 8 bytes")
        })?)),
    }
}

fn decode_u64_be(bytes: Option<&[u8]>) -> Result<Option<u64>> {
    match bytes {
        None => Ok(None),
        Some(b) => Ok(Some(u64::from_be_bytes(b.try_into().map_err(|_| {
            StoreError::new(STORE_CORRUPT, "an id sequence record is not 8 bytes")
        })?))),
    }
}

/// One buffered write.
#[derive(Clone, Debug)]
enum Op {
    Put(Vec<u8>),
    Delete,
    /// Add to an 8-byte little-endian i64 (absent = 0), applied against the latest committed
    /// value at commit.
    Add(i64),
    /// Raise an 8-byte big-endian u64 (absent = 0) to at least this value (id sequences).
    Max(u64),
}

/// The value `op` leaves on a key whose value before it is `base`.
fn apply(op: &Op, base: Option<&[u8]>) -> Result<Option<Vec<u8>>> {
    Ok(match op {
        Op::Put(v) => Some(v.clone()),
        Op::Delete => None,
        Op::Add(d) => Some(decode_i64(base)?.wrapping_add(*d).to_le_bytes().to_vec()),
        Op::Max(m) => {
            let current = decode_u64_be(base)?.unwrap_or(0);
            Some(current.max(*m).to_be_bytes().to_vec())
        }
    })
}

/// The base the optimistic layer runs on: a `Kv` whose snapshots can be sent to another thread
/// and report the commit sequence they see (`Kv::versioned_snapshot`). Only the pipeline thread
/// writes to it.
pub(crate) trait OccBase: Kv + 'static {}

impl OccBase for RedbKv {}

/// Counts of what the layer did since open (for benchmarks and tests).
#[derive(Debug, Default)]
pub struct OccStats {
    pub commits: AtomicU64,
    pub conflicts: AtomicU64,
    pub batches: AtomicU64,
    pub max_batch: AtomicU64,
    /// Conflicts by the first bytes of the key they were on, to find hot keys.
    by_key: Mutex<HashMap<Vec<u8>, u64>>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct OccStatsSnapshot {
    pub commits: u64,
    pub conflicts: u64,
    pub batches: u64,
    pub max_batch: u64,
    /// The keys (first 24 bytes, escaped) conflicts happened on, most first.
    pub hot_keys: Vec<(String, u64)>,
}

/// How much of a conflict key `OccStats` keeps.
const HOT_KEY_BYTES: usize = 24;

impl OccStats {
    pub fn snapshot(&self) -> OccStatsSnapshot {
        let l = |a: &AtomicU64| a.load(Ordering::Relaxed);
        let by_key = self.by_key.lock().unwrap_or_else(|p| p.into_inner());
        let mut hot_keys: Vec<(String, u64)> = by_key
            .iter()
            .map(|(k, n)| (k.escape_ascii().to_string(), *n))
            .collect();
        hot_keys.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        hot_keys.truncate(16);
        OccStatsSnapshot {
            commits: l(&self.commits),
            conflicts: l(&self.conflicts),
            batches: l(&self.batches),
            max_batch: l(&self.max_batch),
            hot_keys,
        }
    }

    /// Counts a conflict seen by a transaction (at commit or early, on a held key).
    fn conflict_on(&self, key: &[u8]) {
        self.conflicts.fetch_add(1, Ordering::Relaxed);
        let short = key[..key.len().min(HOT_KEY_BYTES)].to_vec();
        let mut by_key = self.by_key.lock().unwrap_or_else(|p| p.into_inner());
        *by_key.entry(short).or_insert(0) += 1;
    }
}

// ---------------------------------------------------------------------------------------------
// Key locks for retried transactions
// ---------------------------------------------------------------------------------------------

#[derive(Default)]
struct KeyLocks {
    held: Mutex<HashMap<Vec<u8>, u64>>,
    released: Condvar,
    /// How many keys are held, so a read can skip the mutex when none are.
    count: AtomicUsize,
    next_owner: AtomicU64,
}

impl KeyLocks {
    /// Takes every key in `keys`, in order, waiting for each one that another owner holds.
    fn acquire(self: &Arc<Self>, keys: &BTreeSet<Vec<u8>>) -> LockGuard {
        let owner = self.next_owner.fetch_add(1, Ordering::Relaxed) + 1;
        let mut held = self.held.lock().unwrap_or_else(|p| p.into_inner());
        for key in keys {
            while held.get(key).is_some_and(|o| *o != owner) {
                held = self.released.wait(held).unwrap_or_else(|p| p.into_inner());
            }
            held.insert(key.clone(), owner);
            self.count.fetch_add(1, Ordering::Release);
        }
        LockGuard {
            locks: self.clone(),
            owner,
            keys: keys.iter().cloned().collect(),
        }
    }

    /// True when some retried transaction holds `key`.
    fn held_by_other(&self, key: &[u8]) -> bool {
        if self.count.load(Ordering::Acquire) == 0 {
            return false;
        }
        let held = self.held.lock().unwrap_or_else(|p| p.into_inner());
        held.contains_key(key)
    }
}

struct LockGuard {
    locks: Arc<KeyLocks>,
    owner: u64,
    keys: Vec<Vec<u8>>,
}

impl Drop for LockGuard {
    fn drop(&mut self) {
        let mut held = self.locks.held.lock().unwrap_or_else(|p| p.into_inner());
        for key in &self.keys {
            if held.get(key) == Some(&self.owner) {
                held.remove(key);
                self.locks.count.fetch_sub(1, Ordering::Release);
            }
        }
        drop(held);
        self.locks.released.notify_all();
    }
}

// ---------------------------------------------------------------------------------------------
// Conflict index
// ---------------------------------------------------------------------------------------------

/// The commit sequence of the last write to each recently written key.
struct ConflictIndex {
    last_write: BTreeMap<Vec<u8>, u64>,
    /// Writes at sequences <= floor may have been forgotten.
    floor: u64,
}

impl ConflictIndex {
    /// The first key in `reads` written after `snapshot`, if any.
    fn first_conflict(&self, snapshot: u64, reads: &[(Vec<u8>, Vec<u8>)]) -> Option<Vec<u8>> {
        if reads.is_empty() {
            return None;
        }
        for (start, end) in reads {
            if snapshot < self.floor {
                return Some(start.clone());
            }
            let hit = self
                .last_write
                .range::<[u8], _>((
                    Bound::Included(start.as_slice()),
                    Bound::Excluded(end.as_slice()),
                ))
                .find(|(_, v)| **v > snapshot);
            if let Some((k, _)) = hit {
                return Some(k.clone());
            }
        }
        None
    }

    /// Forgets writes no open transaction can conflict with. `oldest` is the oldest snapshot
    /// sequence an open transaction reads at.
    fn prune(&mut self, oldest: u64, current: u64) {
        if self.last_write.len() <= SOFT_HISTORY_KEYS {
            return;
        }
        let keep_after = oldest.min(current);
        self.last_write.retain(|_, v| *v > keep_after);
        self.floor = self.floor.max(keep_after);
        if self.last_write.len() > HARD_HISTORY_KEYS {
            // Open transactions are very old: drop everything and let them conflict.
            self.last_write.clear();
            self.floor = current;
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Shared state and the pipeline
// ---------------------------------------------------------------------------------------------

/// What the pipeline receives.
enum Msg {
    Commit(Request),
    /// Stop after everything queued before this, send the published sequence on `granted`, and
    /// wait on `end` for the exclusive write's commit (or its drop).
    Exclusive {
        granted: SyncSender<u64>,
        end: Receiver<Request>,
    },
}

struct Request {
    snapshot: u64,
    reads: Vec<(Vec<u8>, Vec<u8>)>,
    /// Commit-time checks: the latest committed value of the key must be <= the bound.
    guards: Vec<(Vec<u8>, i64)>,
    writes: BTreeMap<Vec<u8>, Op>,
    reply: SyncSender<Result<u64>>,
}

struct Shared {
    base: Arc<dyn OccBase>,
    sender: Mutex<Option<Sender<Msg>>>,
    locks: Arc<KeyLocks>,
    /// Next id to hand out per sequence key, once loaded from the record file.
    sequences: Mutex<HashMap<Vec<u8>, u64>>,
    /// Snapshot sequences of open write transactions (sequence -> count).
    open: Mutex<BTreeMap<u64, usize>>,
    published: AtomicU64,
    poisoned: AtomicBool,
    stats: Arc<OccStats>,
}

impl Shared {
    fn register(&self, version: u64) {
        let mut open = self.open.lock().unwrap_or_else(|p| p.into_inner());
        *open.entry(version).or_insert(0) += 1;
    }

    fn unregister(&self, version: u64) {
        let mut open = self.open.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(n) = open.get_mut(&version) {
            *n -= 1;
            if *n == 0 {
                open.remove(&version);
            }
        }
    }

    fn oldest_open(&self) -> u64 {
        let open = self.open.lock().unwrap_or_else(|p| p.into_inner());
        open.keys().next().copied().unwrap_or(u64::MAX)
    }
}

/// The ordered commit pipeline: validates, assigns the commit sequence and writes each batch to
/// the record file as one durable commit. It runs on its own thread.
struct Pipeline {
    shared: Arc<Shared>,
    index: ConflictIndex,
    version: u64,
}

impl Pipeline {
    fn run(mut self, rx: Receiver<Msg>) {
        let mut pending: Option<Msg> = None;
        loop {
            let first = match pending.take() {
                Some(m) => m,
                None => match rx.recv() {
                    Ok(m) => m,
                    Err(_) => return,
                },
            };
            let first = match first {
                Msg::Commit(req) => req,
                Msg::Exclusive { granted, end } => {
                    self.exclusive(granted, end);
                    continue;
                }
            };
            let mut bytes = approx_bytes(&first);
            let mut batch = vec![first];
            while batch.len() < MAX_BATCH_TXNS && bytes < MAX_BATCH_BYTES {
                match rx.try_recv() {
                    Ok(Msg::Commit(next)) => {
                        bytes += approx_bytes(&next);
                        batch.push(next);
                    }
                    Ok(exclusive) => {
                        // Everything queued before the exclusive write commits first.
                        pending = Some(exclusive);
                        break;
                    }
                    Err(_) => break,
                }
            }
            self.commit_batch(batch);
        }
    }

    /// Holds the pipeline for one exclusive write: nothing else commits until it ends.
    fn exclusive(&mut self, granted: SyncSender<u64>, end: Receiver<Request>) {
        if granted.send(self.version).is_err() {
            return;
        }
        if let Ok(req) = end.recv() {
            self.commit_batch(vec![req]);
        }
    }

    fn commit_batch(&mut self, batch: Vec<Request>) {
        if self.shared.poisoned.load(Ordering::Acquire) {
            for req in batch {
                let _ = req.reply.send(Err(StoreError::io(
                    "an earlier commit failed; open the brain again",
                )));
            }
            return;
        }
        let next = self.version + 1;
        // Resolved writes of the accepted transactions, last write per key.
        let mut resolved: BTreeMap<Vec<u8>, Option<Vec<u8>>> = BTreeMap::new();
        let mut latest: Option<Box<dyn KvRead + Send>> = None;
        let mut accepted: Vec<SyncSender<Result<u64>>> = Vec::new();
        let mut touched: Vec<Vec<u8>> = Vec::new();
        for req in batch {
            match self.accept(&req, next, &mut resolved, &mut latest) {
                Ok(keys) => {
                    touched.extend(keys);
                    accepted.push(req.reply);
                }
                Err(e) => {
                    if let Some(key) = conflict_key(&e) {
                        self.shared.stats.conflict_on(&key);
                    }
                    let _ = req.reply.send(Err(e));
                }
            }
        }
        drop(latest);
        if accepted.is_empty() {
            return;
        }
        let outcome = (|| -> Result<u64> {
            let mut tx = self.shared.base.begin_write()?;
            for (key, value) in &resolved {
                match value {
                    Some(v) => tx.put(key, v)?,
                    None => tx.delete(key)?,
                }
            }
            tx.commit()
        })();
        match outcome {
            Ok(seq) if seq == next => {
                // A sequence raised by a direct write (a transaction rolling its counters
                // forward) is never handed out again from memory.
                {
                    let mut sequences = self
                        .shared
                        .sequences
                        .lock()
                        .unwrap_or_else(|p| p.into_inner());
                    for (key, value) in &resolved {
                        if let (Some(n), Some(v)) = (sequences.get_mut(key), value.as_deref())
                            && let Ok(Some(v)) = decode_u64_be(Some(v))
                        {
                            *n = (*n).max(v);
                        }
                    }
                }
                self.version = next;
                self.shared.published.store(next, Ordering::Release);
                let n = accepted.len() as u64;
                let stats = &self.shared.stats;
                stats.commits.fetch_add(n, Ordering::Relaxed);
                stats.batches.fetch_add(1, Ordering::Relaxed);
                stats.max_batch.fetch_max(n, Ordering::Relaxed);
                for reply in accepted {
                    let _ = reply.send(Ok(next));
                }
                let oldest = self.shared.oldest_open();
                self.index.prune(oldest, self.version);
            }
            other => {
                // The batch may or may not be on disk. Stop: nothing later may build on it.
                self.shared.poisoned.store(true, Ordering::Release);
                let message = match other {
                    Ok(seq) => format!("the record file reported sequence {seq}, expected {next}"),
                    Err(e) => e.message,
                };
                for reply in accepted {
                    let _ = reply.send(Err(StoreError::io(format!(
                        "record store commit failed: {message}"
                    ))));
                }
                // Forget what we accepted: those keys were never published.
                for key in touched {
                    self.index.last_write.remove(&key);
                }
            }
        }
    }

    /// Validates one request against the index and the batch so far. On success its writes are
    /// resolved into `resolved` and recorded in the index at `next`; returns the keys it wrote.
    fn accept(
        &mut self,
        req: &Request,
        next: u64,
        resolved: &mut BTreeMap<Vec<u8>, Option<Vec<u8>>>,
        latest: &mut Option<Box<dyn KvRead + Send>>,
    ) -> Result<Vec<Vec<u8>>> {
        if let Some(key) = self.index.first_conflict(req.snapshot, &req.reads) {
            return Err(conflict(&key));
        }
        for (key, bound) in &req.guards {
            let current = self.current(key, resolved, latest)?;
            if decode_i64(current.as_deref())? > *bound {
                return Err(conflict(key));
            }
        }
        let mut out = Vec::with_capacity(req.writes.len());
        let mut staged = Vec::with_capacity(req.writes.len());
        for (key, op) in &req.writes {
            let value = match op {
                Op::Put(_) | Op::Delete => apply(op, None)?,
                Op::Add(_) | Op::Max(_) => {
                    let current = self.current(key, resolved, latest)?;
                    apply(op, current.as_deref())?
                }
            };
            staged.push((key.clone(), value));
        }
        for (key, value) in staged {
            self.index.last_write.insert(key.clone(), next);
            resolved.insert(key.clone(), value);
            out.push(key);
        }
        Ok(out)
    }

    /// The value of `key` after everything committed and accepted so far.
    fn current(
        &self,
        key: &[u8],
        resolved: &BTreeMap<Vec<u8>, Option<Vec<u8>>>,
        latest: &mut Option<Box<dyn KvRead + Send>>,
    ) -> Result<Option<Vec<u8>>> {
        if let Some(v) = resolved.get(key) {
            return Ok(v.clone());
        }
        if latest.is_none() {
            *latest = Some(self.shared.base.versioned_snapshot()?.0);
        }
        latest.as_ref().map_or(Ok(None), |s| s.get(key))
    }
}

fn approx_bytes(r: &Request) -> usize {
    r.writes
        .iter()
        .map(|(k, op)| {
            k.len()
                + match op {
                    Op::Put(v) => v.len(),
                    _ => 8,
                }
        })
        .sum()
}

// ---------------------------------------------------------------------------------------------
// The Kv
// ---------------------------------------------------------------------------------------------

/// A `Kv` that lets many write transactions run at once (see the module docs).
pub struct OccKv {
    shared: Arc<Shared>,
    thread: Mutex<Option<JoinHandle<()>>>,
}

impl OccKv {
    pub fn new(base: RedbKv) -> Result<OccKv> {
        Self::over(Arc::new(base))
    }

    pub(crate) fn over(base: Arc<dyn OccBase>) -> Result<OccKv> {
        let version = base.version()?;
        let (tx, rx) = channel::<Msg>();
        let shared = Arc::new(Shared {
            base,
            sender: Mutex::new(Some(tx)),
            locks: Arc::new(KeyLocks::default()),
            sequences: Mutex::new(HashMap::new()),
            open: Mutex::new(BTreeMap::new()),
            published: AtomicU64::new(version),
            poisoned: AtomicBool::new(false),
            stats: Arc::new(OccStats::default()),
        });
        let pipeline = Pipeline {
            shared: shared.clone(),
            index: ConflictIndex {
                last_write: BTreeMap::new(),
                floor: version,
            },
            version,
        };
        let thread = std::thread::Builder::new()
            .name("gbrain-commit-pipeline".into())
            .spawn(move || pipeline.run(rx))
            .map_err(|e| StoreError::io(format!("starting the commit pipeline: {e}")))?;
        Ok(OccKv {
            shared,
            thread: Mutex::new(Some(thread)),
        })
    }

    pub fn stats(&self) -> Arc<OccStats> {
        self.shared.stats.clone()
    }

    /// Begins an exclusive write (see the module docs). Waits for the commits queued before it.
    fn begin_exclusive(&self) -> Result<Box<dyn KvWrite>> {
        let (granted_tx, granted) = sync_channel(1);
        let (end_tx, end) = sync_channel(1);
        {
            let sender = self.shared.sender.lock().unwrap_or_else(|p| p.into_inner());
            let Some(sender) = sender.as_ref() else {
                return Err(StoreError::new(STORE_CLOSED, "the brain is closing"));
            };
            sender
                .send(Msg::Exclusive {
                    granted: granted_tx,
                    end,
                })
                .map_err(|_| StoreError::new(STORE_CLOSED, "the brain is closing"))?;
        }
        let version = granted
            .recv()
            .map_err(|_| StoreError::new(STORE_CLOSED, "the brain is closing"))?;
        let mut txn = self.begin_inner(None, Some(end_tx))?;
        if txn.version != version {
            return Err(StoreError::new(
                STORE_CORRUPT,
                format!(
                    "the exclusive write sees sequence {}, the pipeline published {version}",
                    txn.version
                ),
            ));
        }
        txn.reads.get_mut().clear();
        Ok(txn)
    }

    fn begin(&self, locks: Option<LockGuard>) -> Result<Box<dyn KvWrite>> {
        Ok(self.begin_inner(locks, None)?)
    }

    fn begin_inner(
        &self,
        locks: Option<LockGuard>,
        exclusive: Option<SyncSender<Request>>,
    ) -> Result<Box<OccTxn>> {
        // Register before the snapshot, with a sequence no newer than the snapshot's, so the
        // index never forgets a write this transaction could conflict with.
        let floor = self.shared.published.load(Ordering::Acquire);
        self.shared.register(floor);
        let snapshot = match self.shared.base.versioned_snapshot() {
            Ok(s) => s,
            Err(e) => {
                self.shared.unregister(floor);
                return Err(e);
            }
        };
        Ok(Box::new(OccTxn {
            shared: self.shared.clone(),
            snap: snapshot.0,
            version: snapshot.1,
            registered: floor,
            reads: RefCell::new(Vec::new()),
            writes: BTreeMap::new(),
            guards: Vec::new(),
            locks,
            exclusive,
        }))
    }
}

impl Drop for OccKv {
    fn drop(&mut self) {
        self.shared
            .sender
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .take();
        if let Some(t) = self.thread.lock().unwrap_or_else(|p| p.into_inner()).take() {
            let _ = t.join();
        }
    }
}

impl Kv for OccKv {
    fn snapshot(&self) -> Result<Box<dyn KvRead>> {
        Ok(self.shared.base.versioned_snapshot()?.0)
    }

    fn versioned_snapshot(&self) -> Result<(Box<dyn KvRead + Send>, u64)> {
        self.shared.base.versioned_snapshot()
    }

    fn begin_write(&self) -> Result<Box<dyn KvWrite>> {
        self.begin(None)
    }

    fn begin_write_locked(&self, keys: &BTreeSet<Vec<u8>>) -> Result<Box<dyn KvWrite>> {
        let guard = self.shared.locks.acquire(keys);
        self.begin(Some(guard))
    }

    fn begin_write_exclusive(&self) -> Result<Box<dyn KvWrite>> {
        self.begin_exclusive()
    }

    fn version(&self) -> Result<u64> {
        Ok(self.shared.published.load(Ordering::Acquire))
    }

    fn occ_stats(&self) -> Option<OccStatsSnapshot> {
        Some(self.shared.stats.snapshot())
    }
}

/// The most key ranges one write transaction keeps for its conflict check. A write that reads more (a purge that names
/// every text reads one key per text) has its ranges joined into fewer, wider ones (`coarsen`), so its memory stays
/// bounded however many keys it reads.
const MAX_READ_RANGES: usize = 4096;

/// Replaces `reads` with at most `target` ranges that cover every key the old ranges covered. Overlapping and touching
/// ranges merge first; then the closest neighbours (the longest shared prefix between one range's end and the next
/// range's start) join across the gap between them. A wider range can only add a conflict, never hide one, so the
/// conflict check stays sound; a write outside the joined gaps conflicts exactly as before.
fn coarsen(reads: &mut Vec<(Vec<u8>, Vec<u8>)>, target: usize) {
    reads.sort_unstable();
    let mut merged: Vec<(Vec<u8>, Vec<u8>)> = Vec::with_capacity(reads.len());
    for (start, end) in reads.drain(..) {
        match merged.last_mut() {
            Some(last) if start <= last.1 => {
                if end > last.1 {
                    last.1 = end;
                }
            }
            _ => merged.push((start, end)),
        }
    }
    if merged.len() > target.max(1) {
        // The ranges are sorted and disjoint, so the ends ascend too: joining range i and i + 1 gives
        // (start of i, end of i + 1).
        let joins = merged.len() - target.max(1);
        let mut gaps: Vec<(usize, usize)> = merged
            .windows(2)
            .enumerate()
            .map(|(i, pair)| (shared_prefix(&pair[0].1, &pair[1].0), i))
            .collect();
        gaps.select_nth_unstable_by(joins - 1, |a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
        let mut join_next = vec![false; merged.len()];
        for &(_, i) in &gaps[..joins] {
            join_next[i] = true;
        }
        let mut joined: Vec<(Vec<u8>, Vec<u8>)> = Vec::with_capacity(target);
        for (i, range) in merged.into_iter().enumerate() {
            match joined.last_mut() {
                Some(last) if join_next[i - 1] => last.1 = range.1,
                _ => joined.push(range),
            }
        }
        merged = joined;
    }
    *reads = merged;
}

fn shared_prefix(a: &[u8], b: &[u8]) -> usize {
    a.iter().zip(b).take_while(|(x, y)| x == y).count()
}

/// One optimistic write transaction.
struct OccTxn {
    shared: Arc<Shared>,
    snap: Box<dyn KvRead + Send>,
    version: u64,
    registered: u64,
    reads: RefCell<Vec<(Vec<u8>, Vec<u8>)>>,
    writes: BTreeMap<Vec<u8>, Op>,
    guards: Vec<(Vec<u8>, i64)>,
    locks: Option<LockGuard>,
    /// Set on an exclusive write: its commit goes here, and dropping it lets the pipeline go on.
    exclusive: Option<SyncSender<Request>>,
}

impl Drop for OccTxn {
    fn drop(&mut self) {
        self.shared.unregister(self.registered);
    }
}

impl OccTxn {
    fn record(&self, start: Vec<u8>, end: Vec<u8>) {
        // Nothing commits while an exclusive write is open: its reads cannot go stale.
        if self.exclusive.is_some() {
            return;
        }
        let mut reads = self.reads.borrow_mut();
        reads.push((start, end));
        if reads.len() > MAX_READ_RANGES {
            coarsen(&mut reads, MAX_READ_RANGES / 2);
        }
    }

    fn check_lock(&self, key: &[u8]) -> Result<()> {
        // A transaction that holds key locks never stops here: it took its locks in key order
        // before it started, so stopping could only cost it a retry.
        if self.locks.is_none() && self.exclusive.is_none() && self.shared.locks.held_by_other(key)
        {
            self.shared.stats.conflict_on(key);
            return Err(conflict(key));
        }
        Ok(())
    }
}

impl KvRead for OccTxn {
    fn get(&self, key: &[u8]) -> Result<Option<Vec<u8>>> {
        match self.writes.get(key) {
            Some(op @ (Op::Put(_) | Op::Delete)) => return apply(op, None),
            Some(op) => {
                self.check_lock(key)?;
                self.record(key.to_vec(), key_successor(key));
                let base = self.snap.get(key)?;
                return apply(op, base.as_deref());
            }
            None => {}
        }
        self.check_lock(key)?;
        self.record(key.to_vec(), key_successor(key));
        self.snap.get(key)
    }

    fn scan(
        &self,
        start: &[u8],
        end: &[u8],
        reverse: bool,
        f: &mut dyn FnMut(&[u8], &[u8]) -> bool,
    ) -> Result<()> {
        // The record file never yields keys that start with 0x00; neither do our own writes.
        let start = if start.first().is_none_or(|b| *b == 0) {
            &[1u8][..]
        } else {
            start
        };
        if start >= end {
            return Ok(());
        }
        let bounds = (Bound::Included(start), Bound::Excluded(end));
        let mut overlay: Vec<(&Vec<u8>, &Op)> = self.writes.range::<[u8], _>(bounds).collect();
        if reverse {
            overlay.reverse();
        }
        let mut pos = 0usize;
        let mut stopped_at: Option<Vec<u8>> = None;
        let mut failure: Option<StoreError> = None;
        // `before(a, b)`: a comes before b in scan order.
        let before = |a: &[u8], b: &[u8]| if reverse { a > b } else { a < b };
        {
            let mut emit =
                |k: &[u8], v: Option<Vec<u8>>, stopped_at: &mut Option<Vec<u8>>| -> bool {
                    match v {
                        Some(v) => {
                            if f(k, &v) {
                                true
                            } else {
                                *stopped_at = Some(k.to_vec());
                                false
                            }
                        }
                        None => true,
                    }
                };
            let mut keep_going = true;
            self.snap.scan(start, end, reverse, &mut |k, v| {
                // Our own writes that come before this stored key.
                while pos < overlay.len() && before(overlay[pos].0, k) {
                    let (ok, op) = overlay[pos];
                    pos += 1;
                    let value = match apply(op, None) {
                        Ok(v) => v,
                        Err(e) => {
                            failure = Some(e);
                            keep_going = false;
                            return false;
                        }
                    };
                    // An add or raise on a key the record file does not hold starts from 0.
                    if !emit(ok, value, &mut stopped_at) {
                        keep_going = false;
                        return false;
                    }
                }
                let value = if pos < overlay.len() && overlay[pos].0.as_slice() == k {
                    let op = overlay[pos].1;
                    pos += 1;
                    match apply(op, Some(v)) {
                        Ok(v) => v,
                        Err(e) => {
                            failure = Some(e);
                            keep_going = false;
                            return false;
                        }
                    }
                } else {
                    Some(v.to_vec())
                };
                if !emit(k, value, &mut stopped_at) {
                    keep_going = false;
                    return false;
                }
                true
            })?;
            if failure.is_none() && keep_going {
                while pos < overlay.len() {
                    let (ok, op) = overlay[pos];
                    pos += 1;
                    let value = apply(op, None)?;
                    if !emit(ok, value, &mut stopped_at) {
                        break;
                    }
                }
            }
        }
        if let Some(e) = failure {
            return Err(e);
        }
        // What the scan observed: everything up to the key it stopped at, else the whole range.
        match stopped_at {
            Some(k) if reverse => self.record(k, end.to_vec()),
            Some(k) => self.record(start.to_vec(), key_successor(&k)),
            None => self.record(start.to_vec(), end.to_vec()),
        }
        Ok(())
    }

    fn holds_entries(&self) -> Result<bool> {
        // Our own writes that leave a value, else every key of the record file (`redb_kv`). The read covers every key
        // the store writes, so a commit that writes one conflicts with this transaction.
        if self.writes.values().any(|op| !matches!(op, Op::Delete)) {
            return Ok(true);
        }
        self.record(vec![1], vec![0xFF; 64]);
        self.snap.holds_entries()
    }
}

impl KvWrite for OccTxn {
    fn put(&mut self, key: &[u8], value: &[u8]) -> Result<()> {
        reject_reserved(key)?;
        self.writes.insert(key.to_vec(), Op::Put(value.to_vec()));
        Ok(())
    }

    fn delete(&mut self, key: &[u8]) -> Result<()> {
        reject_reserved(key)?;
        self.writes.insert(key.to_vec(), Op::Delete);
        Ok(())
    }

    fn allocate(&mut self, key: &[u8], count: u64) -> Result<u64> {
        reject_reserved(key)?;
        // A raise this transaction already staged is a floor for its own next id: the shared
        // allocator does not see staged writes, so the start is the larger of the two.
        let floor = match self.writes.get(key) {
            Some(Op::Max(m)) => *m,
            _ => 0,
        };
        let (first, end) = {
            let mut sequences = self
                .shared
                .sequences
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            let next = match sequences.get(key) {
                Some(n) => *n,
                None => {
                    // Every allocation goes through this map once the brain is open, so the
                    // latest committed value is a safe start.
                    let latest = self.shared.base.versioned_snapshot()?.0;
                    decode_u64_be(latest.get(key)?.as_deref())?.unwrap_or(1)
                }
            }
            .max(floor);
            // A sequence at the largest id refuses, as Postgres's nextval does, instead of wrapping.
            let end = next.checked_add(count).ok_or_else(|| {
                StoreError::new(
                    crate::error::INVALID_STATE,
                    "an id sequence reached its largest value",
                )
            })?;
            sequences.insert(key.to_vec(), end);
            (next, end)
        };
        let op = match self.writes.get(key) {
            Some(Op::Max(m)) => Op::Max((*m).max(end)),
            Some(Op::Put(_) | Op::Delete | Op::Add(_)) => {
                return Err(StoreError::invalid(
                    "an id sequence key was also written directly",
                ));
            }
            None => Op::Max(end),
        };
        self.writes.insert(key.to_vec(), op);
        Ok(first)
    }

    fn raise_counter(&mut self, key: &[u8], value: u64) -> Result<()> {
        reject_reserved(key)?;
        let op = match self.writes.get(key) {
            None => Op::Max(value),
            Some(Op::Max(m)) => Op::Max((*m).max(value)),
            Some(op @ (Op::Put(_) | Op::Delete)) => {
                let current = decode_u64_be(apply(op, None)?.as_deref())?.unwrap_or(0);
                Op::Put(current.max(value).to_be_bytes().to_vec())
            }
            Some(Op::Add(_)) => {
                return Err(StoreError::invalid("an id sequence key is also a counter"));
            }
        };
        self.writes.insert(key.to_vec(), op);
        Ok(())
    }

    fn add_i64(&mut self, key: &[u8], delta: i64) -> Result<()> {
        reject_reserved(key)?;
        let op = match self.writes.get(key) {
            None => Op::Add(delta),
            Some(Op::Add(d)) => Op::Add(d.wrapping_add(delta)),
            Some(op @ (Op::Put(_) | Op::Delete)) => {
                let base = apply(op, None)?;
                let value = decode_i64(base.as_deref())?.wrapping_add(delta);
                Op::Put(value.to_le_bytes().to_vec())
            }
            Some(Op::Max(_)) => {
                return Err(StoreError::invalid("a counter key is also an id sequence"));
            }
        };
        self.writes.insert(key.to_vec(), op);
        Ok(())
    }

    fn counter_below(&mut self, key: &[u8], cap: i64) -> Result<Option<i64>> {
        let pending = match self.writes.get(key) {
            None => 0,
            Some(Op::Add(d)) => *d,
            Some(_) => {
                // A key this transaction set outright: a plain read decides.
                let value = decode_i64(self.get(key)?.as_deref())?;
                return Ok((value >= cap).then_some(value));
            }
        };
        self.check_lock(key)?;
        let seen = decode_i64(self.snap.get(key)?.as_deref())?;
        if seen + pending >= cap {
            // The refusal depends on the value: read it like any other read.
            self.record(key.to_vec(), key_successor(key));
            return Ok(Some(seen + pending));
        }
        // Accepted: commit only checks that the latest value still passes.
        self.guards.push((key.to_vec(), cap - 1 - pending));
        Ok(None)
    }

    fn commit(self: Box<Self>) -> Result<u64> {
        let mut this = self;
        if this.writes.is_empty() {
            return Ok(this.version);
        }
        let (reply, answer) = sync_channel(1);
        let request = Request {
            snapshot: this.version,
            reads: std::mem::take(this.reads.get_mut()),
            guards: std::mem::take(&mut this.guards),
            writes: std::mem::take(&mut this.writes),
            reply,
        };
        if let Some(end) = this.exclusive.take() {
            end.send(request)
                .map_err(|_| StoreError::new(STORE_CLOSED, "the brain is closing"))?;
        } else {
            let sender = this.shared.sender.lock().unwrap_or_else(|p| p.into_inner());
            let Some(sender) = sender.as_ref() else {
                return Err(StoreError::new(STORE_CLOSED, "the brain is closing"));
            };
            sender
                .send(Msg::Commit(request))
                .map_err(|_| StoreError::new(STORE_CLOSED, "the brain is closing"))?;
        }
        let result = answer
            .recv()
            .unwrap_or_else(|_| Err(StoreError::new(STORE_CLOSED, "the brain is closing")));
        // Locks are released only after the commit is durable (or refused).
        drop(this.locks.take());
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The most read ranges the test lets one transaction keep: issue 11110 item 4 bounds them, so a write that reads
    /// one key per text (a purge that names every text) keeps a bounded list, not one range per text.
    const BOUND: usize = 4096;

    fn key(i: usize) -> Vec<u8> {
        format!("t/{i:08}").into_bytes()
    }

    fn put_one(kv: &OccKv, k: &[u8]) -> Result<u64> {
        let mut txn = kv.begin_inner(None, None)?;
        txn.put(k, b"v")?;
        txn.commit()
    }

    #[test]
    fn a_write_that_reads_many_keys_keeps_a_bounded_list_of_read_ranges() {
        let kv = crate::test_support::occ_kv();
        let txn = kv.begin_inner(None, None).unwrap();
        for i in 0..100_000 {
            assert_eq!(txn.get(&key(i * 2)).unwrap(), None);
        }
        let kept = txn.reads.borrow().len();
        assert!(
            kept <= BOUND,
            "the transaction keeps {kept} read ranges for 100000 reads"
        );
    }

    #[test]
    fn joined_read_ranges_cover_every_key_the_old_ranges_covered() {
        // Point reads, short scans that overlap and touch, and one open-ended scan, in no order.
        let mut seed = 0x2545_f491_4f6c_dd1du64;
        let mut next = || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        let mut reads: Vec<(Vec<u8>, Vec<u8>)> = (0..20_000)
            .map(|_| {
                let a = next() % 50_000;
                let k = key(a as usize);
                match next() % 3 {
                    0 => (k.clone(), key_successor(&k)),
                    _ => (k, key((a + 1 + next() % 40) as usize)),
                }
            })
            .collect();
        reads.push((b"z/".to_vec(), vec![0xFF; 64]));
        let before = reads.clone();
        for target in [2048, 100, 1] {
            let mut joined = before.clone();
            coarsen(&mut joined, target);
            assert!(
                joined.len() <= target,
                "{} ranges for a target of {target}",
                joined.len()
            );
            assert!(
                joined.windows(2).all(|w| w[0].1 < w[1].0),
                "the joined ranges are sorted and disjoint"
            );
            for (start, end) in &before {
                let at = joined.partition_point(|(s, _)| s <= start);
                assert!(
                    at > 0 && joined[at - 1].0 <= *start && joined[at - 1].1 >= *end,
                    "target {target}: no joined range covers {:?}..{:?}",
                    String::from_utf8_lossy(start),
                    String::from_utf8_lossy(end)
                );
            }
        }
    }

    #[test]
    fn a_bounded_list_of_read_ranges_still_sees_every_conflict() {
        let kv = crate::test_support::occ_kv();
        // Each case reads 100000 keys, then another write commits one key; the reader's commit must conflict exactly
        // when it read that key (the first, a middle and the last read), and must not conflict on a key outside every
        // range it read.
        for (written, conflicts) in [
            (key(0), true),
            (key(77_778), true),
            (key(199_998), true),
            (b"s/outside".to_vec(), false),
            (b"u/outside".to_vec(), false),
        ] {
            let mut txn = kv.begin_inner(None, None).unwrap();
            for i in 0..100_000 {
                txn.get(&key(i * 2)).unwrap();
            }
            txn.put(b"w/mine", b"1").unwrap();
            put_one(&kv, &written).unwrap();
            let result = txn.commit();
            match (conflicts, result) {
                (true, Err(e)) => assert_eq!(e.code, WRITE_CONFLICT, "{}", e.message),
                (false, Ok(_)) => {}
                (want, got) => panic!(
                    "a write to {} after the reads: conflict expected {want}, got {got:?}",
                    String::from_utf8_lossy(&written)
                ),
            }
        }
    }
}
