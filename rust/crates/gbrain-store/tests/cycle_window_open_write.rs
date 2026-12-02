//! The cycle's listing instant (`readCycleListingInstant`) never passes the start of a write that has not committed:
//! a page written in an open transaction carries the transaction's start as its `updated_at`, and a window cursor
//! stamped later would skip it for good once it commits. The SQL engines hold the instant back to just before the oldest
//! open transaction (src/core/engine-sql/cycle-reads.ts), at most ten minutes.

mod common;

use common::{TempDir, open};
use gbrain_store::env::parse_iso;
use gbrain_store::pages::{PageInput, PutPageOptions};
use std::time::Duration;

fn input() -> PageInput {
    serde_json::from_value(
        serde_json::json!({ "type": "note", "title": "t", "compiled_truth": "x" }),
    )
    .unwrap()
}

#[test]
fn a_page_committed_after_the_listing_instant_was_read_still_lands_after_the_cursor() {
    let dir = TempDir::new("cycle-window-open-write");
    let store = open(&dir);
    let tx = store.begin_transaction(false).unwrap();
    tx.put_page("notes/late", &input(), &PutPageOptions::default())
        .unwrap();
    std::thread::sleep(Duration::from_millis(20));

    // A reader on the brain's own store does not wait for the transaction.
    let instant = store.read_cycle_listing_instant().unwrap();
    tx.commit_transaction().unwrap();

    let page = store
        .list_source_changed_pages_after("default", None, "", 10)
        .unwrap();
    assert_eq!(page.len(), 1);
    assert!(
        parse_iso(&instant).unwrap() < parse_iso(&page[0].updated_at).unwrap(),
        "instant {instant} must be before the page's updated_at {}",
        page[0].updated_at
    );
    let after = store
        .list_source_changed_pages_after("default", Some(&instant), "", 10)
        .unwrap();
    assert_eq!(
        after.len(),
        1,
        "the late page is after the cursor stamped at the instant"
    );

    // With nothing open the instant is now again.
    std::thread::sleep(Duration::from_millis(5));
    let settled = parse_iso(&store.read_cycle_listing_instant().unwrap()).unwrap();
    assert!(settled > parse_iso(&page[0].updated_at).unwrap());
}

#[test]
fn a_rolled_back_transaction_stops_holding_the_instant_back() {
    let dir = TempDir::new("cycle-window-rollback");
    let store = open(&dir);
    let tx = store.begin_transaction(false).unwrap();
    let held = parse_iso(&store.read_cycle_listing_instant().unwrap()).unwrap();
    tx.rollback_transaction().unwrap();
    std::thread::sleep(Duration::from_millis(5));
    let freed = parse_iso(&store.read_cycle_listing_instant().unwrap()).unwrap();
    assert!(freed > held);
}
