//! The narrow key-value trait the whole store is written against.
//!
//! Nothing above this module, and nothing outside `redb_kv`, names a redb type. A key is a byte
//! string; a scan is a half-open byte range, forward or reverse. A snapshot never sees a later
//! commit. `RedbKv` admits one writer at a time: a second `begin_write` waits for the first to
//! commit or drop. `OccKv` admits many; a commit that read something a concurrent commit changed
//! fails with `write_conflict`, and `Store::write` runs it again.
//!
//! Keys that start with byte 0x00 belong to the engine adapter (the commit sequence). The store
//! never writes them and never scans them.

use crate::error::Result;
use std::fmt::Debug;
use std::sync::Arc;

/// Asked by an admission wait (`KvWrite::set_key_wait_guard`): true means stop waiting.
pub type KeyWaitGuard = Arc<dyn Fn() -> bool + Send + Sync>;

/// Read access to one consistent state.
pub trait KvRead {
    fn get(&self, key: &[u8]) -> Result<Option<Vec<u8>>>;
    /// Calls `f` for each entry in `[start, end)`, in key order (or reverse order), until it
    /// returns false.
    fn scan(
        &self,
        start: &[u8],
        end: &[u8],
        reverse: bool,
        f: &mut dyn FnMut(&[u8], &[u8]) -> bool,
    ) -> Result<()>;
    /// Whether this state holds any entry besides the commit sequence, also one a scan never reaches (a key that starts
    /// with byte 0, or one at or past the scans' end bound `[0xFF; 64]`): an open that keeps the format number sets up
    /// only a store that holds nothing (`Store::open_kv_with`). The record file's reads (`redb_kv`) and the
    /// concurrent-writes layer read every key; this default reads what a scan reaches and the end bound itself.
    fn holds_entries(&self) -> Result<bool> {
        let mut any = self.get(&[0xFF; 64])?.is_some();
        if !any {
            self.scan(&[], &[0xFF; 64], false, &mut |_, _| {
                any = true;
                false
            })?;
        }
        Ok(any)
    }
}

/// The single write transaction. Dropping it without `commit` rolls everything back.
pub trait KvWrite: KvRead + Send {
    fn put(&mut self, key: &[u8], value: &[u8]) -> Result<()>;
    fn delete(&mut self, key: &[u8]) -> Result<()>;
    /// Makes every put and delete durable as one unit and returns the commit sequence: it grows
    /// by exactly one per successful commit and survives restarts. An `Err` means the commit
    /// may or may not have reached the disk; after a reopen it is all or nothing.
    fn commit(self: Box<Self>) -> Result<u64>;

    /// [`KvWrite::commit`] with the commit's own position (`commit_log.rs`): the sequence and the
    /// transaction's place in its group commit (0 on a single-writer store). A write that commits
    /// nothing reports the position it saw (`CommitPosition::end_of`). `commit` is this call's
    /// sequence on every store.
    fn commit_position(self: Box<Self>) -> Result<crate::commit_log::CommitPosition> {
        self.commit()
            .map(|sequence| crate::commit_log::CommitPosition::new(sequence, 0))
    }

    /// What the commit says about itself (origin, write ids) when the store keeps a commit log.
    /// A store without a log ignores it.
    fn set_commit_meta(&mut self, meta: crate::commit_log::CommitMeta) {
        let _ = meta;
    }
    /// Sets the commit time this write records with its data (`commit_log::CommitClock`): the
    /// optimistic pipeline sets its batch's newest. A write that keeps no commit time ignores it.
    fn set_commit_time(&mut self, time: i64) {
        let _ = time;
    }

    /// Takes `count` ids from the sequence kept under `key` (8-byte big-endian, the next id to
    /// hand out, 1 when absent) and returns the first. Like Postgres `nextval`: two transactions
    /// never get the same id, and ids taken by a transaction that does not commit may be lost.
    fn allocate(&mut self, key: &[u8], count: u64) -> Result<u64> {
        let first = match self.get(key)? {
            Some(bytes) => crate::keys::be8(&bytes).ok_or_else(|| {
                crate::error::StoreError::new(crate::error::STORE_CORRUPT, "bad id counter")
            })?,
            None => 1,
        };
        self.put(key, &(first + count).to_be_bytes())?;
        Ok(first)
    }

    /// Takes out the id ranges this write handed out through `allocate`, oldest first, so a caller
    /// that ends it without a commit decides what becomes of them (`Kv::give_back_ids`). The write
    /// then gives nothing back by itself. A store that cannot give ids back keeps none.
    fn take_id_ranges(&mut self) -> Vec<IdRange> {
        Vec::new()
    }

    /// Raises the id sequence under `key` (8-byte big-endian) to at least `value` without
    /// reading it, so it never conflicts. A transaction that rolls back writes its sequences
    /// forward with this, so no id it handed out is handed out again.
    fn raise_counter(&mut self, key: &[u8], value: u64) -> Result<()> {
        let current = match self.get(key)? {
            Some(bytes) => crate::keys::be8(&bytes).ok_or_else(|| {
                crate::error::StoreError::new(crate::error::STORE_CORRUPT, "bad id counter")
            })?,
            None => 0,
        };
        if current < value {
            self.put(key, &value.to_be_bytes())?;
        }
        Ok(())
    }

    /// Adds `delta` to the counter under `key` (8-byte little-endian i64, 0 when absent) without
    /// reading it, so concurrent adds never conflict.
    fn add_i64(&mut self, key: &[u8], delta: i64) -> Result<()> {
        let value = decode_i64(self.get(key)?)?.wrapping_add(delta);
        self.put(key, &value.to_le_bytes())
    }

    /// Adds `delta` to the counter under `key` (8-byte big-endian u64, 0 when absent) without
    /// reading it, so concurrent adds never conflict: [`KvWrite::add_i64`] for a big-endian record
    /// (the vector generation, `embeddings.rs`). A concurrent store applies it to the latest
    /// committed value at commit and logs the value it wrote.
    fn add_u64_be(&mut self, key: &[u8], delta: u64) -> Result<()> {
        let value = match self.get(key)? {
            None => 0,
            Some(bytes) => crate::keys::be8(&bytes).ok_or_else(|| {
                crate::error::StoreError::new(crate::error::STORE_CORRUPT, "bad counter record")
            })?,
        };
        self.put(key, &value.wrapping_add(delta).to_be_bytes())
    }

    /// [`KvWrite::add_i64`], then removes the record when the sum is zero or less, without reading
    /// it (the keyword pending count, `keyword/pending.rs`: no pending record, no count record). A
    /// concurrent store decides at commit, against the latest committed value, and logs the put or
    /// delete it made.
    fn add_i64_or_remove(&mut self, key: &[u8], delta: i64) -> Result<()> {
        let value = decode_i64(self.get(key)?)?.wrapping_add(delta);
        if value > 0 {
            self.put(key, &value.to_le_bytes())
        } else {
            self.delete(key)
        }
    }

    /// From now on an admission (`counter_below`, `counter_check`) that waits for a key a retried
    /// transaction holds asks `give_up` before and during the wait, and ends `write_conflict` as
    /// soon as it answers true. An optimistic explicit transaction sets it on its base
    /// (`transactions.rs`): it may hold page keys, and `give_up` answers true once another
    /// transaction waits for one of them, so a wait never closes a cycle. `deadline` is the
    /// transaction's own deadline: the wait also ends at it (or at the call's, whichever is
    /// first). A store that holds its writer never waits, so the default does nothing.
    fn set_key_wait_guard(&mut self, give_up: KeyWaitGuard, deadline: Option<std::time::Instant>) {
        let _ = (give_up, deadline);
    }

    /// Admission check on a counter: `None` when the counter is below `cap` (and the write may
    /// go on), else `Some(value)`. A concurrent store re-checks the condition at commit instead
    /// of conflicting on every change to the counter.
    fn counter_below(&mut self, key: &[u8], cap: i64) -> Result<Option<i64>> {
        let value = decode_i64(self.get(key)?)?;
        Ok((value >= cap).then_some(value))
    }

    /// [`KvWrite::counter_below`] on the value this write leaves on `key` with `then` applied after
    /// it (a caller's own pending counter updates), without keeping the commit-time check: a refusal
    /// is a recorded read, as there, and gives that value; an admission returns the check the latest
    /// committed value must pass for it to hold, and the caller hands it back with
    /// [`KvWrite::add_guard`] when the admission is kept. Only an optimistic explicit transaction's
    /// statement layers use it (`transactions.rs`): a layer that is dropped must leave no check
    /// behind. A store that holds its writer needs no check, so the default keeps none.
    fn counter_check(&mut self, key: &[u8], then: &CounterOp, cap: i64) -> Result<CounterCheck> {
        let value = decode_i64(self.get(key)?)?;
        let after = then.apply(value).unwrap_or(0);
        Ok(if after >= cap {
            CounterCheck::Refused(after)
        } else {
            CounterCheck::Admitted { guard: None }
        })
    }

    /// The commit sequence this write reads at, when it reads from a snapshot (the concurrent store);
    /// `None` for a write that holds the writer.
    fn snapshot_sequence(&self) -> Option<u64> {
        None
    }

    /// [`KvWrite::snapshot_sequence`], and a dependency on it: the commit is refused when any other
    /// commit was accepted after this write's snapshot (a value derived from the sequence would be
    /// stale). `None` for a write that holds the writer (nothing commits meanwhile).
    fn observe_sequence(&self) -> Option<u64> {
        None
    }

    /// Moves a write that has read nothing and written nothing to the latest committed state, keeping
    /// any keys it queued for. False when the write cannot (it read or wrote, or holds the writer).
    fn refresh_snapshot(&mut self) -> Result<bool> {
        Ok(false)
    }

    /// Keeps a commit-time check from [`KvWrite::counter_check`]: the commit fails with `write_conflict`
    /// unless the latest committed value of `key` passes `guard`. A store that holds its writer ignores it.
    fn add_guard(&mut self, key: &[u8], guard: CounterGuard) -> Result<()> {
        let _ = (key, guard);
        Ok(())
    }
}

pub use crate::counter_op::CounterOp;

/// What [`KvWrite::counter_check`] decided.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CounterCheck {
    /// The counter is at or over the cap; the value it was decided on.
    Refused(i64),
    /// Under the cap; the commit-time check to keep with [`KvWrite::add_guard`] (`None`: the
    /// decision cannot go stale).
    Admitted { guard: Option<CounterGuard> },
}

/// The commit-time check of a kept admission: the commit fails with `write_conflict` unless the
/// counter's latest committed value (earlier writes of the same batch included), with `op`
/// applied, is still below `cap`. `op` is the admitted write's own counter updates at the time of
/// the admission, so the check is exact for every value, wrapping adds included.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CounterGuard {
    pub(crate) op: CounterOp,
    pub(crate) cap: i64,
}

impl CounterGuard {
    /// True when the admission still holds on `value`.
    pub(crate) fn holds(&self, value: i64) -> bool {
        self.op.apply(value).unwrap_or(0) < self.cap
    }
}

/// The counter under `key` (8-byte little-endian i64, 0 when absent).
pub fn read_i64(read: &dyn KvRead, key: &[u8]) -> Result<i64> {
    decode_i64(read.get(key)?)
}

fn decode_i64(value: Option<Vec<u8>>) -> Result<i64> {
    match value {
        None => Ok(0),
        Some(bytes) => Ok(i64::from_le_bytes(bytes.as_slice().try_into().map_err(
            |_| crate::error::StoreError::new(crate::error::STORE_CORRUPT, "bad counter record"),
        )?)),
    }
}

/// Ids one `allocate` call handed out: `first..end` from the sequence under `key`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct IdRange {
    pub key: Vec<u8>,
    pub first: u64,
    pub end: u64,
}

pub trait Kv: Send + Sync {
    fn snapshot(&self) -> Result<Box<dyn KvRead>>;
    /// A snapshot that can move to another thread, with the commit sequence it sees. The sequence
    /// is read from inside the snapshot, so the two always agree: a `snapshot` and a `version`
    /// taken apart can straddle a commit. The store snapshot (`snapshot.rs`) pins one.
    fn versioned_snapshot(&self) -> Result<(Box<dyn KvRead + Send>, u64)>;
    fn begin_write(&self) -> Result<Box<dyn KvWrite>>;
    /// Begins a write that runs again after it lost a conflict on `keys`. A store with concurrent
    /// writers first queues for those keys (a row lock); a single-writer store ignores them.
    fn begin_write_locked(
        &self,
        keys: &std::collections::BTreeSet<Vec<u8>>,
    ) -> Result<Box<dyn KvWrite>> {
        let _ = keys;
        self.begin_write()
    }
    /// [`Kv::begin_write_locked`] with an absolute deadline for the key wait: past it the call ends
    /// `timeout` (reason `key_wait`) holding no key. `None` waits as `begin_write_locked` does.
    fn begin_write_locked_until(
        &self,
        keys: &std::collections::BTreeSet<Vec<u8>>,
        deadline: Option<std::time::Instant>,
    ) -> Result<Box<dyn KvWrite>> {
        let _ = deadline;
        self.begin_write_locked(keys)
    }
    /// Begins a write that holds the store's writer until it ends: nothing else commits while it
    /// is open, so it never conflicts and is never run again. An explicit transaction runs on
    /// one. A single-writer store's `begin_write` already is one.
    fn begin_write_exclusive(&self) -> Result<Box<dyn KvWrite>> {
        self.begin_write()
    }
    /// True for a handle that refuses every write (`Store::open_dir_read_only`): a restore asks before it
    /// touches anything, without beginning a write.
    fn is_read_only(&self) -> bool {
        false
    }
    /// The `serialized_transactions` capability: true while a write begun with
    /// [`Kv::begin_write_exclusive`] holds the whole writer until it ends, so an explicit
    /// transaction never overlaps another commit. Every lock skip relies on it
    /// ([`crate::Store::assert_serialized_transactions`]). True for the single-writer stores and
    /// for the concurrent store, whose exclusive write still stops every other commit. A store
    /// whose explicit transactions stop holding the whole writer (optimistic explicit
    /// transactions, a second commit pipeline) must answer false.
    fn serializes_explicit_transactions(&self) -> bool {
        true
    }
    /// The commit sequence of the latest commit (0 on a database nothing was committed to).
    fn version(&self) -> Result<u64>;
    /// Starts writing a commit record for every later commit (`commit_log.rs`). The log's meta
    /// record must already be stored (`commit_log::write_activation`). Called only while nothing
    /// else writes (a brain's open). A store that keeps no log refuses.
    fn enable_commit_log(&self, settings: crate::commit_log::LogSettings) -> Result<()> {
        let _ = settings;
        Err(crate::error::StoreError::new(
            crate::error::INVALID_STATE,
            "this record store cannot keep a commit log",
        ))
    }
    /// Starts giving every accepted transaction a commit time from `clock` (`commit_log::CommitClock`),
    /// kept durable with the data, and reports each to `hook` when one is given. A later call keeps the
    /// times and replaces the hook. Called only while nothing else writes (a brain's open, or before
    /// its first write). A store whose writer has no accept step refuses.
    fn set_commit_clock(
        &self,
        clock: std::sync::Arc<dyn crate::env::Env>,
        hook: Option<crate::commit_log::AcceptHook>,
    ) -> Result<()> {
        let _ = (clock, hook);
        Err(crate::error::StoreError::new(
            crate::error::INVALID_STATE,
            "this record store has no accept step to keep commit times at",
        ))
    }
    /// Stops the commit clock (`set_commit_clock`), if one runs: an open with multi-user mode off on
    /// a reused adapter writes no commit time.
    fn clear_commit_clock(&self) {}
    /// Turns durable id reservation on or off (multi-user mode; `occ_kv.rs`, "Id sequences"): with it
    /// on, a range of ids is reserved on disk before any id in it is handed out, so a reopen after a
    /// crash never hands one out again. Called only while nothing else writes (a brain's open). A
    /// store that keeps no reservation ignores it.
    fn set_id_reservation(&self, on: bool) {
        let _ = on;
    }
    /// The newest durable commit time (`None` before the first, or when no commit clock ever ran).
    fn last_commit_time(&self) -> Result<Option<i64>> {
        crate::redb_kv::read_commit_time(&*self.snapshot()?)
    }
    /// True once [`Kv::enable_commit_log`] succeeded.
    fn commit_log_enabled(&self) -> bool {
        false
    }
    /// Gives back ids a write took and will never commit because the store refused it with a
    /// `write_conflict` (`occ_kv.rs`, "Id sequences"): a range goes back only while it is still the
    /// last one its sequence handed out, newest first. Returns the keys whose every range went
    /// back; a caller must not write those forward. A store that cannot give ids back returns none.
    fn give_back_ids(&self, ranges: &[IdRange]) -> std::collections::BTreeSet<Vec<u8>> {
        let _ = ranges;
        std::collections::BTreeSet::new()
    }
    /// What a store with concurrent writers did since open; `None` for a single-writer store.
    fn occ_stats(&self) -> Option<crate::occ_kv::OccStatsSnapshot> {
        None
    }
}

/// A record store that answers every call through `inner` but reports no `serialized_transactions`
/// ([`Kv::serializes_explicit_transactions`] is false). `OpenOptions::withhold_serialized_transactions`
/// opens a brain over it, so every lock skip refuses as it will on a store whose explicit transactions
/// stop holding the whole writer. A test seam: nothing in production turns it on.
pub struct Unserialized(pub std::sync::Arc<dyn Kv>);

impl Kv for Unserialized {
    fn snapshot(&self) -> Result<Box<dyn KvRead>> {
        self.0.snapshot()
    }
    fn versioned_snapshot(&self) -> Result<(Box<dyn KvRead + Send>, u64)> {
        self.0.versioned_snapshot()
    }
    fn begin_write(&self) -> Result<Box<dyn KvWrite>> {
        self.0.begin_write()
    }
    fn begin_write_locked(
        &self,
        keys: &std::collections::BTreeSet<Vec<u8>>,
    ) -> Result<Box<dyn KvWrite>> {
        self.0.begin_write_locked(keys)
    }
    fn begin_write_locked_until(
        &self,
        keys: &std::collections::BTreeSet<Vec<u8>>,
        deadline: Option<std::time::Instant>,
    ) -> Result<Box<dyn KvWrite>> {
        self.0.begin_write_locked_until(keys, deadline)
    }
    fn begin_write_exclusive(&self) -> Result<Box<dyn KvWrite>> {
        self.0.begin_write_exclusive()
    }
    fn serializes_explicit_transactions(&self) -> bool {
        false
    }
    fn enable_commit_log(&self, settings: crate::commit_log::LogSettings) -> Result<()> {
        self.0.enable_commit_log(settings)
    }
    fn set_commit_clock(
        &self,
        clock: std::sync::Arc<dyn crate::env::Env>,
        hook: Option<crate::commit_log::AcceptHook>,
    ) -> Result<()> {
        self.0.set_commit_clock(clock, hook)
    }
    fn clear_commit_clock(&self) {
        self.0.clear_commit_clock()
    }
    fn last_commit_time(&self) -> Result<Option<i64>> {
        self.0.last_commit_time()
    }
    fn commit_log_enabled(&self) -> bool {
        self.0.commit_log_enabled()
    }
    fn version(&self) -> Result<u64> {
        self.0.version()
    }
    fn occ_stats(&self) -> Option<crate::occ_kv::OccStatsSnapshot> {
        self.0.occ_stats()
    }
}

/// The byte file a storage engine runs on. The binding uses a real file; the simulation passes a
/// fault-injecting one. Offsets and lengths are in bytes; `sync` must make every earlier write
/// durable.
pub trait FileBackend: Debug + Send + Sync + 'static {
    fn size(&self) -> std::io::Result<u64>;
    fn read_at(&self, offset: u64, out: &mut [u8]) -> std::io::Result<()>;
    fn write_at(&self, offset: u64, data: &[u8]) -> std::io::Result<()>;
    fn set_len(&self, len: u64) -> std::io::Result<()>;
    fn sync(&self) -> std::io::Result<()>;
}

/// The smallest key greater than every key that starts with `prefix`, or `None` when the prefix
/// is all 0xFF bytes.
pub fn prefix_end(prefix: &[u8]) -> Option<Vec<u8>> {
    let mut end = prefix.to_vec();
    while let Some(last) = end.pop() {
        if last < 0xFF {
            end.push(last + 1);
            return Some(end);
        }
    }
    None
}

/// Scan every entry whose key starts with `prefix`.
pub fn scan_prefix(
    read: &dyn KvRead,
    prefix: &[u8],
    reverse: bool,
    f: &mut dyn FnMut(&[u8], &[u8]) -> bool,
) -> Result<()> {
    match prefix_end(prefix) {
        Some(end) => read.scan(prefix, &end, reverse, f),
        None => read.scan(prefix, &[0xFF; 64], reverse, f),
    }
}

/// The callback of a paged walk: each entry's key and value; `Ok(false)` stops the walk.
pub type PagedVisit<'a> = dyn FnMut(&[u8], &[u8]) -> Result<bool> + 'a;

/// Calls `f` with each entry under `prefix`, in key order, until it returns false or fails. The entries are read `page` at a time,
/// each page by its own scan, so `f` runs between scans (it may read the store) and a stop leaves every later page unread: at
/// most `page - 1` entries past the one that stopped are read.
pub fn for_each_prefix_paged(
    read: &dyn KvRead,
    prefix: &[u8],
    page: usize,
    f: &mut PagedVisit<'_>,
) -> Result<()> {
    for_each_prefix_paged_from(read, prefix, prefix, page, f)
}

/// [`for_each_prefix_paged`] from the key `from` (at or after `prefix`) on: a walk that resumes where an earlier one stopped reads
/// nothing before it.
pub fn for_each_prefix_paged_from(
    read: &dyn KvRead,
    prefix: &[u8],
    from: &[u8],
    page: usize,
    f: &mut PagedVisit<'_>,
) -> Result<()> {
    let page = page.max(1);
    let end = prefix_end(prefix).unwrap_or_else(|| vec![0xFF; 64]);
    let mut start = from.to_vec();
    loop {
        let mut entries: Vec<(Vec<u8>, Vec<u8>)> = Vec::with_capacity(page);
        read.scan(&start, &end, false, &mut |k, v| {
            entries.push((k.to_vec(), v.to_vec()));
            entries.len() < page
        })?;
        let full = entries.len() == page;
        for (key, value) in &entries {
            if !f(key, value)? {
                return Ok(());
            }
        }
        match entries.pop() {
            Some((mut last, _)) if full => {
                // The smallest key after the last one read.
                last.push(0);
                start = last;
            }
            _ => return Ok(()),
        }
    }
}

/// A read-only store over a map that counts the entries its scans hand out and the keys `get` reads (tests).
#[cfg(test)]
pub(crate) mod counting {
    use super::KvRead;
    use crate::error::Result;
    use std::cell::Cell;
    use std::collections::BTreeMap;

    #[derive(Default)]
    pub(crate) struct Counting {
        pub(crate) entries: BTreeMap<Vec<u8>, Vec<u8>>,
        pub(crate) delivered: Cell<usize>,
        /// The value bytes the scans handed out.
        pub(crate) delivered_bytes: Cell<usize>,
        pub(crate) gets: Cell<usize>,
    }

    impl KvRead for Counting {
        fn get(&self, key: &[u8]) -> Result<Option<Vec<u8>>> {
            self.gets.set(self.gets.get() + 1);
            Ok(self.entries.get(key).cloned())
        }

        fn scan(
            &self,
            start: &[u8],
            end: &[u8],
            reverse: bool,
            f: &mut dyn FnMut(&[u8], &[u8]) -> bool,
        ) -> Result<()> {
            let range = self.entries.range(start.to_vec()..end.to_vec());
            let mut each = |(k, v): (&Vec<u8>, &Vec<u8>)| {
                self.delivered.set(self.delivered.get() + 1);
                self.delivered_bytes
                    .set(self.delivered_bytes.get() + v.len());
                f(k, v)
            };
            if reverse {
                for entry in range.rev() {
                    if !each(entry) {
                        break;
                    }
                }
            } else {
                for entry in range {
                    if !each(entry) {
                        break;
                    }
                }
            }
            Ok(())
        }
    }
}

/// Collect the entries under `prefix` (up to `limit`) as owned pairs.
pub fn collect_prefix(
    read: &dyn KvRead,
    prefix: &[u8],
    reverse: bool,
    limit: usize,
) -> Result<Vec<(Vec<u8>, Vec<u8>)>> {
    let mut out = Vec::new();
    if limit == 0 {
        return Ok(out);
    }
    scan_prefix(read, prefix, reverse, &mut |k, v| {
        out.push((k.to_vec(), v.to_vec()));
        out.len() < limit
    })?;
    Ok(out)
}

#[cfg(test)]
mod paged_tests {
    use super::counting::Counting;
    use super::*;

    fn store(n: u8) -> Counting {
        let mut store = Counting::default();
        for i in 0..n {
            store.entries.insert(vec![b'p', i], vec![i]);
        }
        store.entries.insert(vec![b'q', 0], vec![99]);
        store
    }

    #[test]
    fn a_paged_scan_visits_every_entry_once_in_order_across_page_boundaries() {
        for n in [0u8, 1, 7, 8, 9, 16, 17] {
            let store = store(n);
            let mut seen = Vec::new();
            for_each_prefix_paged(&store, b"p", 8, &mut |k, _| {
                seen.push(k[1]);
                Ok(true)
            })
            .unwrap();
            assert_eq!(seen, (0..n).collect::<Vec<_>>(), "{n} entries");
        }
    }

    #[test]
    fn a_paged_scan_that_stops_reads_no_later_page() {
        let store = store(40);
        let mut seen = 0;
        for_each_prefix_paged(&store, b"p", 8, &mut |_, _| {
            seen += 1;
            Ok(seen < 9)
        })
        .unwrap();
        assert_eq!(seen, 9);
        assert_eq!(store.delivered.get(), 16);
    }
}
