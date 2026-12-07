//! Transactions and the page-key lock queue (core).
//!
//! Members: transaction, transactionDirect, lockPageKeys. The TypeScript wrapper
//! (`src/core/rust-engine.ts`) owns the callback, the writer gate and the re-entry guard; this file
//! owns what the store does while a transaction is open. The full contract is in
//! `rust/docs/store/transactions.md`.
//!
//! One open transaction is an [`OpenTransaction`]: the store's write transaction (the `base`) plus a
//! stack of in-memory layers above it. A [`Store`] bound to a transaction ([`Store::begin_transaction`])
//! runs every family method against it unchanged:
//!
//! - `Store::write(f)` runs `f` as one statement: a layer is pushed, `f` writes into it, and the
//!   layer merges into the layer below when `f` returns `Ok` and is dropped when it returns `Err`.
//!   A failed statement leaves the transaction usable, as a PGLite savepoint does.
//! - `Store::read()` reads the merged view (statement, then savepoints top down, then the base),
//!   so the transaction reads its own writes.
//! - A savepoint ([`Store::savepoint`]) is another layer. Releasing it merges it into its parent;
//!   rolling it back drops it. Only [`Store::commit_transaction`] calls the record store's commit.
//!
//! Two modes ([`TxnMode`]):
//!
//! - **Serialized** (the default, and the only mode unless multi-user mode is on): the base is taken
//!   with `Kv::begin_write_exclusive`, so it holds the writer until it ends; with concurrent writes on,
//!   no other commit lands until it ends. Nothing can conflict with it.
//! - **Optimistic** (multi-user mode, `GBRAIN_RUST_MULTIUSER=1`): the base is an ordinary write of the
//!   concurrent store (`occ_kv.rs`): it reads from a snapshot and records every key and range it read,
//!   and its commit is validated in the ordered pipeline. A transaction that read something another
//!   commit changed is refused with `write_conflict` and nothing it wrote is kept; the wrapper runs the
//!   callback again. Layers keep counter operations typed (`Add`, `Max`) and their admission checks
//!   (`counter_below`) apart, and hand them to the base only when they merge, so concurrent counter
//!   bumps never conflict and a dropped layer leaves neither a delta nor a check. The first
//!   `write_conflict` a transaction sees dooms it: its commit refuses even when the callback swallowed
//!   the error. A deadline ([`TxnOptions::deadline`]) is checked at each statement and by the commit
//!   before it hands the write to the pipeline; once handed, the commit's own answer wins.
//!
//! Allocators never roll back. A counter is a meta record (`keys::meta`) whose name starts with
//! `next_` and whose value is 8 bytes (the big-endian next id). Ids come from `KvWrite::allocate`,
//! which a bound statement sends straight to the base, under every layer, so dropping a layer
//! does not give its ids back (and, with concurrent writes on, the ids are shared with the other
//! writers). A counter written directly is remembered at its highest value and written back into
//! the layer below when a layer is dropped. When a serialized transaction rolls back (or its last
//! handle goes away without ending it), the base write that held the writer puts back every key the
//! transaction wrote, raises every counter it advanced (`KvWrite::raise_counter`) and commits, so
//! the writer is released only after the counters are saved. An optimistic transaction that ends
//! without committing (a rollback, a drop, a refused or timed-out commit) writes nothing back: its
//! data is dropped, and a separate write that holds only `raise_counter` operations (they never
//! conflict and never overwrite another writer) raises every counter it advanced. Either way an id
//! handed out inside a transaction that did not commit is never handed out again, also after a clean
//! reopen. After a crash (or a kill, or a forward write that never reached the disk) the guarantee
//! holds in multi-user mode only: there each id range is reserved on disk before an id in it is
//! handed out (`occ_kv.rs`, "Id sequences").
//!
//! Keys: `keys::LOCK_QUEUE` (`w`) is reserved for this file. No `w` record is written. A serialized
//! transaction holds a page key (`lockPageKeys`) in memory only: no other writer can reach a held key
//! before it ends. An optimistic transaction also takes the key in the brain's [`SingleFlight`] table,
//! so a second transaction that names the same key waits for it (bounded by its deadline) until the
//! holder commits or rolls back. Keys of one call are taken in sorted order. Waiters for one key take it
//! first come, first served: a free key goes to the first waiter, and a newcomer joins the back of the
//! queue instead of taking the key ahead of it. A transaction that already holds a key waits for another
//! only when it is older than the holder and every waiter ahead of it (each of them holds the key
//! first); a younger one is refused with `write_conflict` and runs again, keeping its age (wait-die), so
//! no wait cycle can form and a rerun gets through once it is the oldest. The tag stays reserved for a lock queue that
//! outlives a transaction.
//!
//! A scan callback must not call the store: the merged scan holds the transaction's state lock
//! while it runs.
//!
//! Time: a bound store reads one time for the whole transaction, the time it began
//! ([`TransactionClock`]), as PGLite's `now()` returns the transaction's start time. Two rows written
//! in one transaction carry the same `created_at`. Fresh identifiers still come from the brain's
//! own source.

use std::cell::Cell;
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::ops::Bound;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::Instant;

use serde::{Deserialize, Serialize};

use crate::commit_log::{CommitMeta, CommitPosition};
use crate::counter_op::CounterOp;
use crate::env::Env;
use crate::error::{
    INVALID_STATE, READ_ONLY_TRANSACTION, Result, SOURCE_CHANGED, SOURCE_NOT_FOUND, STORE_CLOSED,
    STORE_CORRUPT, StoreError, WRITE_CONFLICT,
};
use crate::kv::{CounterCheck, CounterGuard, Kv, KvRead, KvWrite};
use crate::scope::Scope;
use crate::write_origin::WriteOrigin;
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

    /// A clock whose transaction started at `started_us` (read when the transaction registered as
    /// an open write, `open_writes.rs`).
    pub(crate) fn starting_at(inner: Arc<dyn Env>, started_us: i64) -> Self {
        TransactionClock { started_us, inner }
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

// ---------------------------------------------------------------------------------------------
// Options (interface I-1)
// ---------------------------------------------------------------------------------------------

/// How an explicit transaction runs (see the module docs).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum TxnMode {
    /// Holds the store's writer until it ends (today's transaction).
    #[default]
    Serialized,
    /// Reads from a snapshot and is validated at commit (multi-user mode only).
    Optimistic,
}

/// Options of [`Store::begin_with`].
#[derive(Debug, Clone, Default)]
pub struct TxnOptions {
    pub mode: TxnMode,
    /// Absolute; `None` waits without a bound (today).
    pub deadline: Option<Instant>,
    pub origin: Option<WriteOrigin>,
    /// Refuse every write with `read_only_transaction`.
    pub read_only: bool,
    /// Optimistic mode: keys an earlier run of the same callback lost a conflict on. The transaction
    /// first queues for them (the concurrent store's row-lock queue, `Kv::begin_write_locked_until`,
    /// bounded by `deadline`) and holds them until it ends, as a retried `Store::write` does, so many
    /// writers of one hot page wait in line instead of all running again together.
    pub retry_keys: Vec<Vec<u8>>,
    /// Optimistic mode: page keys an earlier run of the same callback was refused on in the
    /// single-flight table (wait-die: an older transaction held one while this one already held
    /// another key). The transaction queues for them in the single-flight table when it begins,
    /// before it holds any page key, so it may wait whatever its age, and holds them until it ends:
    /// a rerun waits for the holder instead of being refused again at once. The wait ends at
    /// `deadline` (or the call's deadline, the earlier); with neither it ends after
    /// [`RETRY_PAGE_KEY_WAIT`], and the transaction then begins without them, as before. A
    /// wait-die refusal of a later key gives back the ones taken and begins without them too.
    pub retry_page_keys: Vec<SingleFlightKey>,
    /// Optimistic mode: the single-flight age of an earlier run of the same callback
    /// ([`Store::transaction_age`]), so a rerun keeps its place: an older transaction waits for a key a
    /// younger one holds, a younger one that already holds a key is refused instead (wait-die). `None`
    /// takes a fresh age.
    pub age: Option<u64>,
    /// A principal's scope (multi-user server): the transaction re-reads, inside itself, everything the scope was
    /// admitted on (its token record and grant revision, its member, the brain owner; [`Scope::revalidate`]). The
    /// begin refuses `permission_denied` and opens nothing when any of it changed since the gate, and, in optimistic
    /// mode, those reads are in the transaction's read set: a change committed before this transaction commits
    /// refuses its commit with `write_conflict`, and the rerun's begin then refuses `permission_denied`.
    pub scope: Option<Scope>,
}

/// A key [`Store::single_flight`] holds: the exact source and slug, as `lockPageKeys` takes them.
#[derive(Debug, Clone, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct SingleFlightKey {
    pub source_id: String,
    pub slug: String,
}

/// An open explicit transaction (interface I-1): the bound store every family method runs on.
pub struct Transaction {
    store: Store,
}

impl Transaction {
    /// The store bound to the transaction: its reads see the transaction's writes.
    pub fn store(&self) -> &Store {
        &self.store
    }

    /// Commits and returns the commit's position (interfaces I-1 and I-2): the sequence of its
    /// record-file commit and its index in that batch (`CommitPosition::end_of` the sequence it saw
    /// for one opened read-only). The only way to commit it: its bound store refuses
    /// `commit_transaction` (see [`Store::begin_with`]).
    pub fn commit(self) -> Result<CommitPosition> {
        self.store.commit_owned_at()
    }

    /// Ends the transaction without keeping its writes. The only way to roll it back besides
    /// dropping it.
    pub fn rollback(self) -> Result<()> {
        self.store.rollback_owned()
    }

    /// Checks that `token` holds its lease now, and again at commit: the lease record is read inside
    /// the transaction (interface I-1 / I-5; `Store::assert_lease`).
    pub fn assert_lease(&self, token: &crate::leases::LeaseToken) -> Result<()> {
        self.store.assert_lease(token)
    }
}

/// How long a rerun with no deadline queues for the page keys an earlier run was refused on
/// ([`TxnOptions::retry_page_keys`]) before it begins without them: the brain server's default
/// transaction time limit, so the wait is never without a bound.
pub const RETRY_PAGE_KEY_WAIT: std::time::Duration = std::time::Duration::from_secs(30);

#[cfg(test)]
thread_local! {
    /// Test seam: a shorter [`RETRY_PAGE_KEY_WAIT`] for transactions begun on this thread.
    static RETRY_PAGE_KEY_WAIT_FOR_TEST: Cell<Option<std::time::Duration>> = const { Cell::new(None) };
}

fn retry_page_key_wait() -> std::time::Duration {
    #[cfg(test)]
    if let Some(wait) = RETRY_PAGE_KEY_WAIT_FOR_TEST.with(Cell::get) {
        return wait;
    }
    RETRY_PAGE_KEY_WAIT
}

/// The error a single-flight refusal returns.
fn single_flight_conflict(key: &HeldKey) -> StoreError {
    StoreError::new(
        WRITE_CONFLICT,
        format!(
            "write conflict on single-flight key {}/{}: an older transaction holds it and this one already holds other keys, so it runs again instead of waiting",
            key.0, key.1
        ),
    )
}

fn key_wait_timeout(key: &HeldKey) -> StoreError {
    StoreError::timeout(
        "key_wait",
        format!(
            "the transaction waited for the page key {}/{} past its deadline; nothing was committed",
            key.0, key.1
        ),
    )
}

fn deadline_passed(deadline: Option<Instant>) -> bool {
    deadline.is_some_and(|at| Instant::now() >= at)
}

fn transaction_deadline() -> StoreError {
    StoreError::timeout(
        "transaction_deadline",
        "the transaction passed its deadline; nothing was committed",
    )
}

// ---------------------------------------------------------------------------------------------
// Single flight
// ---------------------------------------------------------------------------------------------

/// The page keys optimistic transactions hold, per open brain (see the module docs).
#[derive(Default)]
pub struct SingleFlight {
    table: Mutex<FlightTable>,
    released: Condvar,
}

/// Each held key's owner and the owner's age and, per busy key, its waiters (owner, age) in arrival
/// order: a free key goes to the first waiter, and a newcomer joins the back (first come, first served).
#[derive(Default)]
struct FlightTable {
    held: HashMap<HeldKey, (u64, u64)>,
    queued: HashMap<HeldKey, VecDeque<(u64, u64)>>,
}

impl FlightTable {
    /// True when `owner` may take `key` now: nobody holds it and nobody waits ahead of `owner`.
    fn turn(&self, key: &HeldKey, owner: u64) -> bool {
        !self.held.contains_key(key)
            && self
                .queued
                .get(key)
                .is_none_or(|q| q.front().is_none_or(|(o, _)| *o == owner))
    }

    /// The oldest age among `key`'s holder and its queued waiters: every transaction that holds the
    /// key before a newcomer can, each of which may then wait for a key the newcomer holds.
    fn oldest_ahead(&self, key: &HeldKey) -> Option<u64> {
        let holder = self.held.get(key).map(|(_, a)| *a);
        let ahead = self.queued.get(key).into_iter().flatten().map(|(_, a)| *a);
        holder.into_iter().chain(ahead).min()
    }

    /// Takes `owner` out of `key`'s queue.
    fn leave(&mut self, key: &HeldKey, owner: u64) {
        if let Some(q) = self.queued.get_mut(key) {
            q.retain(|(o, _)| *o != owner);
            if q.is_empty() {
                self.queued.remove(key);
            }
        }
    }
}

/// Keys one acquisition took. Dropped without [`FlightGrant::keep`], it gives them back, so a
/// refusal, a timeout or an error part way frees exactly what this call took.
struct FlightGrant<'a> {
    table: &'a SingleFlight,
    owner: u64,
    keys: Vec<HeldKey>,
    /// True when the call waited for another holder.
    waited: bool,
}

impl FlightGrant<'_> {
    fn keep(mut self) {
        self.keys.clear();
    }
}

impl Drop for FlightGrant<'_> {
    fn drop(&mut self) {
        if !self.keys.is_empty() {
            self.table.release(self.owner, self.keys.iter());
        }
    }
}

impl SingleFlight {
    /// Test only: how many transactions wait in `key`'s line right now (see `KeyLocks::waiting`).
    #[cfg(test)]
    pub(crate) fn waiting(&self, key: &HeldKey) -> usize {
        lock(&self.table).queued.get(key).map_or(0, VecDeque::len)
    }

    /// Takes `keys` (sorted, unique) for `owner` of age `age`. A key `owner` already holds is skipped.
    /// A key another owner holds, or that earlier callers already wait for, is waited for, up to
    /// `deadline`, in arrival order: waiters for one key take it first come, first served. The caller
    /// may wait when it holds no key yet (`holds_keys` false and nothing taken by this call) or is
    /// older than the holder and every waiter ahead of it; otherwise the call is refused with
    /// `write_conflict` (wait-die: every wait goes from a holder to younger transactions, or from a
    /// transaction that holds nothing, so no wait cycle can form, and a rerun that keeps its age
    /// becomes the oldest and gets through).
    fn acquire(
        &self,
        owner: u64,
        age: u64,
        keys: &[HeldKey],
        holds_keys: bool,
        deadline: Option<Instant>,
    ) -> Result<FlightGrant<'_>> {
        let mut grant = FlightGrant {
            table: self,
            owner,
            keys: Vec::with_capacity(keys.len()),
            waited: false,
        };
        let mut table = lock(&self.table);
        for key in keys {
            if table.held.get(key).is_some_and(|(o, _)| *o == owner) {
                continue;
            }
            if table.turn(key, owner) {
                table.held.insert(key.clone(), (owner, age));
                grant.keys.push(key.clone());
                continue;
            }
            let holds = holds_keys || !grant.keys.is_empty();
            // The waiters ahead only leave while this call waits (a newcomer joins behind it), so the
            // check is made once.
            if holds && table.oldest_ahead(key).is_some_and(|a| age >= a) {
                drop(table);
                return Err(single_flight_conflict(key));
            }
            table
                .queued
                .entry(key.clone())
                .or_default()
                .push_back((owner, age));
            grant.waited = true;
            while !table.turn(key, owner) {
                table = match deadline {
                    None => self.released.wait(table).unwrap_or_else(|p| p.into_inner()),
                    Some(at) => {
                        let now = Instant::now();
                        if now >= at {
                            table.leave(key, owner);
                            drop(table);
                            self.released.notify_all();
                            return Err(key_wait_timeout(key));
                        }
                        self.released
                            .wait_timeout(table, at - now)
                            .unwrap_or_else(|p| p.into_inner())
                            .0
                    }
                };
            }
            table.leave(key, owner);
            // A key freed just as the deadline passed is not taken after it; the next waiter is.
            if deadline_passed(deadline) {
                drop(table);
                self.released.notify_all();
                return Err(key_wait_timeout(key));
            }
            table.held.insert(key.clone(), (owner, age));
            grant.keys.push(key.clone());
        }
        drop(table);
        Ok(grant)
    }

    /// Gives back the listed keys `owner` holds.
    fn release<'k>(&self, owner: u64, keys: impl Iterator<Item = &'k HeldKey>) {
        let mut table = lock(&self.table);
        for key in keys {
            if table.held.get(key).is_some_and(|(o, _)| *o == owner) {
                table.held.remove(key);
            }
        }
        drop(table);
        self.released.notify_all();
    }

    /// True when another transaction waits for a key `owner` holds: `owner` must not wait for
    /// anything itself then (the guard of its admission waits, `occ_kv.rs`).
    fn someone_waits_on(&self, owner: u64) -> bool {
        let table = lock(&self.table);
        table.queued.iter().any(|(key, line)| {
            !line.is_empty() && table.held.get(key).is_some_and(|(o, _)| *o == owner)
        })
    }

    /// Gives back every key `owner` holds.
    fn release_all(&self, owner: u64) {
        let mut table = lock(&self.table);
        let before = table.held.len();
        table.held.retain(|_, (o, _)| *o != owner);
        let changed = table.held.len() != before;
        drop(table);
        if changed {
            self.released.notify_all();
        }
    }

    /// The holder of `key`, for tests.
    #[cfg(test)]
    pub(crate) fn holder(&self, key: &HeldKey) -> Option<u64> {
        lock(&self.table).held.get(key).map(|(o, _)| *o)
    }
}

/// Owner ids of optimistic transactions (single flight), unique per process.
static NEXT_OWNER: AtomicU64 = AtomicU64::new(1);

// ---------------------------------------------------------------------------------------------
// Layers
// ---------------------------------------------------------------------------------------------

/// One buffered write of a layer. Serialized transactions only ever make `Set`.
#[derive(Debug, Clone, PartialEq, Eq)]
enum LayerOp {
    /// The value (`None`: deleted).
    Set(Option<Vec<u8>>),
    /// Add to an 8-byte little-endian i64 (absent = 0).
    Add(i64),
    /// Raise an 8-byte big-endian u64 (absent = 0) to at least this value.
    Max(u64),
    /// Add to an 8-byte big-endian u64 (absent = 0).
    AddBe(u64),
    /// Adds and add-or-removes of an 8-byte little-endian i64 (absent = 0), at least one of them an
    /// add-or-remove, combined exactly (`CounterOp`).
    AddOrRemove(CounterOp),
}

fn decode_le_i64(bytes: Option<&[u8]>) -> Result<i64> {
    match bytes {
        None => Ok(0),
        Some(b) => Ok(i64::from_le_bytes(b.try_into().map_err(|_| {
            StoreError::new(STORE_CORRUPT, "a counter record is not 8 bytes")
        })?)),
    }
}

fn decode_be_u64(bytes: Option<&[u8]>) -> Result<u64> {
    match bytes {
        None => Ok(0),
        Some(b) => keys::be8(b)
            .ok_or_else(|| StoreError::new(STORE_CORRUPT, "an id sequence record is not 8 bytes")),
    }
}

/// The value `op` leaves on a key whose value below it is `below`.
fn resolve(op: &LayerOp, below: Option<&[u8]>) -> Result<Option<Vec<u8>>> {
    Ok(match op {
        LayerOp::Set(v) => v.clone(),
        LayerOp::Add(d) => Some(
            decode_le_i64(below)?
                .wrapping_add(*d)
                .to_le_bytes()
                .to_vec(),
        ),
        LayerOp::Max(m) => Some(decode_be_u64(below)?.max(*m).to_be_bytes().to_vec()),
        LayerOp::AddBe(d) => Some(
            decode_be_u64(below)?
                .wrapping_add(*d)
                .to_be_bytes()
                .to_vec(),
        ),
        LayerOp::AddOrRemove(c) => c
            .apply(decode_le_i64(below)?)
            .map(|v| v.to_le_bytes().to_vec()),
    })
}

/// `upper` applied after `lower`, written into `lower`; two counter operations are joined in
/// place, so a transaction that adds to one counter many times stays linear.
fn compose_into(lower: &mut LayerOp, upper: LayerOp) -> Result<()> {
    match (&mut *lower, upper) {
        (LayerOp::AddOrRemove(a), LayerOp::AddOrRemove(b)) => a.append(&b),
        (LayerOp::AddOrRemove(a), LayerOp::Add(b)) => a.append(&CounterOp::add(b)),
        (_, upper) => *lower = compose(lower, upper)?,
    }
    Ok(())
}

/// `upper` applied after `lower`, as one operation.
fn compose(lower: &LayerOp, upper: LayerOp) -> Result<LayerOp> {
    Ok(match (lower, upper) {
        (_, LayerOp::Set(v)) => LayerOp::Set(v),
        (LayerOp::Set(v), op) => LayerOp::Set(resolve(&op, v.as_deref())?),
        (LayerOp::Add(a), LayerOp::Add(b)) => LayerOp::Add(a.wrapping_add(b)),
        (LayerOp::Max(a), LayerOp::Max(b)) => LayerOp::Max((*a).max(b)),
        (LayerOp::AddBe(a), LayerOp::AddBe(b)) => LayerOp::AddBe(a.wrapping_add(b)),
        // Exact: an add after a removal starts from zero.
        (LayerOp::Add(a), LayerOp::AddOrRemove(b)) => {
            LayerOp::AddOrRemove(CounterOp::add(*a).then(&b))
        }
        (LayerOp::AddOrRemove(a), LayerOp::AddOrRemove(b)) => LayerOp::AddOrRemove(a.then(&b)),
        (LayerOp::AddOrRemove(a), LayerOp::Add(b)) => {
            LayerOp::AddOrRemove(a.then(&CounterOp::add(b)))
        }
        (LayerOp::Add(_), LayerOp::Max(_)) | (LayerOp::Max(_), LayerOp::Add(_)) => {
            return Err(StoreError::invalid(
                "a counter key is also an id sequence inside the transaction",
            ));
        }
        (LayerOp::AddBe(_) | LayerOp::AddOrRemove(_), LayerOp::Max(_))
        | (LayerOp::Max(_), LayerOp::AddBe(_) | LayerOp::AddOrRemove(_)) => {
            return Err(StoreError::invalid(
                "a counter key is also an id sequence inside the transaction",
            ));
        }
        (LayerOp::AddBe(_), LayerOp::Add(_) | LayerOp::AddOrRemove(_))
        | (LayerOp::Add(_) | LayerOp::AddOrRemove(_), LayerOp::AddBe(_)) => {
            return Err(StoreError::invalid(
                "a counter key has two encodings inside the transaction",
            ));
        }
    })
}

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
    writes: BTreeMap<Vec<u8>, LayerOp>,
    locks: BTreeSet<HeldKey>,
    /// Admission checks (`counter_below`) kept by this layer, handed to the base when the layer
    /// merges into it (optimistic mode).
    guards: Vec<(Vec<u8>, CounterGuard)>,
    /// What the layer's statements say about themselves for the commit record (multi-user mode):
    /// kept and dropped with the layer's writes.
    meta: CommitMeta,
}

impl Layer {
    fn is_empty(&self) -> bool {
        self.writes.is_empty() && self.guards.is_empty()
    }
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
    /// directly and never roll back with a layer; only a whole-transaction end without a commit
    /// writes these forward.
    allocated: BTreeMap<Vec<u8>, u64>,
    /// Serialized mode: the value each key held before the transaction first wrote it into the base
    /// (`None`: absent). A rollback that must write sequences forward puts these back in the same
    /// base write, so it never releases the writer before the sequences are saved. Optimistic mode
    /// keeps none: its base writes nothing until it commits.
    undo: BTreeMap<Vec<u8>, Option<Vec<u8>>>,
    optimistic: bool,
    /// True once the transaction read or wrote anything (optimistic mode: a transaction that has not
    /// may take a fresh snapshot after a single-flight wait).
    touched: Cell<bool>,
    /// The commit meta of the statements merged into the base (`Layer::meta`).
    meta: CommitMeta,
    /// Set when a statement or a savepoint, commit or page-key change panicked, when a statement's
    /// merge into the base failed part way, or when a dropped layer's id counters could not be
    /// written back. From then on every read, write, savepoint and commit refuses (Postgres's
    /// "current transaction is aborted", SQLSTATE 25P02); only a rollback ends the transaction.
    aborted: bool,
    /// The transaction in the brain's record of writes in flight (`write_watch.rs`); released once the transaction has
    /// committed or rolled back. Declared last, so a transaction dropped without an end releases it after its rollback.
    /// Registered only with multi-user mode off: in multi-user mode the transaction's registration (`open_writes.rs`)
    /// holds the cycle's listing instant back.
    in_flight: Option<crate::write_watch::WatchGuard>,
}

/// An open transaction. Shared by the bound [`Store`] and every reader it hands out.
pub struct OpenTransaction {
    state: Mutex<State>,
    /// Held for a whole statement, savepoint change, commit or rollback, so two of them never
    /// interleave on one layer stack. Readers do not take it.
    exclusive: Mutex<()>,
    kv: Arc<dyn Kv>,
    /// Set at `begin_transaction` or by `set_transaction_read_only`; never cleared while it is open.
    read_only: AtomicBool,
    /// Opened read-only, so it never wrote and its commit writes nothing.
    opened_read_only: bool,
    /// Owned by a [`Transaction`] (`begin_with`): only its `commit` and `rollback` end it; the bound
    /// store's `commit_transaction` and `rollback_transaction` refuse with `invalid_state`.
    owned: bool,
    optimistic: bool,
    deadline: Option<Instant>,
    /// The single-flight owner id (optimistic mode), its age and the brain's table.
    owner: u64,
    age: u64,
    flights: Arc<SingleFlight>,
    /// The first `write_conflict` (or deadline) the transaction met (optimistic mode): its commit
    /// returns it.
    doomed: Mutex<Option<StoreError>>,
    #[allow(dead_code)] // lane L2 stamps it on the write journal
    origin: Option<WriteOrigin>,
    /// Multi-user mode: the transaction's start, registered as an open write until it ends, so the
    /// cycle's listing instant stays before it (`open_writes.rs`, `cycle_window.rs`).
    pub(crate) registration: crate::open_writes::Registration,
    /// The primary fence of the store it began on (`primary.rs`): judged again at its commit, and carried by the
    /// id-sequence write of a refusal or a rollback.
    fencer: crate::primary::Fencer,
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
impl Drop for OpenTransaction {
    fn drop(&mut self) {
        let state = self.state.get_mut().unwrap_or_else(|e| e.into_inner());
        let _ = state.roll_back(&self.kv, &self.fencer);
        if self.optimistic {
            self.flights.release_all(self.owner);
        }
        self.registration.release();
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

/// The transaction's exclusive lock for one statement, savepoint change, commit, rollback,
/// read-only switch or page-key change (`hold_page_keys`, `single_flight`)
/// ([`Transaction::exclusive`]). A panic that unwinds out of that step drops the running
/// statement's layer and leaves the transaction rollback-only, before the lock is released. That
/// only touches memory: a store call that failed or panicked during the unwind could leave a
/// half-made change or abort the process. The id counters the statement raised stay in
/// `State::counters`, so the rollback writes them forward.
struct Exclusive<'a> {
    tx: &'a OpenTransaction,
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

#[cfg(test)]
thread_local! {
    /// Test seam: runs in an optimistic commit right after its savepoints merged, before the deadline
    /// is checked again.
    static AFTER_SAVEPOINT_MERGE: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        std::cell::RefCell::new(None);
}

#[cfg(test)]
thread_local! {
    /// Test seam: runs in an optimistic commit right after its primary fence was judged, before the commit is handed
    /// to the pipeline.
    pub(crate) static AFTER_COMMIT_FENCE: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        std::cell::RefCell::new(None);
}

fn after_commit_fence() {
    #[cfg(test)]
    if let Some(hook) = AFTER_COMMIT_FENCE.with(|h| h.borrow_mut().take()) {
        hook();
    }
}

fn after_savepoint_merge() {
    #[cfg(test)]
    if let Some(hook) = AFTER_SAVEPOINT_MERGE.with(|h| h.borrow_mut().take()) {
        hook();
    }
}

/// The hook a test sets in `EXCLUSIVE_STEP`.
#[cfg(test)]
type ExclusiveStepHook = Box<dyn FnMut(&str)>;

#[cfg(test)]
thread_local! {
    /// Test seam: runs in `single_flight`, `set_transaction_read_only` and the rollback right after
    /// each takes the transaction's exclusive lock, given the step's name; a test panics from it to
    /// stand for a step that panics while it holds the lock.
    static EXCLUSIVE_STEP: std::cell::RefCell<Option<ExclusiveStepHook>> =
        std::cell::RefCell::new(None);
}

fn exclusive_step(step: &str) {
    #[cfg(test)]
    EXCLUSIVE_STEP.with(|hook| {
        if let Some(hook) = hook.borrow_mut().as_mut() {
            hook(step);
        }
    });
    #[cfg(not(test))]
    let _ = step;
}

/// Where a rollback has released the store's writer: the test seam runs here.
fn rollback_released_writer() {
    #[cfg(test)]
    if let Some(hook) = ROLLBACK_RELEASED_WRITER.with(|h| h.borrow_mut().take()) {
        hook();
    }
}

fn is_counter_key(key: &[u8]) -> bool {
    key.first() == Some(&keys::META) && key[1..].starts_with(b"next_")
}

/// True for an allocator record: `M` + `next_...` holding 8 bytes.
fn counter_value(key: &[u8], value: &[u8]) -> Option<u64> {
    if !is_counter_key(key) {
        return None;
    }
    keys::be8(value)
}

/// The counters an end without a commit writes forward: each counter's highest value, and each
/// sequence's highest allocation unless its ids went back (`given_back`).
fn forward_counters(
    mut counters: BTreeMap<Vec<u8>, u64>,
    allocated: BTreeMap<Vec<u8>, u64>,
    given_back: &BTreeSet<Vec<u8>>,
) -> BTreeMap<Vec<u8>, u64> {
    for (key, value) in allocated {
        if given_back.contains(&key) {
            continue;
        }
        let seen = counters.entry(key).or_insert(value);
        *seen = (*seen).max(value);
    }
    counters
}

/// Raises every listed id sequence in a write of its own that holds only `raise_counter`
/// operations, so it never conflicts and never overwrites another writer (optimistic mode).
///
/// On a store under the primary fence (`primary.rs`) the write carries the fence, and a store that must not write
/// (its lease is gone) skips it: it writes nothing more, and multi-user mode (which every primary runs in) reserved
/// each id range on disk before handing an id out, so no id it handed out is handed out again.
fn raise_forward(
    kv: &Arc<dyn Kv>,
    counters: BTreeMap<Vec<u8>, u64>,
    fencer: &crate::primary::Fencer,
) -> Result<()> {
    if counters.is_empty() {
        return Ok(());
    }
    let mut write = kv.begin_write()?;
    match fencer.fence(&*write) {
        Ok(Some(fence)) => write.set_commit_meta(CommitMeta {
            fence: Some(Box::new(fence)),
            ..CommitMeta::default()
        }),
        Ok(None) => {}
        Err(e) if e.code == crate::error::LEASE_LOST => return Ok(()),
        Err(e) => return Err(e),
    }
    for (key, value) in counters {
        write.raise_counter(&key, value)?;
    }
    match write.commit() {
        Err(e) if e.code == crate::error::LEASE_LOST => Ok(()),
        other => other.map(|_| ()),
    }
}

/// One layer's writes in a key range, in scan order: a key and its operation.
type LayerEntries<'a> = Box<dyn Iterator<Item = (&'a Vec<u8>, &'a LayerOp)> + 'a>;

/// The writes of a transaction's overlay layers in one key range, merged in scan order without copying a value: the
/// layers are given top first. A key several layers wrote yields their operations top first, up to the first `Set`
/// (what is below a `Set` cannot show).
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

    /// The next key in scan order, without consuming it.
    fn peek_key(&mut self) -> Option<&'a [u8]> {
        let i = self.leader()?;
        self.layers[i].peek().map(|&(key, _)| key.as_slice())
    }

    /// Consumes the next key in scan order from every layer that wrote it, with those operations, top layer first,
    /// ending at the first `Set`.
    fn take(&mut self) -> Option<(&'a [u8], Vec<&'a LayerOp>)> {
        let i = self.leader()?;
        let key: &'a Vec<u8> = self.layers[i].peek().map(|&(key, _)| key)?;
        let mut ops: Vec<&'a LayerOp> = Vec::new();
        let mut set = false;
        for layer in &mut self.layers {
            if layer.peek().is_some_and(|&(k, _)| k == key)
                && let Some((_, op)) = layer.next()
                && !set
            {
                set = matches!(op, LayerOp::Set(_));
                ops.push(op);
            }
        }
        Some((key.as_slice(), ops))
    }
}

/// The value the operations `ops` (top first) leave on a key whose value below them is `below`, borrowed when the top
/// operation is a `Set`.
fn effective<'a>(
    ops: &[&'a LayerOp],
    below: Option<&[u8]>,
) -> Result<Option<std::borrow::Cow<'a, [u8]>>> {
    if let Some(LayerOp::Set(value)) = ops.first() {
        return Ok(value.as_deref().map(std::borrow::Cow::Borrowed));
    }
    let mut value: Option<Vec<u8>> = below.map(<[u8]>::to_vec);
    for op in ops.iter().rev() {
        value = resolve(op, value.as_deref())?;
    }
    Ok(value.map(std::borrow::Cow::Owned))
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
        self.touched.set(true);
        let mut above: Vec<&LayerOp> = Vec::new();
        for layer in self.layers_top_down() {
            if let Some(op) = layer.writes.get(key) {
                if let LayerOp::Set(value) = op {
                    return Self::apply_above(value.clone(), &above);
                }
                above.push(op);
            }
        }
        let value = base.get(key)?;
        Self::apply_above(value, &above)
    }

    /// Applies the operations of the layers above a value, lowest first (`above` is top first).
    fn apply_above(mut value: Option<Vec<u8>>, above: &[&LayerOp]) -> Result<Option<Vec<u8>>> {
        for op in above.iter().rev() {
            value = resolve(op, value.as_deref())?;
        }
        Ok(value)
    }

    fn scan(
        &self,
        start: &[u8],
        end: &[u8],
        reverse: bool,
        f: &mut dyn FnMut(&[u8], &[u8]) -> bool,
    ) -> Result<()> {
        let base = self.base()?;
        self.touched.set(true);
        if start >= end {
            return Ok(());
        }
        // The overlay entries in range, read in place, the higher layer winning; nothing is copied before `f` runs.
        let mut overlay = Overlay::new(self.layers_top_down(), start, end, reverse);
        if overlay.peek_key().is_none() {
            return base.scan(start, end, reverse, f);
        }
        // `before(a, b)`: `a` comes first in scan order.
        let before = |a: &[u8], b: &[u8]| if reverse { a > b } else { a < b };
        let mut stopped = false;
        let mut failure: Option<StoreError> = None;
        base.scan(start, end, reverse, &mut |key, value| {
            while let Some(k) = overlay.peek_key()
                && before(k, key)
            {
                let Some((k, ops)) = overlay.take() else {
                    break;
                };
                match effective(&ops, None) {
                    Ok(Some(v)) => {
                        if !f(k, &v) {
                            stopped = true;
                            return false;
                        }
                    }
                    Ok(None) => {}
                    Err(e) => {
                        failure = Some(e);
                        stopped = true;
                        return false;
                    }
                }
            }
            if overlay.peek_key() == Some(key)
                && let Some((k, ops)) = overlay.take()
            {
                return match effective(&ops, Some(value)) {
                    Ok(Some(v)) => {
                        let go = f(k, &v);
                        stopped = !go;
                        go
                    }
                    Ok(None) => true,
                    Err(e) => {
                        failure = Some(e);
                        stopped = true;
                        false
                    }
                };
            }
            let go = f(key, value);
            stopped = !go;
            go
        })?;
        if let Some(e) = failure {
            return Err(e);
        }
        if !stopped {
            while let Some((key, ops)) = overlay.take() {
                if let Some(v) = effective(&ops, None)?
                    && !f(key, &v)
                {
                    break;
                }
            }
        }
        Ok(())
    }

    /// Writes into the top layer: the statement, else the top savepoint, else the base.
    fn write_top(&mut self, key: &[u8], value: Option<&[u8]>) -> Result<()> {
        self.write_top_op(key, LayerOp::Set(value.map(<[u8]>::to_vec)))
    }

    /// [`State::write_top`] for any layer operation.
    fn write_top_op(&mut self, key: &[u8], op: LayerOp) -> Result<()> {
        self.base()?;
        self.touched.set(true);
        let seen_value = match &op {
            LayerOp::Set(Some(v)) => counter_value(key, v),
            LayerOp::Max(m) if is_counter_key(key) => Some(*m),
            _ => None,
        };
        if let Some(v) = seen_value {
            let seen = self.counters.entry(key.to_vec()).or_insert(v);
            *seen = (*seen).max(v);
        }
        let layer = match self.statement.as_mut() {
            Some(layer) => Some(layer),
            None => self.savepoints.last_mut(),
        };
        match layer {
            Some(layer) => {
                match layer.writes.get_mut(key) {
                    Some(lower) => compose_into(lower, op)?,
                    None => {
                        layer.writes.insert(key.to_vec(), op);
                    }
                }
                Ok(())
            }
            None => self.apply_base(key, op),
        }
    }

    /// Hands one layer operation to the base.
    fn apply_base(&mut self, key: &[u8], op: LayerOp) -> Result<()> {
        match op {
            LayerOp::Set(value) => self.put_base(key, value.as_deref()),
            LayerOp::Add(delta) => self.base.as_mut().ok_or_else(closed)?.add_i64(key, delta),
            LayerOp::AddBe(delta) => self
                .base
                .as_mut()
                .ok_or_else(closed)?
                .add_u64_be(key, delta),
            LayerOp::AddOrRemove(c) => {
                // The same update as the base's own calls, in order (`CounterOp::calls`).
                let base = self.base.as_mut().ok_or_else(closed)?;
                for call in c.calls() {
                    match call {
                        Ok(delta) => base.add_i64(key, delta)?,
                        Err(delta) => base.add_i64_or_remove(key, delta)?,
                    }
                }
                Ok(())
            }
            LayerOp::Max(value) => self
                .base
                .as_mut()
                .ok_or_else(closed)?
                .raise_counter(key, value),
        }
    }

    /// Writes into the base, first keeping what the key held before (`undo`, serialized mode only).
    /// It makes no rollback-only check: its callers check first (`write_top_op`), or mark the
    /// transaction aborted while they merge (`merge_down`).
    fn put_base(&mut self, key: &[u8], value: Option<&[u8]>) -> Result<()> {
        let base = self.base.as_mut().ok_or_else(closed)?;
        if !self.optimistic && !self.undo.contains_key(key) {
            self.undo.insert(key.to_vec(), base.get(key)?);
        }
        match value {
            Some(v) => base.put(key, v),
            None => base.delete(key),
        }
    }

    /// Takes `count` ids from the base's allocator and remembers the highest value the sequence
    /// took, so an end without a commit writes it forward.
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
        self.touched.set(true);
        let base = self.base.as_mut().ok_or_else(closed)?;
        let first = base.allocate(key, count)?;
        let end = first + count;
        let seen = self.allocated.entry(key.to_vec()).or_insert(end);
        *seen = (*seen).max(end);
        Ok(first)
    }

    /// `counter_below` inside a statement (optimistic mode): decided over the layers and the base
    /// without a read of the counter when it passes; the check is kept by the top layer and reaches
    /// the base only when that layer merges into it.
    fn counter_below(&mut self, key: &[u8], cap: i64) -> Result<Option<i64>> {
        self.base()?;
        self.touched.set(true);
        // The layers' counter operations, combined lowest first; any other write means a read.
        let mut combined = Some(CounterOp::add(0));
        let mut above = self
            .layers_top_down()
            .filter_map(|layer| layer.writes.get(key))
            .collect::<Vec<_>>();
        above.reverse();
        for op in above {
            combined = match (combined, op) {
                (Some(mut c), LayerOp::Add(d)) => {
                    c.append(&CounterOp::add(*d));
                    Some(c)
                }
                (Some(mut c), LayerOp::AddOrRemove(next)) => {
                    c.append(next);
                    Some(c)
                }
                _ => None,
            };
        }
        let Some(combined) = combined else {
            // A key a layer set outright (its value is the layers' own) or holds in another
            // encoding: decide on the value itself, which `get` gives with the layers applied.
            let set = self
                .layers_top_down()
                .any(|layer| matches!(layer.writes.get(key), Some(LayerOp::Set(_))));
            if !set {
                // The value depends on the base's: first the same wait as any admission. Under
                // `i64::MIN` every value is refused, so the base decides nothing here; it returns
                // the value it read, or `write_conflict` when it waited (its snapshot is older
                // than the holder's commit).
                let base = self.base.as_mut().ok_or_else(closed)?;
                base.counter_check(key, &CounterOp::add(0), i64::MIN)?;
            }
            let value = decode_le_i64(self.get(key)?.as_deref())?;
            return Ok((value >= cap).then_some(value));
        };
        // The base decides on the exact value its own writes and then the layers' leave, after
        // the same wait as any admission, and gives the check that keeps the decision.
        let base = self.base.as_mut().ok_or_else(closed)?;
        match base.counter_check(key, &combined, cap)? {
            CounterCheck::Refused(value) => Ok(Some(value)),
            CounterCheck::Admitted { guard } => {
                let Some(guard) = guard else {
                    return Ok(None);
                };
                let layer = match self.statement.as_mut() {
                    Some(layer) => Some(layer),
                    None => self.savepoints.last_mut(),
                };
                match layer {
                    Some(layer) => layer.guards.push((key.to_vec(), guard)),
                    None => self
                        .base
                        .as_mut()
                        .ok_or_else(closed)?
                        .add_guard(key, guard)?,
                }
                Ok(None)
            }
        }
    }

    /// Merges `layer` into what is now the top (the statement's parent savepoint, or the base). A
    /// merge into the base that fails part way leaves the transaction rollback-only, so the half
    /// of it already in the base is never committed.
    fn merge_down(&mut self, layer: Layer) -> Result<()> {
        if let Some(parent) = self.savepoints.last_mut() {
            for (key, op) in layer.writes {
                match parent.writes.get_mut(&key) {
                    Some(lower) => compose_into(lower, op)?,
                    None => {
                        parent.writes.insert(key, op);
                    }
                }
            }
            parent.locks.extend(layer.locks);
            parent.guards.extend(layer.guards);
            parent.meta.absorb(layer.meta);
            return Ok(());
        }
        self.root_locks.extend(layer.locks);
        self.meta.absorb(layer.meta);
        self.base()?;
        // Rollback-only until the whole layer is in the base: a store error or a panic part way
        // leaves the base holding only some of the statement's writes, which no commit may keep.
        // The state lock is held for the whole merge, so no other caller sees the mark.
        self.aborted = true;
        for (key, op) in layer.writes {
            #[cfg(test)]
            MERGE_BASE_WRITE.with(|seam| {
                if let Some(seam) = seam.borrow_mut().as_mut() {
                    seam(&key, self.aborted);
                }
            });
            self.apply_base(&key, op)?;
        }
        let base = self.base.as_mut().ok_or_else(closed)?;
        for (key, guard) in layer.guards {
            base.add_guard(&key, guard)?;
        }
        self.aborted = false;
        Ok(())
    }

    /// The counters and sequences to write forward when the transaction ends without a commit,
    /// taken out of the state.
    fn take_counters(&mut self) -> BTreeMap<Vec<u8>, u64> {
        forward_counters(
            std::mem::take(&mut self.counters),
            std::mem::take(&mut self.allocated),
            &BTreeSet::new(),
        )
    }

    /// Ends the transaction without keeping its writes. Serialized: with no sequence to write
    /// forward the base is dropped; otherwise, in the same base write and so before the writer is
    /// released, every key the transaction wrote gets its earlier value back, every sequence is raised
    /// to the highest value the transaction took, and that write commits: no other writer can take an
    /// id the transaction handed out. Optimistic: the base is dropped and the sequences are raised in a
    /// write of their own (`raise_forward`). Rolling back an ended transaction does nothing.
    ///
    /// With the commit log on, a serialized rollback also drops its base (it never commits) and
    /// raises the sequences in a write of their own, as an optimistic one does: either way a
    /// rollback's only log record holds counter operations, never data.
    fn roll_back(&mut self, kv: &Arc<dyn Kv>, fencer: &crate::primary::Fencer) -> Result<()> {
        let result = self.roll_back_writes(kv, fencer);
        // Nothing the transaction wrote is visible now, so it no longer holds the listing instant back.
        self.in_flight = None;
        result
    }

    fn roll_back_writes(
        &mut self,
        kv: &Arc<dyn Kv>,
        fencer: &crate::primary::Fencer,
    ) -> Result<()> {
        let Some(mut base) = self.base.take() else {
            return Ok(());
        };
        self.savepoints.clear();
        self.statement = None;
        self.aborted = false;
        self.root_locks.clear();
        // A rollback carries no write: its commit (counters only) names no request.
        self.meta = CommitMeta::default();
        let undo = std::mem::take(&mut self.undo);
        let counters = self.take_counters();
        if self.optimistic || kv.commit_log_enabled() {
            drop(base);
            return raise_forward(kv, counters, fencer);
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
            if self.optimistic {
                // Raised without a read, so it adds nothing to the read set.
                self.write_top_op(&key, LayerOp::Max(value))?;
                continue;
            }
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

    /// True when the transaction has observed nothing and written nothing (optimistic mode).
    fn pristine(&self) -> bool {
        !self.touched.get()
            && self.statement.is_none()
            && self.savepoints.iter().all(Layer::is_empty)
            && self.counters.is_empty()
            && self.allocated.is_empty()
            && self.undo.is_empty()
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
    let (mut lo, mut hi) = (start.to_vec(), end.to_vec());
    loop {
        let mut batch: Vec<(Vec<u8>, Vec<u8>)> = Vec::new();
        let mut bytes = 0usize;
        let mut full = false;
        lock(state).scan(&lo, &hi, reverse, &mut |k, v| {
            bytes += k.len() + v.len();
            batch.push((k.to_vec(), v.to_vec()));
            full = batch.len() >= SCAN_BATCH || bytes >= SCAN_BATCH_BYTES;
            #[cfg(test)]
            MAX_BATCH_BYTES.with(|m| m.set(m.get().max(bytes)));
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
struct TxReader(Arc<OpenTransaction>);

impl KvRead for TxReader {
    fn get(&self, key: &[u8]) -> Result<Option<Vec<u8>>> {
        // Noted while the state is locked, so a commit cannot pass its check in between.
        let state = lock(&self.0.state);
        self.0.note(state.get(key))
    }
    fn scan(
        &self,
        start: &[u8],
        end: &[u8],
        reverse: bool,
        f: &mut dyn FnMut(&[u8], &[u8]) -> bool,
    ) -> Result<()> {
        let result = scan_unlocked(&self.0.state, start, end, reverse, f);
        self.0.note(result)
    }
}

/// The `KvWrite` a statement's closure gets: writes go to the statement layer, reads see the
/// merged view. `commit` is the statement's end, not the caller's to call.
struct StatementWriter<'a>(&'a OpenTransaction);

impl KvRead for StatementWriter<'_> {
    /// A conflict met here dooms the transaction at once, even when the statement catches it.
    fn get(&self, key: &[u8]) -> Result<Option<Vec<u8>>> {
        let state = lock(&self.0.state);
        self.0.note(state.get(key))
    }
    fn scan(
        &self,
        start: &[u8],
        end: &[u8],
        reverse: bool,
        f: &mut dyn FnMut(&[u8], &[u8]) -> bool,
    ) -> Result<()> {
        let result = scan_unlocked(&self.0.state, start, end, reverse, f);
        self.0.note(result)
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
    fn raise_counter(&mut self, key: &[u8], value: u64) -> Result<()> {
        if !self.0.optimistic {
            return serialized_raise_counter(self, key, value);
        }
        lock(&self.0.state).write_top_op(key, LayerOp::Max(value))
    }
    fn add_i64(&mut self, key: &[u8], delta: i64) -> Result<()> {
        if !self.0.optimistic {
            // The trait's own default, error message included.
            let value = crate::kv::read_i64(&*self, key)?.wrapping_add(delta);
            return self.put(key, &value.to_le_bytes());
        }
        lock(&self.0.state).write_top_op(key, LayerOp::Add(delta))
    }
    fn add_u64_be(&mut self, key: &[u8], delta: u64) -> Result<()> {
        if !self.0.optimistic {
            // The trait's own default: a serialized transaction holds the writer.
            let value = decode_be_u64(self.get(key)?.as_deref())
                .map_err(|_| StoreError::new(STORE_CORRUPT, "bad counter record"))?;
            return self.put(key, &value.wrapping_add(delta).to_be_bytes());
        }
        lock(&self.0.state).write_top_op(key, LayerOp::AddBe(delta))
    }
    fn add_i64_or_remove(&mut self, key: &[u8], delta: i64) -> Result<()> {
        if !self.0.optimistic {
            // The trait's own default: a serialized transaction holds the writer.
            let value = decode_le_i64(self.get(key)?.as_deref())?.wrapping_add(delta);
            return if value > 0 {
                self.put(key, &value.to_le_bytes())
            } else {
                self.delete(key)
            };
        }
        lock(&self.0.state).write_top_op(key, LayerOp::AddOrRemove(CounterOp::add_or_remove(delta)))
    }
    fn counter_below(&mut self, key: &[u8], cap: i64) -> Result<Option<i64>> {
        if !self.0.optimistic {
            let value = crate::kv::read_i64(&*self, key)?;
            return Ok((value >= cap).then_some(value));
        }
        let result = lock(&self.0.state).counter_below(key, cap);
        self.0.note(result)
    }
    fn commit(self: Box<Self>) -> Result<u64> {
        Err(StoreError::new(
            INVALID_STATE,
            "a statement inside a transaction commits with the transaction",
        ))
    }
    /// The statement's meta joins its layer, so it is kept or dropped with the statement.
    fn set_commit_meta(&mut self, meta: CommitMeta) {
        if let Some(layer) = lock(&self.0.state).statement.as_mut() {
            layer.meta.absorb(meta);
        }
    }
}

/// A transaction's commit meta with the fence its commit was judged under (`primary.rs`), when it has one.
fn with_commit_fence(
    meta: CommitMeta,
    fence: Option<crate::commit_log::CommitFence>,
) -> CommitMeta {
    match fence {
        Some(fence) => {
            let mut meta = meta;
            meta.absorb(CommitMeta {
                fence: Some(Box::new(fence)),
                ..CommitMeta::default()
            });
            meta
        }
        None => meta,
    }
}

/// The trait default of `raise_counter`, kept for serialized transactions (read, then put when lower).
fn serialized_raise_counter(w: &mut StatementWriter<'_>, key: &[u8], value: u64) -> Result<()> {
    let current = match w.get(key)? {
        Some(bytes) => {
            keys::be8(&bytes).ok_or_else(|| StoreError::new(STORE_CORRUPT, "bad id counter"))?
        }
        None => 0,
    };
    if current < value {
        w.put(key, &value.to_be_bytes())?;
    }
    Ok(())
}

impl OpenTransaction {
    pub(crate) fn reader(self: &Arc<Self>) -> Box<dyn KvRead> {
        Box::new(TxReader(self.clone()))
    }

    /// Dooms an optimistic transaction on its first `write_conflict` (or deadline), then passes the
    /// result on.
    fn note<T>(&self, result: Result<T>) -> Result<T> {
        if self.optimistic
            && let Err(error) = &result
            && (error.code == WRITE_CONFLICT || error.code == crate::error::TIMEOUT)
        {
            let mut doomed = lock(&self.doomed);
            if doomed.is_none() {
                *doomed = Some(error.clone());
            }
        }
        result
    }

    /// Why an optimistic transaction can no longer commit, if it cannot.
    fn refusal(&self) -> Option<StoreError> {
        if !self.optimistic {
            // A deadline is set only in multi-user mode; a brain whose records opened on the
            // single-writer store still keeps it.
            return deadline_passed(self.deadline).then(transaction_deadline);
        }
        if let Some(error) = lock(&self.doomed).clone() {
            return Some(error);
        }
        deadline_passed(self.deadline).then(transaction_deadline)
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
            if let Some(error) = self.refusal() {
                return self.note(Err(error));
            }
            state.statement = Some(Layer::default());
        }
        let result = self.note(f(&mut StatementWriter(self)));
        let mut state = lock(&self.state);
        let Some(layer) = state.statement.take() else {
            return Err(closed());
        };
        match result {
            Ok(value) => {
                if let Err(error) = state.merge_down(layer) {
                    // Part of the layer may be in the layer below: nothing of this transaction commits.
                    self.doom(&error);
                    return Err(error);
                }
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

    /// Marks the transaction as unable to commit (optimistic mode): its commit returns `error`.
    fn doom(&self, error: &StoreError) {
        if self.optimistic {
            let mut doomed = lock(&self.doomed);
            if doomed.is_none() {
                *doomed = Some(error.clone());
            }
        }
    }

    /// Gives back every single-flight key of this transaction (optimistic mode).
    fn release_flights(&self) {
        if self.optimistic {
            self.flights.release_all(self.owner);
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

    fn transaction(&self) -> Result<&Arc<OpenTransaction>> {
        self.bound.as_ref().ok_or_else(|| {
            StoreError::new(INVALID_STATE, "this store is not bound to a transaction")
        })
    }

    /// Opens the write transaction and returns a store bound to it. Waits for the writer (a write
    /// that is already running) before it returns. `read_only` refuses every write with
    /// `read_only_transaction`; it still holds the writer, so its reads see one consistent state.
    pub fn begin_transaction(&self, read_only: bool) -> Result<Store> {
        self.begin_bound(TxnOptions {
            read_only,
            ..TxnOptions::default()
        })
    }

    /// Opens an explicit transaction with `options` (interface I-1).
    ///
    /// `TxnMode::Optimistic` needs a brain opened in multi-user mode on the concurrent store; any
    /// other brain refuses it with `invalid_state` (it never quietly runs serialized). The returned
    /// [`Transaction`] is the only handle that ends it: [`Transaction::store`] reads and writes
    /// through the transaction, and its `commit_transaction` / `rollback_transaction` refuse.
    pub fn begin_with(&self, options: TxnOptions) -> Result<Transaction> {
        Ok(Transaction {
            store: self.begin_inner(options, true)?,
        })
    }

    /// [`Store::begin_with`], returning the bound store itself (the binding's shape): its own
    /// `commit_transaction` and `rollback_transaction` end it. Optimistic mode is refused as there.
    pub fn begin_bound(&self, options: TxnOptions) -> Result<Store> {
        self.begin_inner(options, false)
    }

    fn begin_inner(&self, options: TxnOptions, owned: bool) -> Result<Store> {
        if self.bound.is_some() {
            return Err(StoreError::new(
                INVALID_STATE,
                "a transaction is already open on this store; nest with a savepoint",
            ));
        }
        let optimistic = options.mode == TxnMode::Optimistic;
        if optimistic && !(self.multiuser() && self.kv.occ_stats().is_some()) {
            return Err(StoreError::new(
                INVALID_STATE,
                "an optimistic transaction needs a brain opened in multi-user mode on the concurrent store; open it with the multi-user switch on, or begin a serialized transaction",
            ));
        }
        if deadline_passed(options.deadline) {
            return Err(transaction_deadline());
        }
        let mut base = if optimistic && !options.retry_keys.is_empty() {
            let keys: BTreeSet<Vec<u8>> = options.retry_keys.iter().cloned().collect();
            self.kv.begin_write_locked_until(&keys, options.deadline)?
        } else if optimistic {
            self.kv.begin_write()?
        } else {
            self.kv.begin_write_exclusive()?
        };
        let owner = NEXT_OWNER.fetch_add(1, Ordering::Relaxed);
        if optimistic {
            // The transaction may hold page keys: an admission that waits for a key a retried
            // write holds stops with `write_conflict` once another transaction waits for one of
            // them, so the two never wait for each other (`occ_kv.rs`, `counter_below`).
            let flights = self.flights.clone();
            base.set_key_wait_guard(
                Arc::new(move || flights.someone_waits_on(owner)),
                options.deadline,
            );
        }
        // Multi-user mode: the start is read under the open-write registry's lock and kept for the
        // transaction's clock (`bound_to`). With the mode off the clock starts as before.
        let registration = if self.multiuser() {
            crate::open_writes::Registration::open(&self.open_writes, &*self.env)
        } else {
            crate::open_writes::Registration::none()
        };
        // Noted before the transaction's clock starts, so the start it holds back is never later than the clock's.
        // Multi-user mode holds the instant back through the registration above (`open_writes.rs`) instead.
        let in_flight = if self.multiuser() {
            None
        } else {
            Some(self.writes.begin(self.env.now_micros()))
        };
        let tx = Arc::new(OpenTransaction {
            state: Mutex::new(State {
                base: Some(base),
                root_locks: BTreeSet::new(),
                savepoints: Vec::new(),
                statement: None,
                counters: BTreeMap::new(),
                allocated: BTreeMap::new(),
                undo: BTreeMap::new(),
                optimistic,
                touched: Cell::new(false),
                meta: CommitMeta::default(),
                aborted: false,
                in_flight,
            }),
            exclusive: Mutex::new(()),
            kv: self.kv.clone(),
            read_only: AtomicBool::new(options.read_only),
            opened_read_only: options.read_only,
            owned,
            optimistic,
            deadline: options.deadline,
            owner,
            age: options.age.unwrap_or(owner),
            flights: self.flights.clone(),
            doomed: Mutex::new(None),
            origin: options.origin,
            registration,
            fencer: self.fencer(),
            statement_thread: AtomicU64::new(0),
        });
        let bound = self.bound_to(tx);
        if optimistic && !options.retry_page_keys.is_empty() {
            bound.queue_retry_page_keys(&options.retry_page_keys)?;
        }
        if let Some(scope) = &options.scope {
            // Read through the transaction, so an optimistic one keeps the reads for its commit. A refusal drops the
            // bound store, which rolls the transaction back (nothing was written).
            scope.revalidate(&bound)?;
        }
        Ok(bound)
    }

    /// The single-flight age of the bound transaction: pass it as [`TxnOptions::age`] when the same
    /// callback runs again, so the rerun keeps its place. `invalid_state` on an unbound store.
    pub fn transaction_age(&self) -> Result<u64> {
        Ok(self.transaction()?.age)
    }

    /// True when this store is bound to an optimistic transaction.
    pub fn transaction_optimistic(&self) -> bool {
        self.bound.as_ref().is_some_and(|tx| tx.optimistic)
    }

    /// True when the bound optimistic transaction met a `write_conflict` (its commit will refuse and
    /// the wrapper should run the callback again). False on a serialized or unbound store.
    pub fn transaction_conflicted(&self) -> bool {
        self.bound.as_ref().is_some_and(|tx| {
            lock(&tx.doomed)
                .as_ref()
                .is_some_and(|e| e.code == WRITE_CONFLICT)
        })
    }

    /// `SET TRANSACTION READ ONLY`: from this call on, the bound transaction refuses every write
    /// with `read_only_transaction`, as Postgres refuses one with SQLSTATE 25006. The writes it
    /// already made stay; it commits nothing more. `store_closed` once the transaction ended.
    pub fn set_transaction_read_only(&self) -> Result<()> {
        let tx = self.transaction()?;
        let _exclusive = tx.exclusive();
        exclusive_step("set_transaction_read_only");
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
        let merged = state.merge_down(layer);
        match &merged {
            Err(error) => tx.doom(error),
            Ok(()) => self.write_context.release_fences(depth),
        }
        merged
    }

    /// Rolls back the innermost savepoint: its writes, checks and page keys are dropped (an
    /// optimistic transaction gives the keys back to the single-flight table unless an outer layer
    /// holds them too); the counters it advanced stay advanced.
    pub fn rollback_savepoint(&self, depth: u32) -> Result<()> {
        let tx = self.transaction()?;
        let _exclusive = tx.exclusive();
        let mut state = lock(&tx.state);
        Self::top_savepoint(&state, depth)?;
        let dropped = state.savepoints.pop().unwrap_or_default();
        if tx.optimistic && !dropped.locks.is_empty() {
            let still: BTreeSet<HeldKey> = state.held().into_iter().collect();
            tx.flights.release(
                tx.owner,
                dropped.locks.iter().filter(|k| !still.contains(*k)),
            );
        }
        self.write_context.roll_back_fences(depth);
        // The dropped writes take the vector generation back with them; the cached index was
        // built from them.
        self.vectors.clear();
        state.restore_counters()
    }

    /// Commits the transaction and returns the commit sequence. Savepoints still open are
    /// released first. A transaction opened read-only commits nothing and returns the current
    /// sequence; one made read-only later commits the writes it made before.
    ///
    /// Optimistic mode: this is the one place that decides commit versus refusal. A doomed
    /// transaction, or one past its deadline when this runs, commits nothing; once the write is
    /// handed to the pipeline, the pipeline's answer is the result. Every end without a commit
    /// raises the transaction's id sequences (`raise_forward`) before its single-flight keys are
    /// given back, except a sequence whose ids went back because the pipeline refused the commit
    /// with `write_conflict` (`occ_kv.rs`, "Id sequences").
    pub fn commit_transaction(&self) -> Result<u64> {
        self.commit_transaction_at().map(|p| p.sequence)
    }

    /// Refuses ending a transaction a [`Transaction`] owns through its bound store.
    fn refuse_owned(&self, what: &str) -> Result<()> {
        if self.transaction()?.owned {
            return Err(StoreError::new(
                INVALID_STATE,
                format!(
                    "this transaction is owned by a Transaction handle; {what} it with Transaction::{what}"
                ),
            ));
        }
        Ok(())
    }

    /// [`Store::commit_transaction`] with the commit's own position (`commit_log.rs`). A
    /// transaction that commits nothing (opened read-only) reports `CommitPosition::end_of` the
    /// sequence it saw.
    pub fn commit_transaction_at(&self) -> Result<CommitPosition> {
        self.refuse_owned("commit")?;
        self.commit_owned_at()
    }

    /// The commit itself (`Transaction::commit`, and `commit_transaction_at` after its check).
    pub(crate) fn commit_owned_at(&self) -> Result<CommitPosition> {
        let tx = self.transaction()?;
        // The open-write registration ends with the call, after the commit (or its refusal).
        let _registered = tx.registration.release_at_exit();
        let _exclusive = tx.exclusive();
        let mut state = lock(&tx.state);
        state.base()?;
        if !tx.optimistic {
            // Only a transaction begun with a deadline (multi-user mode) can refuse here.
            if let Some(error) = tx.refusal() {
                state.roll_back(&tx.kv, &tx.fencer)?;
                drop(state);
                self.vectors.clear();
                return Err(error);
            }
            while let Some(layer) = state.savepoints.pop() {
                state.merge_down(layer)?;
            }
            // The primary fence is judged again at the commit, inside the base (`primary.rs`), whatever its
            // statements saw; a refusal keeps nothing of the transaction.
            let fence = if tx.opened_read_only {
                None
            } else {
                match state
                    .base()
                    .and_then(|base| tx.fencer.fence_at_commit(base, false))
                {
                    Ok(fence) => fence,
                    Err(error) => {
                        state.roll_back(&tx.kv, &tx.fencer)?;
                        drop(state);
                        self.vectors.clear();
                        return Err(error);
                    }
                }
            };
            let base = state.base.take().ok_or_else(closed)?;
            state.root_locks.clear();
            state.counters.clear();
            state.allocated.clear();
            state.undo.clear();
            let meta = std::mem::take(&mut state.meta);
            if tx.opened_read_only {
                drop(base);
                state.in_flight = None;
                return Ok(CommitPosition::end_of(tx.kv.version()?));
            }
            let mut base = base;
            let meta = with_commit_fence(meta, fence);
            if !meta.is_empty() {
                base.set_commit_meta(meta);
            }
            let committed = base.commit_position();
            // The pages the transaction wrote are visible now (or it failed and wrote none).
            state.in_flight = None;
            let at = committed?;
            self.note_commit(at);
            // A seed call inside the transaction wrote the seeded number in the transaction's own view, so its publication
            // (`FORMAT`, the handle) found nothing committed then. The commit is durable here, so a failure to write `FORMAT`
            // does not fail it: the handle keeps the number `FORMAT` holds and the next writable open repairs `FORMAT`.
            self.publish_seeded_format_after_commit();
            return Ok(at);
        }
        // Every end that commits nothing below goes through this: data dropped, ids written
        // forward, single-flight keys given back last. A failure to write the ids forward is the
        // answer (a store failure, never a conflict to run again).
        let abort = |state: &mut State, error: StoreError| -> Result<CommitPosition> {
            let cleanup = state.roll_back(&tx.kv, &tx.fencer);
            self.vectors.clear();
            tx.release_flights();
            cleanup?;
            Err(error)
        };
        if let Some(error) = tx.refusal() {
            return abort(&mut state, error);
        }
        while let Some(layer) = state.savepoints.pop() {
            if let Err(error) = state.merge_down(layer) {
                return abort(&mut state, error);
            }
        }
        after_savepoint_merge();
        // Merging can take time: the deadline is checked again right before the commit is handed on.
        if deadline_passed(tx.deadline) {
            return abort(&mut state, transaction_deadline());
        }
        // This transaction does not hold the writer, so a lease can expire or be taken while it is open,
        // and its statements read the time at its start (`TransactionClock`). Every drain lease fence it
        // passed is read again here at the current clock, through the base (the reads join its read set,
        // so a lock another writer changed meanwhile fails the commit): `lease_lost`, nothing kept.
        if !tx.opened_read_only {
            let fences = self.write_context.scope(|| self.env.clock_micros());
            if let Err(error) = state.base().and_then(|base| fences.check_fences(base)) {
                return abort(&mut state, error);
            }
        }
        // The primary fence is judged again at the commit, inside the base (`primary.rs`).
        let fence = if tx.opened_read_only {
            None
        } else {
            match state
                .base()
                .and_then(|base| tx.fencer.fence_at_commit(base, true))
            {
                Ok(fence) => fence,
                Err(error) => return abort(&mut state, error),
            }
        };
        after_commit_fence();
        let mut base = state.base.take().ok_or_else(closed)?;
        state.root_locks.clear();
        state.undo.clear();
        // Kept apart until the outcome is known: a conflict gives allocated ids back, and only those
        // that did not go back are written forward with the direct counters (`forward_counters`).
        let direct = std::mem::take(&mut state.counters);
        let allocated = std::mem::take(&mut state.allocated);
        let meta = with_commit_fence(std::mem::take(&mut state.meta), fence);
        drop(state);
        // Taken out so the base gives nothing back by itself: a refused commit gives them back
        // here, before what did not go back is written forward.
        let ranges = base.take_id_ranges();
        let outcome = if tx.opened_read_only {
            // The sequence it read at, not a later commit's.
            let seen = base.snapshot_sequence();
            drop(base);
            seen.map_or_else(|| tx.kv.version(), Ok)
                .map(CommitPosition::end_of)
        } else {
            if !meta.is_empty() {
                base.set_commit_meta(meta);
            }
            base.commit_position()
        };
        // A definite refusal (a conflict, a record the pipeline could not apply) wrote nothing: its
        // ids are written forward, except those a conflict gave back. A store failure may or may
        // not be on disk and stops the pipeline, so nothing more is written then.
        let cleanup = match &outcome {
            Err(error) if error.code != crate::error::STORE_IO => {
                // Only the pipeline's conflict refusal gives ids back (`occ_kv.rs`, "Id sequences").
                let given_back = if error.code == WRITE_CONFLICT && !ranges.is_empty() {
                    tx.kv.give_back_ids(&ranges)
                } else {
                    BTreeSet::new()
                };
                raise_forward(
                    &tx.kv,
                    forward_counters(direct, allocated, &given_back),
                    &tx.fencer,
                )
            }
            _ => Ok(()),
        };
        if outcome.is_err() {
            self.vectors.clear();
        }
        tx.release_flights();
        cleanup?;
        if let Ok(at) = &outcome
            && !tx.opened_read_only
        {
            self.note_commit(*at);
            // A seed call inside the transaction wrote the seeded number in the transaction's own view, so its publication
            // (`FORMAT`, the handle) found nothing committed then. The commit is durable here, so a failure to write `FORMAT`
            // does not fail it: the handle keeps the number `FORMAT` holds and the next writable open repairs `FORMAT`.
            self.publish_seeded_format_after_commit();
        }
        outcome
    }

    /// The commit sequence a store bound to an optimistic transaction reads: its snapshot's, fixed for
    /// the transaction, and a dependency its commit checks (`KvWrite::observe_sequence`). `None` for
    /// any other store, which reads the latest commit.
    pub(crate) fn bound_commit_version(&self) -> Option<Result<u64>> {
        let tx = self.bound.as_ref().filter(|tx| tx.optimistic)?;
        let state = lock(&tx.state);
        Some(state.base().and_then(|base| {
            state.touched.set(true);
            base.observe_sequence()
                .ok_or_else(|| StoreError::new(INVALID_STATE, "the transaction reads no snapshot"))
        }))
    }

    /// Publishes the seeded format after a durable commit (`commit_owned_at`). Neither a failure nor
    /// a panic there fails the commit: the caller would roll back a commit that is already durable.
    /// The panic's payload is dropped inside its own catch, since a payload's destructor may panic
    /// too; the payload that destructor panics with is forgotten, not dropped, since its destructor
    /// may panic again and nothing would catch that one.
    fn publish_seeded_format_after_commit(&self) {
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
    }

    /// Rolls the transaction back. Counters it advanced are written forward before the writer is
    /// released (`State::roll_back`), so no id it handed out is reused. Rolling back an ended
    /// transaction is a no-op.
    pub fn rollback_transaction(&self) -> Result<()> {
        self.refuse_owned("rollback")?;
        self.rollback_owned()
    }

    /// The rollback itself (`Transaction::rollback`, and `rollback_transaction` after its check).
    pub(crate) fn rollback_owned(&self) -> Result<()> {
        let tx = self.transaction()?;
        let _registered = tx.registration.release_at_exit();
        let _exclusive = tx.exclusive();
        exclusive_step("rollback");
        let ended = {
            let mut state = lock(&tx.state);
            let open = state.base.is_some();
            let result = state.roll_back(&tx.kv, &tx.fencer);
            if open {
                self.vectors.clear();
            }
            result
        };
        tx.release_flights();
        rollback_released_writer();
        ended
    }

    /// `lockPageKeys` inside a transaction (`pages.rs` keeps the plain key check `lock_page_keys`). `keys` arrive checked, deduplicated and sorted by the
    /// wrapper; keys the transaction already holds may be passed again. Each source must exist
    /// (`source_not_found`, message `Page source does not exist: <id>`); when `hinted`, its
    /// incarnation must match the hint (`source_changed`, message `Page source was recreated:
    /// <id>`). The keys are held by the innermost savepoint (or the transaction) until it ends.
    /// An optimistic transaction also takes them in the single-flight table first (see the module
    /// docs). Returns every key the transaction holds, sorted.
    /// In multi-user mode it passes through its row in `lock_skips::MULTIUSER_PROVEN` (single flight, `page_keys_are_held_single_flight_so_a_slug_is_created_once`): the keys are held in the brain's single-flight table until the transaction ends.
    pub fn hold_page_keys(&self, keys: &[PageKeyHint], hinted: bool) -> Result<Vec<HeldKey>> {
        self.assert_serialized_transactions("holdPageKeys")?;
        let tx = self.transaction()?;
        let _exclusive = tx.exclusive();
        let mut ordered: Vec<&PageKeyHint> = keys.iter().collect();
        ordered.sort_by(|a, b| (&a.source_id, &a.slug).cmp(&(&b.source_id, &b.slug)));
        let wanted: Vec<HeldKey> = ordered
            .iter()
            .map(|k| (k.source_id.clone(), k.slug.clone()))
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        let grant = if tx.optimistic {
            Some(tx.note(self.take_flights(tx, &wanted))?)
        } else {
            None
        };
        let mut state = lock(&tx.state);
        state.base()?;
        if let Some(grant) = &grant
            && grant.waited
            && state.pristine()
        {
            // Nothing was read yet: read on from after the holder's commit, as a Postgres row lock
            // does, instead of conflicting for certain. The base keeps the retry keys it queued for.
            state.base.as_mut().ok_or_else(closed)?.refresh_snapshot()?;
        }
        // Each source is read once; every key is checked against it, so a later hinted key of a
        // source is held to the same incarnation check as the first.
        let mut incarnations: BTreeMap<&str, String> = BTreeMap::new();
        for key in &ordered {
            if !incarnations.contains_key(key.source_id.as_str()) {
                let record = tx.note(sources::read_source(&StateRead(&state), &key.source_id))?;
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
        let held: BTreeSet<HeldKey> = wanted.into_iter().collect();
        match state.savepoints.last_mut() {
            Some(layer) => layer.locks.extend(held),
            None => state.root_locks.extend(held),
        }
        if let Some(grant) = grant {
            grant.keep();
        }
        Ok(state.held())
    }

    /// Takes the single-flight keys of `wanted` this transaction does not hold yet. It may wait only
    /// while it holds none (see the module docs).
    fn take_flights<'t>(
        &self,
        tx: &'t OpenTransaction,
        wanted: &[HeldKey],
    ) -> Result<FlightGrant<'t>> {
        let already: BTreeSet<HeldKey> = {
            let state = lock(&tx.state);
            state.base()?;
            state.held().into_iter().collect()
        };
        let new: Vec<HeldKey> = wanted
            .iter()
            .filter(|k| !already.contains(*k))
            .cloned()
            .collect();
        // The wait ends at the earlier of the transaction's deadline and the call's (multi-user mode).
        let deadline = crate::call_context::deadline().map_or(tx.deadline, |call| {
            Some(tx.deadline.map_or(call, |own| own.min(call)))
        });
        tx.flights
            .acquire(tx.owner, tx.age, &new, !already.is_empty(), deadline)
    }

    /// The begin of an optimistic rerun: takes the page keys an earlier run was refused on
    /// ([`TxnOptions::retry_page_keys`]) in the single-flight table and holds them until the
    /// transaction ends. It holds no page key yet, so it waits for the first holder whatever its
    /// age. A refusal of a later key (wait-die: it now holds the first one and the holder is older)
    /// gives back the keys it took and the transaction goes on holding none of them, as before. The
    /// wait ends at the transaction's deadline or the call's (`timeout`, reason `key_wait`); with
    /// neither, after [`RETRY_PAGE_KEY_WAIT`], and the transaction then goes on holding none of them.
    fn queue_retry_page_keys(&self, keys: &[SingleFlightKey]) -> Result<()> {
        let tx = self.transaction()?;
        let wanted: Vec<HeldKey> = keys
            .iter()
            .map(|k| (k.source_id.clone(), k.slug.clone()))
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        let deadline = crate::call_context::deadline().map_or(tx.deadline, |call| {
            Some(tx.deadline.map_or(call, |own| own.min(call)))
        });
        let (until, bounded_here) = match deadline {
            Some(at) => (at, false),
            None => (Instant::now() + retry_page_key_wait(), true),
        };
        let grant = match tx
            .flights
            .acquire(tx.owner, tx.age, &wanted, false, Some(until))
        {
            Ok(grant) => grant,
            Err(e) if bounded_here && e.code == crate::error::TIMEOUT => return Ok(()),
            Err(e) if e.code == crate::error::WRITE_CONFLICT => return Ok(()),
            Err(e) => return Err(e),
        };
        let mut state = lock(&tx.state);
        state.base()?;
        if grant.waited && state.pristine() {
            // Nothing was read yet: read on from after the holder's commit (as `hold_page_keys`).
            state.base.as_mut().ok_or_else(closed)?.refresh_snapshot()?;
        }
        state.root_locks.extend(wanted);
        grant.keep();
        Ok(())
    }

    /// `single_flight(keys)` (interface I-1): holds exact page keys until `txn` commits or rolls
    /// back, with no source check (`lockPageKeys` adds its checks through [`Store::hold_page_keys`]).
    /// Keys are taken in sorted order; a transaction that already holds a key never waits. On a
    /// serialized transaction the keys are held in memory only (nothing else can write).
    pub fn single_flight(&self, txn: &Transaction, keys: &[SingleFlightKey]) -> Result<()> {
        let _ = self;
        let store = txn.store();
        let tx = store.transaction()?;
        let _exclusive = tx.exclusive();
        let wanted: Vec<HeldKey> = keys
            .iter()
            .map(|k| (k.source_id.clone(), k.slug.clone()))
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        let grant = if tx.optimistic {
            Some(tx.note(store.take_flights(tx, &wanted))?)
        } else {
            None
        };
        exclusive_step("single_flight");
        let mut state = lock(&tx.state);
        state.base()?;
        if let Some(grant) = &grant
            && grant.waited
            && state.pristine()
        {
            state.base.as_mut().ok_or_else(closed)?.refresh_snapshot()?;
        }
        match state.savepoints.last_mut() {
            Some(layer) => layer.locks.extend(wanted),
            None => state.root_locks.extend(wanted),
        }
        if let Some(grant) = grant {
            grant.keep();
        }
        Ok(())
    }

    /// Every page key the transaction holds, sorted by source then slug.
    pub fn held_page_keys(&self) -> Result<Vec<HeldKey>> {
        let tx = self.transaction()?;
        let state = lock(&tx.state);
        state.base()?;
        Ok(state.held())
    }

    /// The single-flight table of this brain, for tests.
    #[cfg(test)]
    pub(crate) fn single_flight_table(&self) -> &SingleFlight {
        &self.flights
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
mod optimistic_tests;

#[cfg(test)]
mod id_give_back_tests;

#[cfg(test)]
mod fairness_tests;

#[cfg(test)]
mod review_tests;

#[cfg(test)]
mod harness_review_tests;

#[cfg(test)]
mod scope_tests;

#[cfg(test)]
mod exclusive_panic_tests;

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
