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
//! 2. Walks the posting keys of every pending document together, in key order, from the hint's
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
//!    pending record (`drop_pending`), when that fits the budget.
//!
//! The cursor is the last posting key the walk passed; the next step starts after it.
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
//! crash or a failed write loses the step with the write. This looser rule is store format 19: an
//! older build would leave a dropped term's key behind, so it refuses the brain.
//!
//! Budget units, per commit: 1 per posting key put, and for a retirement 1 plus 1 per started 4 KB
//! of the forward record put plus 2 for the pending delete and the count update. The walk leaves
//! [`RETIRE_RESERVE`] units (or the largest waiting retirement) for retirements.
//!
//! The [`Hint`] is a cache only. Its decoded sets are checked byte for byte against what the
//! write reads, its cursor is only where the walk starts and its waiting retirements are checked
//! key by key: a stale hint costs time, never a result. `Store::write` publishes what a step
//! proposes only after the write's commit succeeds, and resets the hint on any error.
//!
//! A statement of a transaction publishes on the statement's success, before the transaction
//! commits, so a later rollback of the transaction or of a savepoint can undo a step whose cursor
//! the hint kept. The hint then keeps, per such statement, the cursor and waiting list from before
//! its step and the keys that show the step: the last posting key it put, with its value, and the
//! pending key of each document it retired, which must be absent. (A document the statement itself
//! staged had no pending key before the statement either, so its absence alone shows nothing; the
//! posting key, or another retirement, does.) The next step first checks the newest statement's
//! keys: when the store no longer holds one of them, a rollback undid that step, so the hint goes
//! back to the cursor from before it and checks the statement before. A rollback drops the newest
//! statements first, so the newest statement whose keys hold marks where the kept work ends. A step of another transaction, or of a
//! write of its own, drops what is kept after that check: the transaction behind it ended, and the
//! check found its work in place. At most [`UNCONFIRMED_LIMIT`] statements are kept; past that the
//! oldest two merge into one, which can only send the walk back further than needed.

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

/// The units the walk leaves for retirements.
const RETIRE_RESERVE: usize = 32;

/// What `drop_pending` writes: the pending record's delete and the count's update.
const DROP_COST: usize = 2;

/// The most statements of a transaction whose steps the hint keeps unconfirmed (see the module
/// docs).
const UNCONFIRMED_LIMIT: usize = 1_024;

/// A key a step wrote and the value it left: `None` for a retired document's pending key, which
/// the step deleted.
type Evidence = (Vec<u8>, Option<Vec<u8>>);

/// One write attempt's ticket, and the transaction its statement runs in (0: a write of its own).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Ticket {
    n: u64,
    transaction: u64,
}

/// A fresh transaction number for [`Hint::ticket_in`], never 0.
pub(crate) fn transaction_number() -> u64 {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

/// What a step proposes for the write of its ticket: the next cursor, the waiting list and the
/// evidence.
type Proposed = (Ticket, Option<Cursor>, Vec<Vec<u8>>, Vec<Evidence>);

/// A published step of a transaction's statement that the transaction has not yet committed.
struct Unconfirmed {
    transaction: u64,
    /// The cursor and waiting list before the step.
    before: (Option<Cursor>, Vec<Vec<u8>>),
    /// The last posting key the step put and the pending key of each document it retired.
    evidence: Vec<Evidence>,
}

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

/// Where the next step starts: after this posting key.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct Cursor {
    key: Vec<u8>,
}

#[derive(Default)]
struct State {
    /// Decoded pending records by pending key.
    cache: HashMap<Vec<u8>, Arc<Decoded>>,
    /// Where the next step starts (`None`: at the first entry).
    cursor: Option<Cursor>,
    /// Pending keys of documents found complete that no step had the budget to retire.
    waiting: Vec<Vec<u8>>,
    /// The cursor, waiting list and evidence the step of write `ticket` proposed, published when
    /// that write commits.
    proposed: Option<Proposed>,
    /// Published steps of transaction statements, oldest first (see the module docs).
    unconfirmed: Vec<Unconfirmed>,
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

    /// A fresh ticket for one write attempt of its own.
    pub(crate) fn ticket(&self) -> Ticket {
        self.ticket_in(0)
    }

    /// A fresh ticket for one statement of transaction `transaction` ([`transaction_number`]).
    pub(crate) fn ticket_in(&self, transaction: u64) -> Ticket {
        let mut st = self.lock();
        st.next_ticket += 1;
        Ticket {
            n: st.next_ticket,
            transaction,
        }
    }

    /// The write of `ticket` committed: its step's cursor becomes where the next step starts. For a
    /// statement of a transaction the hint also keeps what it needs to undo this if the
    /// transaction or a savepoint rolls the step back (see the module docs).
    pub(crate) fn publish(&self, ticket: Ticket) {
        let mut st = self.lock();
        if st.proposed.as_ref().is_some_and(|(t, ..)| *t == ticket)
            && let Some((_, cursor, waiting, evidence)) = st.proposed.take()
        {
            if ticket.transaction != 0 && !evidence.is_empty() {
                let before = (st.cursor.take(), std::mem::take(&mut st.waiting));
                st.unconfirmed.push(Unconfirmed {
                    transaction: ticket.transaction,
                    before,
                    evidence,
                });
                if st.unconfirmed.len() > UNCONFIRMED_LIMIT {
                    let oldest = st.unconfirmed.remove(0);
                    st.unconfirmed[0].before = oldest.before;
                }
            }
            st.cursor = cursor;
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
    pub(crate) fn cursor(&self) -> Option<Cursor> {
        self.lock().cursor.clone()
    }

    #[cfg(test)]
    pub(crate) fn set_cursor(&self, cursor: Option<Cursor>) {
        self.lock().cursor = cursor;
    }

    #[cfg(test)]
    pub(crate) fn cached(&self) -> usize {
        self.lock().cache.len()
    }
}

#[cfg(test)]
impl Cursor {
    pub(crate) fn new(key: Vec<u8>) -> Self {
        Cursor { key }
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
    reconcile(&*w, &mut st, ticket)?;
    let docs = read_pending(&*w, &mut st)?;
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
    let mut reserve = RETIRE_RESERVE;
    for &i in &candidates {
        reserve = reserve.max(retire_cost(&*w, &docs[i])?.unwrap_or(0));
    }
    // A step visits about 1/PREFOLD_SLICES of the pending entries, so a commit covers a thin key
    // range and the postings it puts share pages (see the module docs).
    let total: usize = docs.iter().map(|d| d.decoded.order.len()).sum();
    let visit_cap = PREFOLD_VISITS.min(total.div_ceil(slices()).max(MIN_VISITS));
    let walk_budget = (PREFOLD_BUDGET.saturating_sub(reserve), visit_cap);
    let cursor = st.cursor.clone();
    let starts: Vec<usize> = docs
        .iter()
        .map(|d| match &cursor {
            None => 0,
            Some(c) => d.decoded.order.partition_point(|(k, _)| *k <= c.key),
        })
        .collect();
    let ends: Vec<usize> = docs.iter().map(|d| d.decoded.order.len()).collect();
    let mut last = cursor.clone();
    let mut last_put: Option<(usize, usize)> = None;
    let mut stopped = walk(
        w,
        &docs,
        (&starts, &ends),
        walk_budget,
        &mut spent,
        &mut last,
        &mut candidates,
        &mut last_put,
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
            &mut last_put,
        )?;
    }
    // The last posting key the walk put, and below the pending key of each retired document: a
    // rollback of the step changes the posting key back, and gives back each pending record that
    // existed before the statement. A document the statement itself staged has no pending key
    // before the statement either, so its retirement alone cannot show a rollback.
    let mut evidence: Vec<Evidence> = Vec::new();
    if let Some((i, at)) = last_put {
        let d = &docs[i].decoded;
        let (key, p) = &d.order[at];
        evidence.push((key.clone(), Some(d.postings[*p].value.clone())));
    }
    let mut units = spent.posting_puts;
    candidates.sort_unstable();
    candidates.dedup();
    let mut waiting = Vec::new();
    for i in candidates {
        let d = &docs[i];
        let Some(cost) = retire_cost(&*w, d)? else {
            continue;
        };
        if units + cost > PREFOLD_BUDGET {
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
        evidence.push((d.pending.clone(), None));
        spent.retired += 1;
    }
    spent.units = units;
    // A walk that took every entry starts over at the first one; else after the last key passed.
    let next = if stopped { last } else { None };
    st.proposed = Some((ticket, next, waiting, evidence));
    #[cfg(test)]
    STEPS.with(|s| s.borrow_mut().push(spent));
    Ok(spent)
}

/// Takes the entries `range.0[i]..range.1[i]` of every document `i` in posting key order, putting
/// each pending value the store lacks, until `budget` puts or the visit cap. A document whose last
/// entry it passes joins `candidates`; `last_put` is the document and entry it put last. Returns
/// whether it stopped before the last entry.
#[allow(clippy::too_many_arguments)]
fn walk(
    w: &mut dyn KvWrite,
    docs: &[Doc],
    range: (&[usize], &[usize]),
    budget: (usize, usize),
    spent: &mut Spent,
    last: &mut Option<Cursor>,
    candidates: &mut Vec<usize>,
    last_put: &mut Option<(usize, usize)>,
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
            *last_put = Some((i, at));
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

/// Undoes the hint's record of steps a rollback took back, before the step of `ticket` (see the
/// module docs): while a key the newest kept statement's step wrote is not as it left it, go back to
/// the cursor and waiting list from before that step. Then a step of another transaction, or of a
/// write of its own, drops what is kept.
fn reconcile(read: &dyn KvWrite, st: &mut State, ticket: Ticket) -> Result<()> {
    while let Some(u) = st.unconfirmed.last() {
        let mut kept = true;
        for (key, value) in &u.evidence {
            if read.get(key)?.as_deref() != value.as_deref() {
                kept = false;
                break;
            }
        }
        if kept {
            break;
        }
        let u = st.unconfirmed.pop().expect("a last entry");
        (st.cursor, st.waiting) = u.before;
    }
    if st
        .unconfirmed
        .first()
        .is_some_and(|u| u.transaction != ticket.transaction)
    {
        st.unconfirmed.clear();
    }
    Ok(())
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

/// Every pending record as `w` holds it, decoded (through the hint's cache, which keeps only these
/// records afterwards).
fn read_pending(w: &dyn KvWrite, st: &mut State) -> Result<Vec<Doc>> {
    let mut raw: Vec<(Vec<u8>, Vec<u8>)> = Vec::new();
    for kind in [KW_CHUNK_PENDING, KW_PAGE_PENDING] {
        scan_prefix(w, &[keys::TRIGRAM, kind], false, &mut |k, v| {
            raw.push((k.to_vec(), v.to_vec()));
            true
        })?;
    }
    let mut cache = HashMap::with_capacity(raw.len());
    let mut docs = Vec::with_capacity(raw.len());
    for (key, bytes) in raw {
        let (forward, doc) = doc_keys(&key)?;
        let decoded = match st.cache.get(&key) {
            Some(d) if d.bytes == bytes => Arc::clone(d),
            _ => Arc::new(Decoded::new(bytes, &doc)?),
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
