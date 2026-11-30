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
use gbrain_store::redb_kv::RedbKv;
use gbrain_store::seed::{DigestInput, KeyInput, SeedRow};
use gbrain_store::{Kv, KvRead, KvWrite, OpenOptions, Store, SystemEnv};
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};

struct Counting;
static LIVE: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);
/// Every allocation, to compare how much work two calls did.
static CALLS: AtomicUsize = AtomicUsize::new(0);

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        CALLS.fetch_add(1, Ordering::SeqCst);
        let live = LIVE.fetch_add(layout.size(), Ordering::SeqCst) + layout.size();
        PEAK.fetch_max(live, Ordering::SeqCst);
        unsafe { System.alloc(layout) }
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        LIVE.fetch_sub(layout.size(), Ordering::SeqCst);
        unsafe { System.dealloc(ptr, layout) }
    }
    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        let live = if new_size >= layout.size() {
            LIVE.fetch_add(new_size - layout.size(), Ordering::SeqCst) + (new_size - layout.size())
        } else {
            LIVE.fetch_sub(layout.size() - new_size, Ordering::SeqCst) - (layout.size() - new_size)
        };
        PEAK.fetch_max(live, Ordering::SeqCst);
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
    fill_with_links(open(dir), filler)
}

/// [`store_with_links`] over a store the caller opened.
fn fill_with_links(s: Store, filler: u32) -> Store {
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
    // Each row looks up the holders of its key, so the batch costs about `MOVED` times the single
    // row's calls. A scan of the relation per row would cost 20,000 entries each, thousands of
    // times the single row's calls; before the key index, one scan served the whole batch and the
    // batch cost about the same as the row.
    assert!(
        many < MOVED as usize * one,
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

// ---- the cost of one delete does not grow with the relation --------------------------------

/// Records the store read, whole process: one for each `get` and one for each entry a scan hands
/// over, however it ends. A scan of a relation reads every entry of it; a keyed lookup reads the
/// few it finds.
static READS: AtomicU64 = AtomicU64::new(0);

/// A reader that counts what it reads into [`READS`].
struct CountRead<R: KvRead + ?Sized>(Box<R>);

impl<R: KvRead + ?Sized> KvRead for CountRead<R> {
    fn get(&self, key: &[u8]) -> gbrain_store::Result<Option<Vec<u8>>> {
        READS.fetch_add(1, Ordering::Relaxed);
        self.0.get(key)
    }

    fn scan(
        &self,
        start: &[u8],
        end: &[u8],
        reverse: bool,
        f: &mut dyn FnMut(&[u8], &[u8]) -> bool,
    ) -> gbrain_store::Result<()> {
        self.0.scan(start, end, reverse, &mut |k, v| {
            READS.fetch_add(1, Ordering::Relaxed);
            f(k, v)
        })
    }
}

struct CountWrite(Box<dyn KvWrite>);

impl KvRead for CountWrite {
    fn get(&self, key: &[u8]) -> gbrain_store::Result<Option<Vec<u8>>> {
        READS.fetch_add(1, Ordering::Relaxed);
        self.0.get(key)
    }

    fn scan(
        &self,
        start: &[u8],
        end: &[u8],
        reverse: bool,
        f: &mut dyn FnMut(&[u8], &[u8]) -> bool,
    ) -> gbrain_store::Result<()> {
        if LINK_FINDS.iter().any(|prefix| start.starts_with(prefix)) {
            // The read that finds the links to delete begins: measure the heap from here.
            let live = LIVE.load(Ordering::SeqCst);
            if FIND_BASE
                .compare_exchange(usize::MAX, live, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
            {
                PEAK.store(live, Ordering::SeqCst);
            }
        }
        self.0.scan(start, end, reverse, &mut |k, v| {
            READS.fetch_add(1, Ordering::Relaxed);
            f(k, v)
        })
    }
}

impl KvWrite for CountWrite {
    fn put(&mut self, key: &[u8], value: &[u8]) -> gbrain_store::Result<()> {
        self.0.put(key, value)
    }
    fn delete(&mut self, key: &[u8]) -> gbrain_store::Result<()> {
        if key.starts_with(LINK_ENTRY_PREFIX) {
            // The first link entry to go: the read that found the doomed ones is over, and the
            // deletes have not yet grown the transaction.
            let peak = PEAK.load(Ordering::SeqCst);
            let _ = FIRST_LINK_DELETE_PEAK.compare_exchange(
                usize::MAX,
                peak,
                Ordering::SeqCst,
                Ordering::SeqCst,
            );
        }
        self.0.delete(key)
    }
    fn commit(self: Box<Self>) -> gbrain_store::Result<u64> {
        self.0.commit()
    }
    fn allocate(&mut self, key: &[u8], count: u64) -> gbrain_store::Result<u64> {
        self.0.allocate(key, count)
    }
    fn raise_counter(&mut self, key: &[u8], value: u64) -> gbrain_store::Result<()> {
        self.0.raise_counter(key, value)
    }
    fn add_i64(&mut self, key: &[u8], delta: i64) -> gbrain_store::Result<()> {
        self.0.add_i64(key, delta)
    }
    fn counter_below(&mut self, key: &[u8], cap: i64) -> gbrain_store::Result<Option<i64>> {
        self.0.counter_below(key, cap)
    }
}

/// The record file with every read counted.
struct CountingKv(Arc<RedbKv>);

impl Kv for CountingKv {
    fn snapshot(&self) -> gbrain_store::Result<Box<dyn KvRead>> {
        Ok(Box::new(CountRead(self.0.snapshot()?)))
    }
    fn versioned_snapshot(&self) -> gbrain_store::Result<(Box<dyn KvRead + Send>, u64)> {
        let (read, version) = self.0.versioned_snapshot()?;
        Ok((Box::new(CountRead(read)), version))
    }
    fn begin_write(&self) -> gbrain_store::Result<Box<dyn KvWrite>> {
        Ok(Box::new(CountWrite(self.0.begin_write()?)))
    }
    fn begin_write_exclusive(&self) -> gbrain_store::Result<Box<dyn KvWrite>> {
        Ok(Box::new(CountWrite(self.0.begin_write_exclusive()?)))
    }
    fn version(&self) -> gbrain_store::Result<u64> {
        self.0.version()
    }
}

/// The store on a record file whose reads are counted, and the record file itself.
fn open_counting(dir: &TempDir) -> (Store, Arc<RedbKv>) {
    let raw = Arc::new(RedbKv::open_path(&dir.path().join("records.redb")).unwrap());
    let options = OpenOptions {
        keyword_index_builder: false,
        ..OpenOptions::default()
    };
    let kv = CountingKv(Arc::clone(&raw));
    (
        Store::open_kv(Arc::new(kv), Arc::new(SystemEnv), options).unwrap(),
        raw,
    )
}

/// Writes `count` filler link entries straight into the record file, in the layout the follower
/// keeps them in, about as fast as the file takes them: importing a million rows through the
/// store takes minutes in a debug build. The entries sit below every real sort key and name page
/// 100, so no call of the test has any reason to read one.
fn put_filler_entries(raw: &RedbKv, count: u32) {
    let mut n = 0;
    while n < count {
        let end = (n + 100_000).min(count);
        let mut tx = raw.begin_write().unwrap();
        for i in n..end {
            let mut key = b"Mshadow_digest/links/".to_vec();
            key.extend_from_slice(&i.to_be_bytes());
            let mut value = vec![(i % 251) as u8; 32];
            value.extend_from_slice(&0u64.to_be_bytes());
            value.extend_from_slice(
                format!(
                    r#"{{"from_page_id":"100","id":"{}","link_type":"filler_{i}","to_page_id":"101"}}"#,
                    1_000 + i
                )
                .as_bytes(),
            );
            tx.put(&key, &value).unwrap();
        }
        tx.commit().unwrap();
        n = end;
    }
}

/// The records read while `call` ran, the seconds it took, and what it returned.
fn reads_and_seconds<T>(call: impl FnOnce() -> T) -> (u64, f64, T) {
    let before = READS.load(Ordering::SeqCst);
    let started = std::time::Instant::now();
    let out = call();
    (
        READS.load(Ordering::SeqCst) - before,
        started.elapsed().as_secs_f64(),
        out,
    )
}

/// Link entries of the store the cost tests build: a million dependents of the pages.
const MILLION: u32 = 1_000_000;
/// What one delete or one clash may read. Its own entries are a handful; a scan reads a million.
const READ_BUDGET: u64 = 1_000;
/// The seconds one delete or clash may take on the million-entry store, warm. A keyed delete takes
/// milliseconds; the scan takes seconds even in a release build.
const SECONDS_BUDGET: f64 = 1.0;

/// One page delete, and one unique-key clash, over a million dependent entries touch only their
/// own entries. The reads are counted at the record file, so a scan of the relation cannot hide.
#[test]
fn a_delete_and_a_clash_on_a_million_entries_read_only_their_own() {
    let _one = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
    let dir = TempDir::new("follow-apply-million");
    let (s, raw) = open_counting(&dir);
    let s = fill_with_links(s, 0);
    put_filler_entries(&raw, MILLION);
    // Link 31 becomes a `founded` link, the type link 32 already holds: 32 is displaced.
    let (clash_reads, clash_seconds, clash) = reads_and_seconds(|| {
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
    assert_eq!((clash.upserted, clash.displaced), (1, 1));
    // Page 7 goes with link 31, the one link of it left.
    let (delete_reads, delete_seconds, delete) = reads_and_seconds(|| delete_page_7(&s));
    assert_eq!(delete.deleted, 1);
    let links = s.relation_digest(SEED, "links", None, None).unwrap();
    assert_eq!(links.rows, u64::from(MILLION));
    println!(
        "entries={MILLION} clash_reads={clash_reads} clash_seconds={clash_seconds:.3} delete_reads={delete_reads} delete_seconds={delete_seconds:.3}"
    );
    assert!(
        delete_reads < READ_BUDGET,
        "one page delete read {delete_reads} records over {MILLION} dependent entries"
    );
    assert!(
        clash_reads < READ_BUDGET,
        "one unique-key clash read {clash_reads} records over {MILLION} entries"
    );
    assert!(
        delete_seconds < SECONDS_BUDGET && clash_seconds < SECONDS_BUDGET,
        "a delete took {delete_seconds:.3} s and a clash {clash_seconds:.3} s over {MILLION} entries"
    );
}

/// Links from the one page a hub-delete test deletes: dependents the page names itself.
const HUB: u32 = 20_000;
/// Each of the hub's links has a link type this long, so the decoded identity of one is about as
/// big. A delete that keeps each doomed link's identity until the read ends holds 40 MB of them.
const HUB_TYPE_BYTES: usize = 2_000;
/// What the read that finds a hub's links may grow the heap by, indexed or scanning: their sort
/// keys, a couple of megabytes.
const HUB_BUDGET: usize = 8 * 1024 * 1024;

/// The digest entries of the links.
const LINK_ENTRY_PREFIX: &[u8] = b"Mshadow_digest/links/";
/// What the delete first reads of the links' entries: the key index records of the page's links, or
/// all the entries when there is no index.
const LINK_FINDS: [&[u8]; 2] = [b"Mshadow_ref/links/", LINK_ENTRY_PREFIX];
/// The live heap when that read began; `usize::MAX` before it.
static FIND_BASE: AtomicUsize = AtomicUsize::new(usize::MAX);
/// The most the heap had grown when the first link entry was deleted; `usize::MAX` before that.
static FIRST_LINK_DELETE_PEAK: AtomicUsize = AtomicUsize::new(usize::MAX);

/// Page 7 with `HUB` links of its own (and pages 9, 100 and 101), then page 7 deleted: how far the
/// heap grew while the delete found its links, from its first read of their entries to its first
/// delete of one. With `indexed`
/// false the key index marker is removed first, so the delete reads the relation.
fn hub_delete_growth(indexed: bool) -> usize {
    let dir = TempDir::new("follow-apply-hub");
    let (s, raw) = open_counting(&dir);
    let s = fill_with_links(s, 0);
    let mut next = 0;
    while next < HUB {
        let end = (next + 5_000).min(HUB);
        let rows = (next..end)
            .map(|i| {
                let kind = format!("{i:0>width$}", width = HUB_TYPE_BYTES);
                link_row(&(2_000 + i).to_string(), "7", "9", &kind)
            })
            .collect();
        s.import_relation_with_digests(
            SEED,
            "links",
            rows,
            &(next..end).map(digest).collect::<Vec<_>>(),
        )
        .unwrap();
        next = end;
    }
    if !indexed {
        let mut tx = raw.begin_write().unwrap();
        tx.delete(b"Mshadow_index").unwrap();
        tx.commit().unwrap();
    }
    FIRST_LINK_DELETE_PEAK.store(usize::MAX, Ordering::SeqCst);
    FIND_BASE.store(usize::MAX, Ordering::SeqCst);
    let (_growth, result) = heap_growth(|| delete_page_7(&s));
    assert_eq!(result.deleted, 1);
    // Every link of the page went with its entry, the two real ones and the hub's.
    let links = s.relation_digest(SEED, "links", None, None).unwrap();
    assert_eq!(links.rows, 0);
    let at_first = FIRST_LINK_DELETE_PEAK.load(Ordering::SeqCst);
    let base = FIND_BASE.load(Ordering::SeqCst);
    assert_ne!(at_first, usize::MAX, "no link entry was deleted");
    assert_ne!(base, usize::MAX, "the links' entries were never read");
    at_first.saturating_sub(base)
}

#[test]
fn deleting_a_hub_page_keeps_no_decoded_entry_per_dependent_with_the_index() {
    let _one = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
    let growth = hub_delete_growth(true);
    assert!(
        growth < HUB_BUDGET,
        "finding the {HUB} links of a page grew the heap by {growth} bytes"
    );
}

#[test]
fn deleting_a_hub_page_keeps_no_decoded_entry_per_dependent_without_the_index() {
    let _one = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
    let growth = hub_delete_growth(false);
    assert!(
        growth < HUB_BUDGET,
        "finding the {HUB} links of a page grew the heap by {growth} bytes with no index"
    );
}

/// Takes of one page, each cited once, and one take of another page with its citation.
const TAKES: u32 = 60;
/// What one delete of all the takes of a page may read: a few records per take. Reading the
/// citations of the page once per take would read `TAKES * TAKES` (about 4,000).
const TAKES_READ_BUDGET: u64 = 16 * TAKES as u64;

fn take_row(id: u32, page: &str, row_num: u32) -> SeedRow {
    row(&[
        ("id", &id.to_string()),
        ("page_id", page),
        ("row_num", &row_num.to_string()),
        ("claim", "Widgets win"),
        ("kind", "bet"),
        ("holder", "people/alice-example"),
        ("weight", "0.8"),
        ("since_date", "2026-01"),
        ("active", "t"),
        ("created_at", "2026-01-05 00:00:00+00"),
        ("updated_at", "2026-01-06 00:00:00+00"),
    ])
}

fn citation_row(page: &str, row_num: u32) -> SeedRow {
    row(&[
        ("synthesis_page_id", "9"),
        ("take_page_id", page),
        ("take_row_num", &row_num.to_string()),
        ("citation_index", "1"),
        ("created_at", "2026-05-06 07:08:09.5+00"),
    ])
}

#[test]
fn deleting_many_takes_of_one_page_reads_the_citations_of_the_page_once() {
    let _one = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
    let dir = TempDir::new("follow-apply-takes");
    let (s, _raw) = open_counting(&dir);
    let s = fill_with_links(s, 0);
    // Takes 1 to TAKES of page 7, and take 1 of page 9, each with one citation.
    let mut takes: Vec<SeedRow> = (1..=TAKES).map(|n| take_row(5_000 + n, "7", n)).collect();
    let mut cites: Vec<SeedRow> = (1..=TAKES).map(|n| citation_row("7", n)).collect();
    takes.push(take_row(6_000, "9", 1));
    cites.push(citation_row("9", 1));
    let take_sorts: Vec<DigestInput> = (0..=TAKES).map(digest).collect();
    let cite_sorts: Vec<DigestInput> = (0..=TAKES).map(|n| digest(10_000 + n)).collect();
    s.import_relation_with_digests(SEED, "takes", takes, &take_sorts)
        .unwrap();
    s.import_relation_with_digests(SEED, "synthesis_evidence", cites, &cite_sorts)
        .unwrap();
    let keys: Vec<KeyInput> = (1..=TAKES)
        .map(|n| KeyInput {
            sort: sort_of(n - 1),
            key: [("id".to_owned(), (5_000 + n).to_string())].into(),
        })
        .collect();
    let (reads, _seconds, result) = reads_and_seconds(|| {
        s.replace_relation_rows(SEED, "takes", 1, &keys, &[], &[])
            .unwrap()
    });
    assert_eq!(result.deleted, u64::from(TAKES));
    // The take of page 9 and its citation stayed; every citation of the deleted takes went.
    assert_eq!(
        s.relation_digest(SEED, "takes", None, None).unwrap().rows,
        1
    );
    assert_eq!(
        s.relation_digest(SEED, "synthesis_evidence", None, None)
            .unwrap()
            .rows,
        1
    );
    assert!(
        reads < TAKES_READ_BUDGET,
        "deleting {TAKES} takes of one page read {reads} records"
    );
}
