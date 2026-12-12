//! MF-2 (review round 2): a scan inside an explicit transaction reads the transaction's own writes in place. It used to
//! copy every in-range value of the statement and savepoint layers before the scan's batch bound applied, once per
//! batch, so a purge sweep over texts the same transaction had staged held all of them twice over.
//! This binary counts live heap bytes with its own allocator, so it holds one test only.

mod common;

use common::{TempDir, open};
use gbrain_store::page_body::{SegmentTextInput, StageTextsOptions};
use sha2::{Digest, Sha256};
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};

struct Counting;
static LIVE: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);

// SAFETY: every method forwards to `System` with the caller's own pointer and layout, so the `GlobalAlloc` contract holds as it does for `System`; the counters are atomics.
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let live = LIVE.fetch_add(layout.size(), Ordering::SeqCst) + layout.size();
        PEAK.fetch_max(live, Ordering::SeqCst);
        // SAFETY: forwards the caller's layout unchanged; `GlobalAlloc::alloc` gives the same guarantees.
        unsafe { System.alloc(layout) }
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        LIVE.fetch_sub(layout.size(), Ordering::SeqCst);
        // SAFETY: `ptr` came from this allocator, which got it from `System`, with this same layout.
        unsafe { System.dealloc(ptr, layout) }
    }
}

#[global_allocator]
static ALLOCATOR: Counting = Counting;

/// Texts staged inside the transaction, each close to the 1 MiB limit (about 2 MiB as stored hex).
const TEXTS: usize = 24;
const TEXT_BYTES: usize = 1000 * 1000;

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[test]
fn a_sweep_over_texts_its_own_transaction_staged_copies_a_bounded_batch() {
    let dir = TempDir::new("transaction-scan-memory");
    let store = open(&dir);
    let tx = store.begin_transaction(false).unwrap();
    let inputs: Vec<SegmentTextInput> = (0..TEXTS)
        .map(|i| {
            let body = format!("text {i:02} {}\n", "x".repeat(TEXT_BYTES));
            SegmentTextInput {
                sha256: hex(&Sha256::digest(body.as_bytes())),
                body: hex(body.as_bytes()),
                line_count: 1,
            }
        })
        .collect();
    // Half in the transaction's statement-level writes, half under a savepoint.
    tx.stage_segment_texts(
        "default",
        &inputs[..TEXTS / 2],
        &StageTextsOptions::default(),
    )
    .unwrap();
    tx.savepoint().unwrap();
    tx.stage_segment_texts(
        "default",
        &inputs[TEXTS / 2..],
        &StageTextsOptions::default(),
    )
    .unwrap();
    drop(inputs);

    let before = LIVE.load(Ordering::SeqCst);
    PEAK.store(before, Ordering::SeqCst);
    // A one-byte budget takes one text per statement; walk the whole source.
    let mut cursor = String::new();
    let mut statements = 0;
    loop {
        let out = tx
            .sweep_page_texts_for_claims("default", &cursor, &["no such claim".to_string()], 1)
            .unwrap();
        statements += 1;
        match out["last"].as_str() {
            Some(last) => cursor = last.to_string(),
            None => break,
        }
    }
    let growth = PEAK.load(Ordering::SeqCst) - before;
    assert_eq!(
        statements,
        TEXTS + 1,
        "one text per statement, then the end"
    );
    // Copying the transaction's staged texts would take about TEXTS * 2 MB (48 MB) per statement. A bounded scan copies
    // one batch (4 MiB of values, plus the value that crosses it) and the text it lowers.
    assert!(
        growth < 16 * 1024 * 1024,
        "a sweep statement grew the heap by {growth} bytes over {TEXTS} staged texts"
    );
    tx.rollback_transaction().unwrap();
}
