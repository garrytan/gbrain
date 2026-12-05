//! The rolling pre-fold: on a store with one writer, each write that staged keyword postings moves
//! a budgeted slice of the pending records (`pending.rs`) into the postings, so no write folds
//! every pending record at once.
//!
//! Why: a fold of 64 pending documents put or deleted about 13,000 posting keys spread over the
//! record file in one commit, and the copy-on-write tree wrote about 2,300 scattered 4 KB pages
//! before its one disk sync. On a disk that limits random writes that sync took half a second, so
//! one save in 64 stalled. A step here spends at most [`PREFOLD_BUDGET`] units in its commit.
//!
//! A step ([`step`]):
//!
//! 1. Reads every pending record through the write handle. The decoded sets come from the
//!    [`Hint`]'s cache when its bytes equal the stored bytes, else they are decoded again.
//! 2. Walks the posting keys of every pending document together, in key order, after the
//!    cursor (wrapping once to the first key). For each it reads the stored value and puts the
//!    pending value when they differ, until the walk budget or the visit cap is spent. The visit
//!    cap is `ceil(pending entries / PREFOLD_SLICES)` (at least [`MIN_VISITS`], at most
//!    [`PREFOLD_VISITS`]), so one pass over the pending entries takes about [`PREFOLD_SLICES`]
//!    steps whatever their number. Forward
//!    records are not written during the walk, so a step touching a hundred documents writes a
//!    few neighbouring leaves of the posting keys and nothing else.
//! 3. Retires documents: each document whose last key the walk passed, and each one an earlier
//!    step found complete but had no budget to retire, is checked key by key. A document whose
//!    every posting key holds its pending value gets its full forward record and loses its
//!    pending record (`drop_pending`), when that fits the budget. The checks of one step read at
//!    most [`RETIRE_CHECK_READS`] posting keys (the first always runs); a document left unchecked
//!    waits for a later step.
//!
//! The cursor is the last posting key the walk passed; the next step starts after it. It is a
//! record of its own (`R 0x0A`, [`keys::keyword_prefold_cursor`]) that each step reads and writes
//! in its write's commit, so a process that opens the brain for one save (each CLI command) goes
//! on where the last process left the walk, and a rolled-back step takes its cursor back with it.
//! A walk that took every entry deletes the record; so do a full fold and a rebuild. A document
//! that loses the term of the posting key the record holds (`pending::stage`) deletes the record,
//! and its write, once every touched document is staged, puts it back at the largest pending
//! posting key before it (one scan of the pending records per write, however many documents the
//! write drops), so no removed text stays in it and the next step starts at the next live entry;
//! it stays deleted only when no pending key sorts before it, which starts the walk at that same
//! entry. An edit that keeps that term keeps the record. Either way
//! repeated edits of one document, even ones that replace every word, never send the walk back to
//! its start.
//!
//! Why one walk of every pending key in key order: a fold puts the keys of many documents in key
//! order, so neighbouring keys share leaves. Taking documents one at a time spread about 240 keys
//! over 185 leaves per commit, which made the average save slower than with the fold.
//!
//! Why a slice and not the whole budget: a walk that spends its full budget on every step runs
//! ahead of the saves, so the pending set stays sparse and nearly every put lands on its own
//! leaf (about 190 pages per save on a 10,000-page brain). Walking a slice lets the pending set
//! grow towards `pending::SW_PENDING_LIMIT` (512) documents, so the keys a step puts are dense
//! and share leaves. While the limit is reached, a document with no pending record writes its
//! postings at once (`pending::stage`); no write folds everything.
//!
//! A statement of an explicit transaction (every save the TypeScript import makes, and a bulk
//! import) stages and steps as a write of its own does: the transaction's store shares the hint of
//! the store that opened it. A statement's step is part of the statement's writes, so a rolled-back
//! statement, savepoint or transaction loses its step with them.
//!
//! Why the results never change: while a document has a pending record every reader ignores its
//! posting keys and takes the pending set (`Overlay`), so a step can write them in any state. A
//! document's posting keys are the terms its forward record lists plus some of its pending terms.
//! Whatever replaces or drops a pending record first deletes the pre-folded keys of terms that
//! neither the forward record nor the new postings hold (`pending::clear_prefolded`), so an edit,
//! a purge, a delete or a rebuild leaves no stale key. A step is part of the write's own commit: a
//! crash or a failed write loses the step with the write. This looser rule is store format 20: an
//! older build would leave a dropped term's key behind, so it refuses the brain.
//!
//! Budget units, per commit: 1 per posting key put, 1 for a changed cursor record, and for a retirement
//! 1 plus 1 per started 4 KB of the forward record put plus 2 for the pending delete and the count
//! update. The walk leaves [`RETIRE_RESERVE`] units (or the largest waiting retirement) for
//! retirements. A retirement that costs more than the whole budget (a forward record of about
//! 1 MB, which a store with concurrent writers can stage) leaves the walk nothing, so its step
//! puts no posting and retires that document alone; no other step goes over the budget.
//!
//! The [`Hint`]'s cache keeps each pending record three times (its bytes, its decoded postings
//! and its sorted posting keys). A store with one writer stages no record over
//! `pending::STAGE_MAX_BYTES` (32 KiB), so with `pending::SW_PENDING_LIMIT` records pending the
//! cache holds about 50 MiB of text at most; a wider document writes its postings at once. The
//! bound covers the records this build stages on one writer. Records a store with concurrent
//! writers staged, or a format-14 build staged before the upgrade, can be wider (up to
//! `STAGE_MAX_POSTINGS` postings each), and until they retire the cache can hold more (about
//! 90 MiB for 60 such records of 512 terms of 1 KiB).
//!
//! The [`Hint`] is a cache only. Its decoded sets are checked byte for byte against what the
//! write reads and its waiting retirements are checked key by key: a stale hint costs time, never
//! a result. `Store::write` publishes what a step proposes only after the write's commit
//! succeeds, and resets the hint on any error. A statement of a transaction publishes on the
//! statement's success; a later rollback can leave the hint waiting for documents the rollback
//! made incomplete again, which the check finds, and forgets the retirements the step had found,
//! which the walk finds again from the cursor the rollback restored.

use std::cmp::Reverse;
use std::collections::{BTreeSet, BinaryHeap, HashMap};
use std::sync::{Arc, Mutex};

use super::index::{Posting, decode_forward, encode_forward, forward_put_cost, posting_key};
use super::pending::{decode, doc_keys, drop_pending};
use crate::error::Result;
use crate::keys::{self, KW_CHUNK_PENDING, KW_PAGE_PENDING};
use crate::kv::{KvWrite, scan_prefix};

/// The most budget units the pre-fold spends in one commit.
pub(crate) const PREFOLD_BUDGET: usize = 256;

/// The most pending entries one step examines (a CPU bound).
pub(crate) const PREFOLD_VISITS: usize = 8_192;
/// A step visits at most `ceil(pending entries / PREFOLD_SLICES)` entries (and at least
/// [`MIN_VISITS`]), so one full pass over the pending entries takes about this many steps.
pub(crate) const PREFOLD_SLICES: usize = 128;
/// The smallest visit cap of a step, so a few pending documents still move.
const MIN_VISITS: usize = 16;

/// The most posting keys the retirement checks of one step read (a CPU and lock-time bound, as
/// [`PREFOLD_VISITS`] is for the walk). The first check of a step always runs, so a document
/// with more keys than this still retires.
pub(crate) const RETIRE_CHECK_READS: usize = PREFOLD_VISITS;

/// The units the walk leaves for retirements.
const RETIRE_RESERVE: usize = 32;

/// What `drop_pending` writes: the pending record's delete and the count's update.
const DROP_COST: usize = 2;

/// What the cursor record's put or delete costs.
const CURSOR_COST: usize = 1;

/// One write attempt's ticket.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Ticket {
    n: u64,
}

/// What a step proposes for the write of its ticket: the waiting list.
type Proposed = (Ticket, Vec<Vec<u8>>);

/// One pending record, decoded: its bytes (the cache's check), its postings in stored order and
/// the posting key of each, sorted (the walk's order).
struct Decoded {
    bytes: Vec<u8>,
    postings: Vec<Posting>,
    /// `(posting key, index into postings)`, ascending.
    order: Vec<(Vec<u8>, usize)>,
}

impl Decoded {
    fn new(bytes: Vec<u8>, doc: &[u8]) -> Result<Self> {
        let postings = decode(&bytes)?;
        let mut order: Vec<(Vec<u8>, usize)> = postings
            .iter()
            .enumerate()
            .map(|(i, p)| (posting_key(p.kind, &p.term, doc), i))
            .collect();
        order.sort();
        Ok(Decoded {
            bytes,
            postings,
            order,
        })
    }
}

/// Where the next step starts: after this posting key (the cursor record's value).
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
struct Cursor {
    key: Vec<u8>,
}

#[derive(Default)]
struct State {
    /// Decoded pending records by pending key.
    cache: HashMap<Vec<u8>, Arc<Decoded>>,
    /// Pending keys of documents found complete that no step had the budget to retire.
    waiting: Vec<Vec<u8>>,
    /// The waiting list the step of write `ticket` proposed, published when that write commits.
    proposed: Option<Proposed>,
    next_ticket: u64,
}

/// The pre-fold's progress hint, one per `Store` (see the module docs).
#[derive(Default)]
pub(crate) struct Hint {
    state: Mutex<State>,
}

impl Hint {
    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// A fresh ticket for one write attempt (a write of its own or a statement of a transaction).
    pub(crate) fn ticket(&self) -> Ticket {
        let mut st = self.lock();
        st.next_ticket += 1;
        Ticket { n: st.next_ticket }
    }

    /// The write of `ticket` committed: its step's waiting list becomes the hint's.
    pub(crate) fn publish(&self, ticket: Ticket) {
        let mut st = self.lock();
        if st.proposed.as_ref().is_some_and(|(t, _)| *t == ticket)
            && let Some((_, waiting)) = st.proposed.take()
        {
            st.waiting = waiting;
        }
    }

    /// A write failed: forget everything but the ticket count.
    pub(crate) fn reset(&self) {
        let mut st = self.lock();
        let next_ticket = st.next_ticket;
        *st = State {
            next_ticket,
            ..State::default()
        };
    }

    #[cfg(test)]
    pub(crate) fn cached(&self) -> usize {
        self.lock().cache.len()
    }

    /// The bytes of text the cache holds, for tests: each record's bytes, its decoded terms and
    /// values, and its sorted posting keys (lengths, without the allocations' own headers).
    #[cfg(test)]
    pub(crate) fn cached_bytes(&self) -> usize {
        self.lock()
            .cache
            .values()
            .map(|d| {
                let postings: usize = d
                    .postings
                    .iter()
                    .map(|p| p.term.len() + p.value.len())
                    .sum();
                let keys: usize = d.order.iter().map(|(k, _)| k.len()).sum();
                d.bytes.len() + postings + keys
            })
            .sum()
    }
}

/// What one step did.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Spent {
    /// Budget units spent.
    pub units: usize,
    /// Entries examined.
    pub visits: usize,
    /// Posting keys put.
    pub posting_puts: usize,
    /// Forward records put.
    pub forward_puts: usize,
    /// Documents retired (their pending records dropped).
    pub retired: usize,
}

#[cfg(test)]
thread_local! {
    /// Every step's [`Spent`], for tests.
    pub(crate) static STEPS: std::cell::RefCell<Vec<Spent>> =
        const { std::cell::RefCell::new(Vec::new()) };
    /// A test's slice count in place of [`PREFOLD_SLICES`] (1: a step may walk every entry).
    pub(crate) static SLICES_OVERRIDE: std::cell::Cell<Option<usize>> =
        const { std::cell::Cell::new(None) };
}

fn slices() -> usize {
    #[cfg(test)]
    if let Some(n) = SLICES_OVERRIDE.with(|s| s.get()) {
        return n;
    }
    PREFOLD_SLICES
}

/// One pending document during a step.
struct Doc {
    pending: Vec<u8>,
    forward: Vec<u8>,
    decoded: Arc<Decoded>,
}

/// Runs one step under `hint` for the write of `ticket` (see the module docs).
pub(crate) fn step(w: &mut dyn KvWrite, hint: &Hint, ticket: Ticket) -> Result<Spent> {
    let mut st = hint.lock();
    let docs = read_pending(&*w, &mut st)?;
    let cursor_key = keys::keyword_prefold_cursor();
    let cursor = w.get(&cursor_key)?.map(|key| Cursor { key });
    // The units left once the cursor record is written.
    let budget = PREFOLD_BUDGET - CURSOR_COST;
    let mut spent = Spent::default();
    // The waiting retirements still pending, and the budget the largest of them needs.
    let by_key: HashMap<&[u8], usize> = docs
        .iter()
        .enumerate()
        .map(|(i, d)| (d.pending.as_slice(), i))
        .collect();
    let mut candidates: Vec<usize> = st
        .waiting
        .iter()
        .filter_map(|k| by_key.get(k.as_slice()).copied())
        .collect();
    // A step visits about 1/PREFOLD_SLICES of the pending entries, so a commit covers a thin key
    // range and the postings it puts share pages (see the module docs).
    let total: usize = docs.iter().map(|d| d.decoded.order.len()).sum();
    let visit_cap = PREFOLD_VISITS.min(total.div_ceil(slices()).max(MIN_VISITS));
    // Each waiting document's retirement cost, read once and within the checks' cap: the walk
    // does not write what it depends on (a complete document's posting keys and its forward
    // record). A document the cap leaves unchecked stays waiting.
    let mut checks = Checks {
        cap: RETIRE_CHECK_READS,
        ..Checks::default()
    };
    let mut reserve = RETIRE_RESERVE;
    for &i in &candidates {
        if let Some(Some(cost)) = checks.check(&*w, &docs, i)? {
            reserve = reserve.max(cost);
        }
    }
    let walk_budget = (budget.saturating_sub(reserve), visit_cap);
    let starts: Vec<usize> = docs
        .iter()
        .map(|d| match &cursor {
            None => 0,
            Some(c) => d.decoded.order.partition_point(|(k, _)| *k <= c.key),
        })
        .collect();
    let ends: Vec<usize> = docs.iter().map(|d| d.decoded.order.len()).collect();
    let mut last = cursor.clone();
    let mut stopped = walk(
        w,
        &docs,
        (&starts, &ends),
        walk_budget,
        &mut spent,
        &mut last,
        &mut candidates,
    )?;
    if !stopped && cursor.is_some() {
        let zeros = vec![0; docs.len()];
        stopped = walk(
            w,
            &docs,
            (&zeros, &starts),
            walk_budget,
            &mut spent,
            &mut last,
            &mut candidates,
        )?;
    }
    let mut units = spent.posting_puts;
    candidates.sort_unstable();
    candidates.dedup();
    let mut waiting = Vec::new();
    for i in candidates {
        let d = &docs[i];
        let cost = match checks.check(&*w, &docs, i)? {
            Some(Some(cost)) => cost,
            Some(None) => continue,
            None => {
                waiting.push(d.pending.clone());
                continue;
            }
        };
        // A retirement over the whole budget runs in a step that put nothing else (see the
        // module docs).
        if units + cost > budget && units > 0 {
            waiting.push(d.pending.clone());
            continue;
        }
        units += cost;
        let full = encode_forward(&d.decoded.postings);
        if w.get(&d.forward)?.as_deref() != Some(&full[..]) {
            w.put(&d.forward, &full)?;
            spent.forward_puts += 1;
        }
        drop_pending(w, &d.pending)?;
        spent.retired += 1;
    }
    // A walk that took every entry starts over at the first one; else after the last key passed.
    let next = if stopped { last } else { None };
    if next != cursor {
        match &next {
            Some(c) => w.put(&cursor_key, &c.key)?,
            None => w.delete(&cursor_key)?,
        }
        units += CURSOR_COST;
    }
    spent.units = units;
    st.proposed = Some((ticket, waiting));
    #[cfg(test)]
    STEPS.with(|s| s.borrow_mut().push(spent));
    Ok(spent)
}

/// Takes the entries `range.0[i]..range.1[i]` of every document `i` in posting key order, putting
/// each pending value the store lacks, until `budget` puts or the visit cap. A document whose last
/// entry it passes joins `candidates`. Returns whether it stopped before the last entry.
fn walk(
    w: &mut dyn KvWrite,
    docs: &[Doc],
    range: (&[usize], &[usize]),
    budget: (usize, usize),
    spent: &mut Spent,
    last: &mut Option<Cursor>,
    candidates: &mut Vec<usize>,
) -> Result<bool> {
    let (starts, ends) = range;
    let mut heap: BinaryHeap<Reverse<(&[u8], usize, usize)>> = BinaryHeap::new();
    for (i, d) in docs.iter().enumerate() {
        if starts[i] < ends[i] {
            heap.push(Reverse((
                d.decoded.order[starts[i]].0.as_slice(),
                i,
                starts[i],
            )));
        }
    }
    while let Some(&Reverse((key, i, at))) = heap.peek() {
        if spent.visits >= budget.1 {
            return Ok(true);
        }
        let d = &docs[i].decoded;
        let value = &d.postings[d.order[at].1].value;
        if w.get(key)?.as_deref() != Some(&value[..]) {
            if spent.posting_puts >= budget.0 {
                return Ok(true);
            }
            w.put(key, value)?;
            spent.posting_puts += 1;
        }
        spent.visits += 1;
        *last = Some(Cursor { key: key.to_vec() });
        heap.pop();
        if at + 1 == d.order.len() {
            candidates.push(i);
        }
        if at + 1 < ends[i] {
            heap.push(Reverse((d.order[at + 1].0.as_slice(), i, at + 1)));
        }
    }
    Ok(false)
}

/// The retirement checks of one step: each reads every posting key of its document. Together
/// they read at most [`RETIRE_CHECK_READS`] keys, except that the first check always runs (so a
/// document wider than that still retires); a document left unchecked waits for a later step.
#[derive(Default)]
struct Checks {
    /// The posting key reads the checks may make.
    cap: usize,
    /// The posting key reads the checks made so far.
    reads: usize,
    /// The documents checked, with their cost (`None`: they cannot retire yet).
    done: HashMap<usize, Option<usize>>,
}

impl Checks {
    /// Document `i`'s retirement cost (`Some(None)`: it cannot retire yet), checked at most once
    /// per step, or `None` when the check does not fit the cap.
    fn check(
        &mut self,
        read: &dyn KvWrite,
        docs: &[Doc],
        i: usize,
    ) -> Result<Option<Option<usize>>> {
        if let Some(&cost) = self.done.get(&i) {
            return Ok(Some(cost));
        }
        let keys = docs[i].decoded.order.len();
        if self.reads > 0 && self.reads + keys > self.cap {
            return Ok(None);
        }
        self.reads += keys;
        let cost = retire_cost(read, &docs[i])?;
        self.done.insert(i, cost);
        Ok(Some(cost))
    }
}

/// The units retiring `d` costs, or `None` when it cannot retire yet: a posting key lacks its
/// pending value, or its forward record lists a term its pending set lacks (staging writes such a
/// document at once, so none should exist).
fn retire_cost(read: &dyn KvWrite, d: &Doc) -> Result<Option<usize>> {
    for (key, i) in &d.decoded.order {
        if read.get(key)?.as_deref() != Some(&d.decoded.postings[*i].value[..]) {
            return Ok(None);
        }
    }
    let stored = read.get(&d.forward)?;
    if let Some(bytes) = &stored {
        let pending: BTreeSet<(u8, &[u8])> = d
            .decoded
            .postings
            .iter()
            .map(|p| (p.kind, &p.term[..]))
            .collect();
        if decode_forward(bytes)
            .iter()
            .any(|(k, t)| !pending.contains(&(*k, &t[..])))
        {
            return Ok(None);
        }
    }
    let full = encode_forward(&d.decoded.postings);
    let forward = if stored.as_deref() == Some(&full[..]) {
        0
    } else {
        forward_put_cost(full.len())
    };
    Ok(Some(forward + DROP_COST))
}

/// A pending record read: its cached decoding when the bytes are unchanged, else its bytes.
type Found = std::result::Result<Arc<Decoded>, Vec<u8>>;

/// Every pending record as `w` holds it, decoded (through the hint's cache, which keeps only these
/// records afterwards).
fn read_pending(w: &dyn KvWrite, st: &mut State) -> Result<Vec<Doc>> {
    // A record whose bytes equal the cached ones is not copied: only changed records are.
    let mut raw: Vec<(Vec<u8>, Found)> = Vec::new();
    for kind in [KW_CHUNK_PENDING, KW_PAGE_PENDING] {
        scan_prefix(w, &[keys::TRIGRAM, kind], false, &mut |k, v| {
            let found = match st.cache.get(k) {
                Some(d) if d.bytes == v => Ok(Arc::clone(d)),
                _ => Err(v.to_vec()),
            };
            raw.push((k.to_vec(), found));
            true
        })?;
    }
    let mut cache = HashMap::with_capacity(raw.len());
    let mut docs = Vec::with_capacity(raw.len());
    for (key, found) in raw {
        let (forward, doc) = doc_keys(&key)?;
        let decoded = match found {
            Ok(d) => d,
            Err(bytes) => Arc::new(Decoded::new(bytes, &doc)?),
        };
        cache.insert(key.clone(), Arc::clone(&decoded));
        docs.push(Doc {
            pending: key,
            forward,
            decoded,
        });
    }
    st.cache = cache;
    Ok(docs)
}

#[cfg(test)]
mod tests;
