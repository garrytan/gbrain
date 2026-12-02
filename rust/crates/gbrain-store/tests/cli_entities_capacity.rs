//! `readTextMentionPages` projects each page it finds as it scans (slug, source, title, type, the two frontmatter keys its callers read,
//! and date) and never keeps a page body or the rest of the frontmatter, and it refuses a read whose rows pass 16 MiB in all. This binary
//! counts heap bytes with a global allocator and reads pages with large bodies and large frontmatter, by key lookup and by the scan of
//! a listed source (a long slug list): the peak a read adds must stay far below the pages' total size, which a read that kept every
//! full page record before projecting it would add in whole.

mod common;

use common::{TempDir, open};
use gbrain_store::facts::PrivacyPolicy;
use gbrain_store::pages::{PageInput, PutPageOptions};
use serde_json::json;
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};
struct Counting;
static CURRENT: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let now = CURRENT.fetch_add(layout.size(), Ordering::SeqCst) + layout.size();
        PEAK.fetch_max(now, Ordering::SeqCst);
        unsafe { System.alloc(layout) }
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        CURRENT.fetch_sub(layout.size(), Ordering::SeqCst);
        unsafe { System.dealloc(ptr, layout) }
    }
    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        if new_size >= layout.size() {
            let now = CURRENT.fetch_add(new_size - layout.size(), Ordering::SeqCst) + new_size
                - layout.size();
            PEAK.fetch_max(now, Ordering::SeqCst);
        } else {
            CURRENT.fetch_sub(layout.size() - new_size, Ordering::SeqCst);
        }
        unsafe { System.realloc(ptr, layout, new_size) }
    }
}

#[global_allocator]
static ALLOC: Counting = Counting;

/// The counting allocator is process-wide, so the tests of this file run one at a time: another test's allocations are not this read's.
static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());

const PAGES: usize = 100;
const BODY: usize = 128 * 1024;
/// What a read may add on top of what was live before it: a few pages' worth, not the 12 MB of bodies.
const BUDGET: usize = 4 * 1024 * 1024;

/// The peak heap bytes `f` adds to what was live when it started.
fn peak_added<T>(f: impl FnOnce() -> T) -> (T, usize) {
    let before = CURRENT.load(Ordering::SeqCst);
    PEAK.store(before, Ordering::SeqCst);
    let out = f();
    (out, PEAK.load(Ordering::SeqCst).saturating_sub(before))
}

#[test]
fn a_text_mention_read_keeps_no_page_body() {
    let _one = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
    let dir = TempDir::new("text-mention-capacity");
    let store = open(&dir);
    let body = "x".repeat(BODY);
    let slugs: Vec<String> = (0..PAGES).map(|n| format!("notes/cap-{n:03}")).collect();
    for slug in &slugs {
        let input: PageInput = serde_json::from_value(
            json!({"type": "note", "title": slug, "compiled_truth": body,
                "frontmatter": {"account": "alice-example", "filler": body, "other": {"nested": body}}}),
        )
        .unwrap();
        store
            .put_page(slug, &input, &PutPageOptions::default())
            .unwrap();
    }
    let sources = vec!["default".to_string()];

    // A short list is one key lookup for each pair.
    let (rows, added) = peak_added(|| {
        store
            .read_text_mention_pages(&sources, &slugs, None)
            .unwrap()
    });
    assert_eq!(rows.len(), PAGES);
    // Only the frontmatter keys a caller reads are kept.
    assert!(
        rows.iter()
            .all(|r| r.frontmatter.len() == 1 && r.frontmatter["account"] == "alice-example")
    );
    assert!(
        added < BUDGET,
        "the lookup read added {added} bytes at its peak over {PAGES} bodies of {BODY} bytes (budget {BUDGET})"
    );

    // A long list scans the listed source.
    let mut many = slugs.clone();
    many.extend((0..5000).map(|n| format!("notes/absent-{n}")));
    let (rows, added) = peak_added(|| {
        store
            .read_text_mention_pages(&sources, &many, None)
            .unwrap()
    });
    assert_eq!(rows.len(), PAGES);
    assert!(
        added < BUDGET,
        "the scan read added {added} bytes at its peak over {PAGES} bodies of {BODY} bytes (budget {BUDGET})"
    );
}

/// A read whose rows pass 16 MiB in all is refused with `probe_too_large` before it holds more than that, whatever the pages' bodies hold.
#[test]
fn a_text_mention_read_whose_rows_pass_sixteen_mebibytes_is_refused() {
    let _one = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
    let dir = TempDir::new("text-mention-total");
    let store = open(&dir);
    let title = "t".repeat(1024 * 1024);
    let slugs: Vec<String> = (0..24).map(|n| format!("notes/big-{n:02}")).collect();
    for slug in &slugs {
        let input: PageInput = serde_json::from_value(
            json!({"type": "note", "title": title, "compiled_truth": "short", "frontmatter": {}}),
        )
        .unwrap();
        store
            .put_page(slug, &input, &PutPageOptions::default())
            .unwrap();
    }
    let sources = vec!["default".to_string()];
    let (outcome, added) = peak_added(|| store.read_text_mention_pages(&sources, &slugs, None));
    let error = outcome.expect_err("24 MiB of titles must be refused");
    assert_eq!(error.code, "probe_too_large", "{error}");
    assert!(
        added < 20 * 1024 * 1024,
        "the refused read held {added} bytes at its peak"
    );
    // A list that stays under the total is read whole.
    let (rows, _) = peak_added(|| {
        store
            .read_text_mention_pages(&sources, &slugs[..8], None)
            .unwrap()
    });
    assert_eq!(rows.len(), 8);
}

/// A page the policy hides adds no byte to the bound: 15 readable pages of 1 MiB plus a guessed slug read the same (15 rows) whether the
/// slug holds no page or a private page of 2 MiB, and a read with no policy still counts the private page and refuses.
#[test]
fn a_hidden_page_adds_no_byte_to_the_text_mention_bound() {
    let _one = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
    let dir = TempDir::new("text-mention-hidden");
    let store = open(&dir);
    let put = |slug: &str, title: String, frontmatter: serde_json::Value| {
        let input: PageInput = serde_json::from_value(
            json!({"type": "note", "title": title, "compiled_truth": "short", "frontmatter": frontmatter}),
        )
        .unwrap();
        store
            .put_page(slug, &input, &PutPageOptions::default())
            .unwrap();
    };
    let mut slugs: Vec<String> = (0..15).map(|n| format!("notes/open-{n:02}")).collect();
    for slug in &slugs {
        put(slug, "o".repeat(1024 * 1024), json!({}));
    }
    slugs.push("notes/guess".into());
    let sources = vec!["default".to_string()];
    let world = PrivacyPolicy {
        honor_aliases: true,
        entity_privacy: true,
        ..Default::default()
    };
    let absent = store
        .read_text_mention_pages(&sources, &slugs, Some(&world))
        .unwrap()
        .len();
    put(
        "notes/guess",
        "p".repeat(2 * 1024 * 1024),
        json!({"visibility": "private"}),
    );
    let hidden = store
        .read_text_mention_pages(&sources, &slugs, Some(&world))
        .unwrap()
        .len();
    assert_eq!((absent, hidden), (15, 15));
    let local = store.read_text_mention_pages(&sources, &slugs, None);
    assert_eq!(
        local.expect_err("17 MiB with no policy").code,
        "probe_too_large"
    );
}
