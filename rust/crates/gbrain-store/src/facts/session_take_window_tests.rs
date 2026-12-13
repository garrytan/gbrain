//! `listAgentSessionTakeCandidates` leaves out a take created more than one second before its first consolidation:
//! master's `t.created_at >= min(f.consolidated_at) - interval '1 second'`. The store runs on a clock the test sets,
//! so the take and consolidation times are exact and no case waits on the wall clock.

use crate::Store;
use crate::env::{Env, uuid_from_bytes};
use crate::pages::{PageInput, PutPageOptions};
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};

/// A clock the test sets, and identifiers from a counter.
struct Clock(AtomicI64, AtomicU64);

impl Env for Clock {
    fn now_micros(&self) -> i64 {
        self.0.load(Ordering::SeqCst)
    }
    fn new_uuid(&self) -> String {
        let n = self.1.fetch_add(1, Ordering::SeqCst) + 1;
        let mut bytes = [0u8; 16];
        bytes[8..].copy_from_slice(&n.to_be_bytes());
        uuid_from_bytes(bytes)
    }
}

const T0: i64 = 1_790_000_000_000_000;
const ONE_SECOND: i64 = 1_000_000;

/// A store with one open self fact take on a page, created at `T0`, and its take id.
fn store_with_take() -> (Store, Arc<Clock>, u64) {
    let clock = Arc::new(Clock(AtomicI64::new(T0), AtomicU64::new(0)));
    let s = crate::test_support::store_with_env(clock.clone());
    let page = PageInput {
        page_type: "note".into(),
        title: "window".into(),
        compiled_truth: "window body".into(),
        ..PageInput::default()
    };
    let options = PutPageOptions {
        source_id: Some("default".into()),
        ..PutPageOptions::default()
    };
    let pid = s.put_page("notes/window", &page, &options).unwrap()["id"]
        .as_u64()
        .unwrap();
    let input = serde_json::from_value(json!({"page_id": pid, "row_num": 1, "claim": "self take",
        "kind": "fact", "holder": "self", "weight": 0.5, "active": true}))
    .unwrap();
    s.add_takes_batch(&[input]).unwrap();
    let take = crate::takes::take_at(&*s.read().unwrap(), pid, 1)
        .unwrap()
        .unwrap()
        .id;
    (s, clock, take)
}

/// Inserts a user fact and consolidates it into `take` at `at`.
fn consolidate_at(s: &Store, clock: &Clock, take: u64, claim: &str, at: i64) -> u64 {
    clock.0.store(at, Ordering::SeqCst);
    let args = serde_json::from_value(json!({
        "input": {"fact": claim, "visibility": "private", "source": "lane-a", "kind": "fact", "attributed_to": "user"},
        "sourceId": "default"
    }))
    .unwrap();
    let id = s.insert_fact(&args).unwrap()["id"].as_u64().unwrap();
    s.consolidate_fact(id as f64, take as f64).unwrap();
    id
}

/// The take ids `listAgentSessionTakeCandidates(['default'], null, 'MARK')` answers.
fn candidates(s: &Store) -> Vec<Value> {
    let args =
        serde_json::from_value(json!({"sourceIds": ["default"], "ids": null, "noteMark": "MARK"}))
            .unwrap();
    s.list_agent_session_take_candidates(&args)
        .unwrap()
        .into_iter()
        .map(|row| row["id"].clone())
        .collect()
}

#[test]
fn a_take_consolidated_in_the_second_it_was_created_is_a_candidate() {
    let (s, clock, take) = store_with_take();
    consolidate_at(&s, &clock, take, "same instant", T0);
    assert_eq!(candidates(&s), vec![json!(take)]);
}

#[test]
fn a_take_created_exactly_one_second_before_its_first_consolidation_is_a_candidate() {
    let (s, clock, take) = store_with_take();
    consolidate_at(&s, &clock, take, "one second later", T0 + ONE_SECOND);
    assert_eq!(candidates(&s), vec![json!(take)]);
}

#[test]
fn a_take_created_more_than_one_second_before_its_first_consolidation_is_left_out() {
    let (s, clock, take) = store_with_take();
    consolidate_at(&s, &clock, take, "too late", T0 + ONE_SECOND + 1);
    assert_eq!(candidates(&s), Vec::<Value>::new());
}

#[test]
fn only_the_first_consolidation_counts_toward_the_second() {
    let (s, clock, take) = store_with_take();
    consolidate_at(&s, &clock, take, "in time", T0 + ONE_SECOND);
    consolidate_at(&s, &clock, take, "much later", T0 + 60 * ONE_SECOND);
    assert_eq!(candidates(&s), vec![json!(take)]);
}
