//! The follower's apply path keeps no relation in memory: a page delete and a unique-key collision
//! scan the digest entries of a big relation and hold only the entries that match. This binary
//! counts live heap bytes with its own allocator, so its tests take a lock and run one at a time.
//!
//! The two `#[ignore]` tests are the benches behind the sizes quoted in the changelog fragment.
//! `bench_one_page_delete` builds and deletes in one process:
//! `GBRAIN_FOLLOW_BENCH_LINKS=500000 cargo test -p gbrain-store --release --test follow_apply_memory
//! bench_one_page_delete -- --ignored --nocapture`.
//! `bench_step_in_a_fresh_process` runs one step per process and needs `GBRAIN_FOLLOW_BENCH_DIR` and
//! `GBRAIN_FOLLOW_BENCH_STEP` (see its doc comment), so it is run by name and never with the other.

mod common;

use common::{TempDir, open};
use gbrain_store::Store;
use gbrain_store::seed::{DigestInput, KeyInput, SeedRow};
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};

struct Counting;
static LIVE: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);
/// Every allocation, to compare how much work two calls did.
static CALLS: AtomicUsize = AtomicUsize::new(0);

// SAFETY: every method forwards to `System` with the caller's own pointer and layout, so the `GlobalAlloc` contract holds as it does for `System`; the counters are atomics.
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        CALLS.fetch_add(1, Ordering::SeqCst);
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
    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        let live = if new_size >= layout.size() {
            LIVE.fetch_add(new_size - layout.size(), Ordering::SeqCst) + (new_size - layout.size())
        } else {
            LIVE.fetch_sub(layout.size() - new_size, Ordering::SeqCst) - (layout.size() - new_size)
        };
        PEAK.fetch_max(live, Ordering::SeqCst);
        // SAFETY: `ptr` came from `System` through this allocator with `layout`; the caller upholds the rest.
        unsafe { System.realloc(ptr, layout, new_size) }
    }
}

#[global_allocator]
static ALLOCATOR: Counting = Counting;

/// One counting test at a time: the counters are the whole process's.
static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());

const SEED: &str = "seed-1";
const REV: &str = "11111111-1111-4111-8111-111111111111";
/// Filler link entries around the two real links; a collected scan of them holds about 37 MB.
const FILLER: u32 = 50_000;
/// A fresh heap may grow this much while one call scans them all.
const BUDGET: usize = 256 * 1024;

fn row(pairs: &[(&str, &str)]) -> SeedRow {
    pairs
        .iter()
        .map(|(k, v)| ((*k).to_owned(), Some((*v).to_owned())))
        .collect()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// A sort key of four big-endian bytes: filler keys count up from zero, the real rows sit above.
fn sort_of(n: u32) -> String {
    hex(&n.to_be_bytes())
}

fn digest(n: u32) -> DigestInput {
    DigestInput {
        sort: sort_of(n),
        digest: hex(&[(n % 251) as u8; 32]),
    }
}

fn page_row(id: &str, slug: &str) -> SeedRow {
    row(&[
        ("id", id),
        ("source_id", "default"),
        ("slug", slug),
        ("type", "person"),
        ("page_kind", "markdown"),
        ("title", "Alice Example"),
        ("compiled_truth", "Alice builds widgets at acme."),
        ("timeline", ""),
        ("frontmatter", r#"{"role": "founder"}"#),
        ("content_hash", "abc123"),
        ("created_at", "2026-01-02 03:04:05.123456+00"),
        ("updated_at", "2026-02-03 04:05:06.5+00"),
        ("knowledge_revision", REV),
        ("text_projection_revision", REV),
        ("chunker_version", "3"),
        ("trust_tier", "user_confirmed"),
        ("write_origin", r#"{"kind": "cli"}"#),
        ("emotional_weight", "0.75"),
        ("salience_touched_at", "2026-03-01 00:00:00+00"),
        ("contextual_retrieval_mode", "on"),
        ("corpus_generation", "g7"),
        ("embedding_signature", "openai:text-embedding-3-large:1536"),
        ("links_extracted_at", "2026-03-02 00:00:00+00"),
        ("generation", "1"),
        ("search_vector", "'alice':1"),
    ])
}

fn link_row(id: &str, from: &str, to: &str, link_type: &str) -> SeedRow {
    row(&[
        ("id", id),
        ("from_page_id", from),
        ("to_page_id", to),
        ("link_type", link_type),
        ("context", "works at"),
        ("link_source", "markdown"),
        ("created_at", "2026-01-04 00:00:00+00"),
    ])
}

const ALICE_SORT: u32 = 0xFFFF_0007;
const ACME_SORT: u32 = 0xFFFF_0009;
const WORKS_AT_SORT: u32 = 0xFFFF_0031;
const FOUNDED_SORT: u32 = 0xFFFF_0032;
const FILLER_FROM_SORT: u32 = 0xFFFF_0100;
const FILLER_TO_SORT: u32 = 0xFFFF_0101;

/// A store holding pages 7 and 9, links 31 (`works_at`) and 32 (`founded`) from 7 to 9, and
/// `filler` more links from page 100 to page 101, one link type each. Every row has a digest entry.
fn store_with_links(dir: &TempDir, filler: u32) -> Store {
    let s = open(dir);
    s.configure_seed_fingerprint_context(SEED, "native-v1")
        .unwrap();
    let import = |relation: &str, rows: Vec<SeedRow>, digests: Vec<DigestInput>| {
        s.import_relation_with_digests(SEED, relation, rows, &digests)
            .unwrap();
    };
    import(
        "pages",
        vec![
            page_row("7", "people/alice-example"),
            page_row("9", "companies/acme-example"),
            page_row("100", "people/filler-from"),
            page_row("101", "people/filler-to"),
        ],
        vec![
            digest(ALICE_SORT),
            digest(ACME_SORT),
            digest(FILLER_FROM_SORT),
            digest(FILLER_TO_SORT),
        ],
    );
    import(
        "links",
        vec![
            link_row("31", "7", "9", "works_at"),
            link_row("32", "7", "9", "founded"),
        ],
        vec![digest(WORKS_AT_SORT), digest(FOUNDED_SORT)],
    );
    let mut next = 0;
    while next < filler {
        let end = (next + 5_000).min(filler);
        let ids = next..end;
        let rows = ids
            .clone()
            .map(|i| {
                link_row(
                    &(1_000 + i).to_string(),
                    "100",
                    "101",
                    &format!("filler_{i}"),
                )
            })
            .collect();
        import("links", rows, ids.map(digest).collect());
        next = end;
    }
    assert_eq!(
        s.relation_digest(SEED, "links", None, None).unwrap().rows,
        u64::from(filler) + 2
    );
    s
}

/// The most the heap grew while `call` ran, and what it returned.
fn heap_growth<T>(call: impl FnOnce() -> T) -> (usize, T) {
    let before = LIVE.load(Ordering::SeqCst);
    PEAK.store(before, Ordering::SeqCst);
    let out = call();
    (PEAK.load(Ordering::SeqCst).saturating_sub(before), out)
}

fn delete_page_7(s: &Store) -> gbrain_store::seed::FollowResult {
    s.replace_relation_rows(
        SEED,
        "pages",
        1,
        &[KeyInput {
            sort: sort_of(ALICE_SORT),
            key: [("id".to_owned(), "7".to_owned())].into(),
        }],
        &[],
        &[],
    )
    .unwrap()
}

#[test]
fn deleting_a_page_scans_the_dependents_without_collecting_them() {
    let _one = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
    let dir = TempDir::new("follow-apply-delete");
    let s = store_with_links(&dir, FILLER);
    let (growth, result) = heap_growth(|| delete_page_7(&s));
    assert_eq!(result.deleted, 1);
    // The page's own links went with their entries; every filler entry stayed.
    let links = s.relation_digest(SEED, "links", None, None).unwrap();
    assert_eq!(links.rows, u64::from(FILLER));
    // Collecting the dependent's entries holds about 750 bytes of each: 37 MB here.
    assert!(
        growth < BUDGET,
        "one page delete grew the heap by {growth} bytes over {FILLER} link entries"
    );
}

#[test]
fn a_unique_key_collision_scans_the_relation_without_collecting_it() {
    let _one = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
    let dir = TempDir::new("follow-apply-holders");
    let s = store_with_links(&dir, FILLER);
    // Link 31 becomes a `founded` link, the type link 32 already holds: 32 is displaced.
    let (growth, result) = heap_growth(|| {
        s.replace_relation_rows(
            SEED,
            "links",
            1,
            &[KeyInput {
                sort: sort_of(WORKS_AT_SORT),
                key: [("id".to_owned(), "31".to_owned())].into(),
            }],
            &[link_row("31", "7", "9", "founded")],
            &[digest(WORKS_AT_SORT)],
        )
        .unwrap()
    });
    assert_eq!((result.upserted, result.displaced), (1, 1));
    let links = s.relation_digest(SEED, "links", None, None).unwrap();
    assert_eq!(links.rows, u64::from(FILLER) + 1);
    assert!(
        growth < BUDGET,
        "one collision grew the heap by {growth} bytes over {FILLER} link entries"
    );
}

/// The allocations `call` made, and what it returned. A scan of the relation allocates once per
/// entry it decodes, so this counts scans.
fn allocations<T>(call: impl FnOnce() -> T) -> (usize, T) {
    let before = CALLS.load(Ordering::SeqCst);
    let out = call();
    (CALLS.load(Ordering::SeqCst) - before, out)
}

/// Link `n` of the filler, moved to another link type: its key moves, so the call checks it for
/// holders.
fn moved_filler(n: u32) -> (KeyInput, SeedRow, DigestInput) {
    (
        KeyInput {
            sort: sort_of(n),
            key: [("id".to_owned(), (1_000 + n).to_string())].into(),
        },
        link_row(
            &(1_000 + n).to_string(),
            "100",
            "101",
            &format!("moved_{n}"),
        ),
        digest(n),
    )
}

fn move_fillers(s: &Store, ids: std::ops::Range<u32>) -> gbrain_store::seed::FollowResult {
    let moved: Vec<_> = ids.map(moved_filler).collect();
    let keys: Vec<_> = moved.iter().map(|m| m.0.clone()).collect();
    let rows: Vec<_> = moved.iter().map(|m| m.1.clone()).collect();
    let digests: Vec<_> = moved.iter().map(|m| m.2.clone()).collect();
    s.replace_relation_rows(SEED, "links", 1, &keys, &rows, &digests)
        .unwrap()
}

#[test]
fn a_batch_of_moved_keys_scans_the_relation_once_not_once_per_row() {
    let _one = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
    const MOVED: u32 = 20;
    let dir = TempDir::new("follow-apply-batch");
    let s = store_with_links(&dir, 20_000);
    let (one, result) = allocations(|| move_fillers(&s, 0..1));
    assert_eq!(result.upserted, 1);
    let (many, result) = allocations(|| move_fillers(&s, 1..1 + MOVED));
    assert_eq!(result.upserted, u64::from(MOVED));
    // A scan per row would make the batch cost about `MOVED` times the single row's calls; a scan
    // for the whole batch costs about the same, so allow it three times as much.
    assert!(
        many < 3 * one,
        "{MOVED} moved keys made {many} allocations, one made {one}: the batch scans once per row"
    );
}

/// `DUPLICATES` entries for one link key: seed imports store a digest under each sort key they are
/// given even when the row is skipped, so a link imported again under other sort keys leaves an
/// entry under each, and one natural key can sit under many.
const DUPLICATES: u32 = 2_000;
/// Rows that move onto that key in one call.
const MOVERS: u32 = 50;
/// What the holders of one key may grow the heap by while a call checks them: a few copies of
/// them (about 750 bytes each), not a copy per mover.
const HOLDER_BUDGET: usize = 16 * 1024 * 1024;

#[test]
fn many_rows_taking_one_key_keep_each_holder_once() {
    let _one = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
    let dir = TempDir::new("follow-apply-duplicates");
    let s = store_with_links(&dir, MOVERS);
    let ids = 0..DUPLICATES;
    let rows: Vec<SeedRow> = ids
        .clone()
        .map(|_| link_row("900000", "100", "101", "shared"))
        .collect();
    let digests: Vec<DigestInput> = ids.map(|j| digest(0x4000_0000 + j)).collect();
    s.import_relation_with_digests(SEED, "links", rows, &digests)
        .unwrap();
    let held = s.relation_digest(SEED, "links", None, None).unwrap().rows;
    assert_eq!(held, u64::from(MOVERS + DUPLICATES) + 2);
    // Every mover takes the type `shared`, which all the duplicate entries hold.
    let moved: Vec<_> = (0..MOVERS)
        .map(|n| {
            (
                KeyInput {
                    sort: sort_of(n),
                    key: [("id".to_owned(), (1_000 + n).to_string())].into(),
                },
                link_row(&(1_000 + n).to_string(), "100", "101", "shared"),
                digest(n),
            )
        })
        .collect();
    let keys: Vec<_> = moved.iter().map(|m| m.0.clone()).collect();
    let rows: Vec<_> = moved.iter().map(|m| m.1.clone()).collect();
    let digests: Vec<_> = moved.iter().map(|m| m.2.clone()).collect();
    let (growth, result) =
        heap_growth(|| s.replace_relation_rows(SEED, "links", 1, &keys, &rows, &digests));
    // The movers clash with each other, so the call is refused once its checks are done; what is
    // measured is what the checks hold, which is the same whether or not the call goes on.
    drop(result);
    assert!(
        growth < HOLDER_BUDGET,
        "{MOVERS} rows taking one key held by {DUPLICATES} entries grew the heap by {growth} bytes"
    );
}

/// Many movers onto one key held by many entries: the checks may hold the rows and the distinct
/// keys, not a position for each pair of mover and holder.
const MANY_DUPLICATES: u32 = 10_000;
const MANY_MOVERS: u32 = 1_000;
/// Under the 80 MB that a position per pair takes (1,000 x 10,000 x 8 bytes), over what the holders
/// themselves need (about 750 bytes each).
const PAIR_BUDGET: usize = 24 * 1024 * 1024;

#[test]
fn many_movers_onto_many_holders_keep_no_entry_per_pair() {
    let _one = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
    let dir = TempDir::new("follow-apply-pairs");
    let s = store_with_links(&dir, MANY_MOVERS);
    let rows: Vec<SeedRow> = (0..MANY_DUPLICATES)
        .map(|_| link_row("900000", "100", "101", "shared"))
        .collect();
    let digests: Vec<DigestInput> = (0..MANY_DUPLICATES)
        .map(|j| digest(0x4000_0000 + j))
        .collect();
    s.import_relation_with_digests(SEED, "links", rows, &digests)
        .unwrap();
    let moved: Vec<_> = (0..MANY_MOVERS)
        .map(|n| {
            (
                KeyInput {
                    sort: sort_of(n),
                    key: [("id".to_owned(), (1_000 + n).to_string())].into(),
                },
                link_row(&(1_000 + n).to_string(), "100", "101", "shared"),
                digest(n),
            )
        })
        .collect();
    let keys: Vec<_> = moved.iter().map(|m| m.0.clone()).collect();
    let rows: Vec<_> = moved.iter().map(|m| m.1.clone()).collect();
    let digests: Vec<_> = moved.iter().map(|m| m.2.clone()).collect();
    let (growth, result) =
        heap_growth(|| s.replace_relation_rows(SEED, "links", 1, &keys, &rows, &digests));
    drop(result);
    assert!(
        growth < PAIR_BUDGET,
        "{MANY_MOVERS} rows taking one key held by {MANY_DUPLICATES} entries grew the heap by {growth} bytes"
    );
}

/// Peak heap growth and time of one page delete over `GBRAIN_FOLLOW_BENCH_LINKS` link entries, in the
/// process that built the store. Its read cache is already warm, so this shows what the scan itself
/// holds; the fresh-process bench below shows the peak memory with the cache filling as well.
#[test]
#[ignore = "a bench: builds a store of GBRAIN_FOLLOW_BENCH_LINKS link entries"]
fn bench_one_page_delete() {
    let _one = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
    let links: u32 = std::env::var("GBRAIN_FOLLOW_BENCH_LINKS")
        .ok()
        .and_then(|n| n.parse().ok())
        .unwrap_or(500_000);
    let dir = TempDir::new("follow-apply-bench");
    let s = store_with_links(&dir, links);
    let rss_before = resident_kb();
    let started = std::time::Instant::now();
    let (growth, result) = heap_growth(|| delete_page_7(&s));
    println!(
        "links={links} deleted={} peak_heap_growth_bytes={growth} seconds={:.2} rss_kb_before={rss_before} rss_kb_after={}",
        result.deleted,
        started.elapsed().as_secs_f64(),
        resident_kb()
    );
}

/// The process's resident memory in KiB, from `/proc/self/status` (0 where there is none). It
/// counts the store's page cache too, which the heap counter does not.
fn resident_kb() -> u64 {
    std::fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|s| {
            s.lines()
                .find_map(|l| l.strip_prefix("VmRSS:"))
                .and_then(|l| l.split_whitespace().next()?.parse().ok())
        })
        .unwrap_or(0)
}

/// One step of the fresh-process bench, so a step's peak memory is its own and not the import's.
/// `GBRAIN_FOLLOW_BENCH_DIR` is a directory that holds the store (`brain`), and
/// `GBRAIN_FOLLOW_BENCH_STEP` is one of:
///
/// - `build`: imports `GBRAIN_FOLLOW_BENCH_LINKS` link entries into it and stops;
/// - `open`: opens the store and does nothing else, the baseline;
/// - `delete`: opens the store and applies one page delete;
/// - `clash`: opens the store and applies one unique-key collision.
///
/// A `delete` or `clash` changes the store, so run each on a copy. Every step prints its seconds and
/// its peak resident memory (`VmHWM`), which counts the store's page cache as well as the heap.
#[test]
#[ignore = "a bench: one step per process, see the doc comment"]
fn bench_step_in_a_fresh_process() {
    let _one = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
    let var = |name: &str| std::env::var(name).unwrap_or_else(|_| panic!("set {name}"));
    let dir = TempDir(var("GBRAIN_FOLLOW_BENCH_DIR").into());
    // The directory is the caller's: it must outlive this process.
    let dir = std::mem::ManuallyDrop::new(dir);
    let step = var("GBRAIN_FOLLOW_BENCH_STEP");
    if step == "build" {
        let links: u32 = var("GBRAIN_FOLLOW_BENCH_LINKS").parse().unwrap();
        let started = std::time::Instant::now();
        drop(store_with_links(&dir, links));
        println!(
            "step=build links={links} seconds={:.2} peak_rss_kb={}",
            started.elapsed().as_secs_f64(),
            peak_resident_kb()
        );
        return;
    }
    let s = open(&dir);
    let opened_kb = peak_resident_kb();
    let started = std::time::Instant::now();
    let (growth, changed) = heap_growth(|| match step.as_str() {
        "open" => 0,
        "delete" => delete_page_7(&s).deleted,
        "clash" => {
            s.replace_relation_rows(
                SEED,
                "links",
                1,
                &[KeyInput {
                    sort: sort_of(WORKS_AT_SORT),
                    key: [("id".to_owned(), "31".to_owned())].into(),
                }],
                &[link_row("31", "7", "9", "founded")],
                &[digest(WORKS_AT_SORT)],
            )
            .unwrap()
            .displaced
        }
        other => panic!("GBRAIN_FOLLOW_BENCH_STEP {other:?} is not build, open, delete or clash"),
    });
    println!(
        "step={step} changed={changed} seconds={:.2} peak_heap_growth_bytes={growth} peak_rss_kb_after_open={opened_kb} peak_rss_kb={}",
        started.elapsed().as_secs_f64(),
        peak_resident_kb()
    );
}

/// The process's peak resident memory in KiB (`VmHWM`), 0 where there is no `/proc`.
fn peak_resident_kb() -> u64 {
    std::fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|s| {
            s.lines()
                .find_map(|l| l.strip_prefix("VmHWM:"))
                .and_then(|l| l.split_whitespace().next()?.parse().ok())
        })
        .unwrap_or(0)
}
