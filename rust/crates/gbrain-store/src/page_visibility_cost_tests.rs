//! COST-2: what `readAnyPageHiddenFromCaller` reads on a source with many pages. The brain is copies of one stored page
//! record (a 2 KB compiled truth and a timeline, with quotes and newlines to unescape) in a map that counts the entries
//! and value bytes its scans hand out. Timings print with `--nocapture`; the counts are asserted: the read stops after
//! `ANY_HIDDEN_MAX_PAGES + 1` page rows (one paged scan's worth more at most), whatever the source's size.

use super::{ANY_HIDDEN_MAX_PAGES, ANY_HIDDEN_SCAN_PAGE, any_page_hidden};
use crate::facts::{PrivacyPolicy, page_hidden};
use crate::keys;
use crate::kv::KvRead;
use crate::kv::counting::Counting;
use crate::link_slug_reads::source_pages;
use crate::pages::{PageInput, PageRecord, PutPageOptions};
use crate::test_support::store;
use serde_json::{Value, json};
use std::time::Instant;

fn read_policy() -> PrivacyPolicy {
    PrivacyPolicy {
        honor_aliases: true,
        entity_privacy: true,
        ..Default::default()
    }
}

fn body() -> (String, String) {
    let line = "Alice said \"ship the ledger\" on Tuesday; the notes follow.\n";
    let truth = line.repeat(2048 / line.len() + 1);
    let timeline = "- **2025-06-18** | meetings/standup — \"ledger\" review\n".repeat(8);
    (truth, timeline)
}

/// A `default` source of `n` world pages (copies of one stored record, ids and slugs renumbered); the pages at the
/// indexes in `private` carry `visibility: private`. Counters start at zero.
fn brain(n: usize, private: &[usize]) -> Counting {
    let s = store();
    let (compiled_truth, timeline) = body();
    let input: PageInput = serde_json::from_value(json!({
        "type": "note", "title": "Template", "compiled_truth": compiled_truth, "timeline": timeline, "frontmatter": {}
    }))
    .unwrap();
    let opts: PutPageOptions = serde_json::from_value(json!({"sourceId": "default"})).unwrap();
    s.put_page("notes/template", &input, &opts).unwrap();
    let mut copy = Counting::default();
    s.read()
        .unwrap()
        .scan(&[0], &[0xff, 0xff], false, &mut |k, v| {
            copy.entries.insert(k.to_vec(), v.to_vec());
            true
        })
        .unwrap();
    let template: Value = serde_json::from_slice(
        &copy
            .entries
            .remove(&keys::page("default", "notes/template"))
            .unwrap(),
    )
    .unwrap();
    for i in 0..n {
        let slug = format!("notes/p{i:06}");
        let mut record = template.clone();
        record["slug"] = json!(slug);
        record["id"] = json!(1_000 + i as u64);
        if private.contains(&i) {
            record["frontmatter"] = json!({"visibility": "private"});
        }
        copy.entries.insert(
            keys::page("default", &slug),
            serde_json::to_vec(&record).unwrap(),
        );
    }
    copy.delivered.set(0);
    copy.delivered_bytes.set(0);
    copy.gets.set(0);
    copy
}

/// The page records of `default` in the map: (count, value bytes, body bytes).
fn page_bytes(kv: &Counting) -> (usize, usize, usize) {
    let mut prefix = keys::text(keys::PAGE, &["default"]);
    prefix.push(0);
    let pages: Vec<&Vec<u8>> = kv
        .entries
        .iter()
        .filter(|(k, _)| k.starts_with(&prefix))
        .map(|(_, v)| v)
        .collect();
    let body: usize = pages
        .iter()
        .map(|v| {
            let r: PageRecord = serde_json::from_slice(v).unwrap();
            r.compiled_truth.as_deref().map_or(0, str::len)
                + r.timeline.as_deref().map_or(0, str::len)
        })
        .sum();
    (pages.len(), pages.iter().map(|v| v.len()).sum(), body)
}

/// The read before COST-2: every page record of the source decoded whole into a sorted Vec, then judged.
fn any_hidden_whole_decode(read: &dyn KvRead, policy: &PrivacyPolicy) -> bool {
    source_pages(read, "default")
        .unwrap()
        .iter()
        .any(|p| page_hidden(read, p, policy).unwrap())
}

/// The page rows a capped walk may be handed: the cap, the row past it, and the rest of that paged scan, plus the few
/// source and mark records the owner-only read scans.
const WALK_MAX: usize =
    (ANY_HIDDEN_MAX_PAGES + 1).div_ceil(ANY_HIDDEN_SCAN_PAGE) * ANY_HIDDEN_SCAN_PAGE + 16;

#[test]
fn with_no_hidden_page_the_read_is_bounded_whatever_the_source_size() {
    let policy = read_policy();
    let mut rows = Vec::new();
    for n in [2_000usize, 10_000] {
        let kv = brain(n, &[]);
        let (pages, bytes, body) = page_bytes(&kv);
        assert_eq!(pages, n);
        let started = Instant::now();
        // More page rows than the cap: true (the caller runs its full check), read no further.
        assert!(any_page_hidden(&kv, "default", &policy).unwrap());
        let capped = started.elapsed();
        let (delivered, delivered_bytes) = (kv.delivered.get(), kv.delivered_bytes.get());
        assert!(delivered <= WALK_MAX, "delivered {delivered} for {n} pages");
        let started = Instant::now();
        assert!(!any_hidden_whole_decode(&kv, &policy));
        let whole = started.elapsed();
        rows.push((n, bytes, body, delivered, delivered_bytes, capped, whole));
    }
    for (n, bytes, body, delivered, delivered_bytes, capped, whole) in &rows {
        eprintln!(
            "COST-2 pages={n} source_record_bytes={bytes} (body {body}) capped: records={delivered} bytes={delivered_bytes} time={capped:?} | whole-source decode time={whole:?}"
        );
    }
    // Bounded: five times the pages, the same records and bytes read.
    assert_eq!((rows[0].3, rows[0].4), (rows[1].3, rows[1].4));
}

#[test]
fn at_the_cap_every_row_is_judged_and_one_more_row_answers_true() {
    let policy = read_policy();
    let kv = brain(ANY_HIDDEN_MAX_PAGES, &[]);
    assert!(!any_page_hidden(&kv, "default", &policy).unwrap());
    assert!(kv.delivered.get() >= ANY_HIDDEN_MAX_PAGES && kv.delivered.get() <= WALK_MAX);
    assert!(
        any_page_hidden(
            &brain(ANY_HIDDEN_MAX_PAGES, &[ANY_HIDDEN_MAX_PAGES - 1]),
            "default",
            &policy
        )
        .unwrap()
    );
    assert!(any_page_hidden(&brain(ANY_HIDDEN_MAX_PAGES + 1, &[]), "default", &policy).unwrap());
    // The member-access part alone passes a private page.
    assert!(
        !any_page_hidden(
            &brain(ANY_HIDDEN_MAX_PAGES, &[3]),
            "default",
            &PrivacyPolicy::default()
        )
        .unwrap()
    );
}

#[test]
fn the_walk_stops_at_the_first_hidden_page_in_key_order() {
    let kv = brain(500, &[0]);
    assert!(any_page_hidden(&kv, "default", &read_policy()).unwrap());
    assert!(
        kv.delivered.get() <= ANY_HIDDEN_SCAN_PAGE + 16,
        "delivered {}",
        kv.delivered.get()
    );
    assert!(!any_page_hidden(&brain(500, &[]), "default", &read_policy()).unwrap());
}
