//! A remote history read that finds nothing readable does work that grows with the history, not with its square
//! (slice g3, ship review): each hidden event is judged from facts the read keeps, so a long run of revisions of one
//! claim that a later private one hides, or of takes that name no holder, costs a few index entries per event even at
//! `limit` 1.

use super::HistoryQuery;
use crate::error::Result;
use crate::kv::{Kv, KvRead, KvWrite};
use crate::{OpenOptions, Store, SystemEnv};
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};

/// A read that counts every entry its scans hand over and every key it gets.
struct Counted(Box<dyn KvRead>, Arc<AtomicUsize>);

impl KvRead for Counted {
    fn get(&self, key: &[u8]) -> Result<Option<Vec<u8>>> {
        self.1.fetch_add(1, SeqCst);
        self.0.get(key)
    }

    fn scan(
        &self,
        start: &[u8],
        end: &[u8],
        reverse: bool,
        f: &mut dyn FnMut(&[u8], &[u8]) -> bool,
    ) -> Result<()> {
        let seen = self.1.clone();
        self.0.scan(start, end, reverse, &mut |k, v| {
            seen.fetch_add(1, SeqCst);
            f(k, v)
        })
    }
}

/// A record file whose snapshots count their work.
struct CountingKv(Arc<dyn Kv>, Arc<AtomicUsize>);

impl Kv for CountingKv {
    fn snapshot(&self) -> Result<Box<dyn KvRead>> {
        Ok(Box::new(Counted(self.0.snapshot()?, self.1.clone())))
    }
    fn versioned_snapshot(&self) -> Result<(Box<dyn KvRead + Send>, u64)> {
        self.0.versioned_snapshot()
    }
    fn begin_write(&self) -> Result<Box<dyn KvWrite>> {
        self.0.begin_write()
    }
    fn version(&self) -> Result<u64> {
        self.0.version()
    }
}

/// Events in one history: more than one scan batch of the read (256), so a loop over batches is covered.
const EVENTS: usize = 300;
const PUB: &str = "22222222-2222-2222-2222-222222222222";

/// `EVENTS` events of one subject, all `visibility` but the last, which is `last` (so a world event of a claim is
/// hidden by the later private one).
fn seeded(
    kind: &str,
    visibility: &str,
    last: &str,
    claim: Option<&str>,
) -> (Store, Arc<AtomicUsize>) {
    let work = Arc::new(AtomicUsize::new(0));
    let kv = CountingKv(crate::test_support::mem_kv(), work.clone());
    let store = Store::open_kv(Arc::new(kv), Arc::new(SystemEnv), OpenOptions::default()).unwrap();
    let incarnation = crate::sources::read_source(&*store.read().unwrap(), "default")
        .unwrap()
        .unwrap()
        .incarnation;
    let rows: Vec<crate::trust::belief_events::EventInsert> = (0..EVENTS)
        .map(|i| {
            serde_json::from_value(json!({
                "event_key": format!("{:04x}", i + 1), "source_id": "default", "source_incarnation": incarnation,
                "page_lifetime": null, "slug": "people/a", "subject_kind": kind, "subject_key": "k",
                "event_type": "asserted", "origin": "live", "trust_tier": "owner", "writer_tier": null,
                "tier_basis": "row", "visibility": if i + 1 == EVENTS { last } else { visibility }, "publication_id": PUB, "ord": i,
                "source_time": null, "valid_from": null, "valid_until": null,
                "value": null, "value_hash": null, "prior_hash": null, "state_hash": format!("s{i}"),
                "cause": "{}", "claim_fp": claim, "purged": false, "redacted_fields": null,
            }))
            .unwrap()
        })
        .collect();
    assert_eq!(store.insert_belief_events(&rows).unwrap(), EVENTS as u64);
    (store, work)
}

fn remote(limit: i64) -> HistoryQuery {
    serde_json::from_value(json!({
        "sourceId": "default", "slug": null, "subjectKey": null, "afterId": 0, "limit": limit,
        "recordedAfter": null, "recordedUntil": null, "subjectKeys": null, "beforeId": null,
        "descending": false, "remote": true, "takesHolders": ["world"],
        "floor": {"honorAliases": false, "entityPrivacy": true},
    }))
    .unwrap()
}

/// The entries and keys `read` touches, and what it answers.
fn work_of(store: &Store, work: &AtomicUsize, q: &HistoryQuery) -> (Vec<Value>, usize) {
    let before = work.load(SeqCst);
    let rows = store.read_belief_history_rows(q).unwrap();
    (rows, work.load(SeqCst) - before)
}

/// The most entries and keys a read of `EVENTS` hidden events may touch: a handful per event, never one scan of the
/// rest of the history per event (`EVENTS` squared over two is 45 000).
const BUDGET: usize = 10 * EVENTS;

#[test]
fn a_hidden_only_history_of_one_claim_costs_a_few_entries_per_event() {
    let (store, work) = seeded("fact", "world", "private", Some("fp-one-claim"));
    for limit in [1, 100] {
        let (rows, used) = work_of(&store, &work, &remote(limit));
        assert!(
            rows.is_empty(),
            "a revision a later private one of its claim hides is not sent"
        );
        assert!(
            used <= BUDGET,
            "limit {limit}: {used} entries and keys for {EVENTS} events (budget {BUDGET})"
        );
    }
}

#[test]
fn a_hidden_only_history_of_takes_with_no_holder_costs_a_few_entries_per_event() {
    let (store, work) = seeded("take", "world", "world", None);
    let (rows, used) = work_of(&store, &work, &remote(1));
    assert!(rows.is_empty(), "a take that names no holder is not sent");
    assert!(
        used <= BUDGET,
        "{used} entries and keys for {EVENTS} events (budget {BUDGET})"
    );
}
