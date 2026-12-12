//! `Store::relation_digest` keeps no entries: the seed's final store-count check calls it once per
//! relation over the whole relation, so its memory must stay flat however many rows the store holds.
//! This binary counts live heap bytes with its own allocator, so it holds one test only.

mod common;

use common::{TempDir, open};
use gbrain_store::seed::{DigestInput, SeedRow};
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

const SEED: &str = "seed-1";
const ROWS: u32 = 50_000;

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[test]
fn the_whole_relation_digest_holds_one_entry_at_a_time() {
    let dir = TempDir::new("relation-digest-memory");
    let s = open(&dir);
    s.configure_seed_fingerprint_context(SEED, "native-v1")
        .unwrap();
    let rows: Vec<SeedRow> = (0..ROWS)
        .map(|i| {
            [("key", format!("k{i:06}")), ("value", "v".to_owned())]
                .into_iter()
                .map(|(k, v)| (k.to_owned(), Some(v)))
                .collect()
        })
        .collect();
    let digests: Vec<DigestInput> = (0..ROWS)
        .map(|i| DigestInput {
            sort: hex(&i.to_be_bytes()),
            digest: hex(&[(i % 251) as u8; 32]),
        })
        .collect();
    let imported = s
        .import_relation_with_digests(SEED, "config", rows, &digests)
        .unwrap();
    assert_eq!(imported.imported, u64::from(ROWS));
    drop(digests);

    // The first call warms the store's page cache; the second is measured.
    let warm = s.relation_digest(SEED, "config", None, None).unwrap();
    let before = LIVE.load(Ordering::SeqCst);
    PEAK.store(before, Ordering::SeqCst);
    let measured = s.relation_digest(SEED, "config", None, None).unwrap();
    let growth = PEAK.load(Ordering::SeqCst) - before;
    assert_eq!(measured, warm);
    assert_eq!(measured.rows, u64::from(ROWS));
    // Collecting the entries would hold at least ROWS * 64 bytes (3.2 MB).
    assert!(
        growth < 256 * 1024,
        "relation_digest grew the heap by {growth} bytes for {ROWS} entries"
    );
}
