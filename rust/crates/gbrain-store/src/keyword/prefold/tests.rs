//! Tests of the rolling pre-fold (`prefold.rs`): every commit answers as a store that folds every
//! write, before and after a reopen and a killed process; edits, deletes, purges, a rebuild and a
//! failed write of partly pre-folded documents; the budget on every step; statements of an
//! explicit transaction, which stage and step as writes of their own do; and no pre-fold on a
//! store with concurrent writers.

use std::io::{BufRead, Write};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use serde_json::json;

use super::super::index::tests::{assert_fresh, indexed, opts, same, text};
use super::super::pending::{
    FOLD_AT, FOLD_AT_OVERRIDE, RESUME_SCANS, SW_PENDING_LIMIT, pending_count,
};
use super::{MIN_VISITS, PREFOLD_BUDGET, PREFOLD_SLICES, SLICES_OVERRIDE, STEPS, Spent};
use crate::env::{Env, uuid_from_bytes};
use crate::error::STORE_IO;
use crate::keys;
use crate::kv::{Kv, scan_prefix};
use crate::page_ops::PurgeOptions;
use crate::pages::{PageInput, PutPageOptions};
use crate::test_support::{FaultOp, FaultyKv, mem_kv, occ_store};
use crate::{OpenOptions, Store};

/// A clock that moves 1 µs per reading and counted identifiers, so two stores given the same
/// writes hold the same records and answer with the same bytes.
struct Fixed(AtomicU64, AtomicU64);

impl Env for Fixed {
    fn now_micros(&self) -> i64 {
        1_767_225_600_000_000 + self.1.fetch_add(1, Ordering::Relaxed) as i64
    }
    fn new_uuid(&self) -> String {
        let n = self.0.fetch_add(1, Ordering::Relaxed);
        let mut b = [0u8; 16];
        b[8..].copy_from_slice(&n.to_be_bytes());
        uuid_from_bytes(b)
    }
}

/// A brain on `kv` whose identifiers start at `from`.
fn open(kv: &Arc<dyn Kv>, from: u64) -> Store {
    let options = OpenOptions {
        keyword_index_builder: false,
        ..OpenOptions::default()
    };
    Store::open_kv(
        kv.clone(),
        Arc::new(Fixed(AtomicU64::new(from), AtomicU64::new(from))),
        options,
    )
    .unwrap()
}

fn with_fold_at<T>(n: i64, f: impl FnOnce() -> T) -> T {
    FOLD_AT_OVERRIDE.with(|c| c.set(Some(n)));
    let out = f();
    FOLD_AT_OVERRIDE.with(|c| c.set(None));
    out
}

const VOCABULARY: u64 = 5_000;

fn word(v: u64) -> String {
    let mut v = v % VOCABULARY;
    let mut out = String::from("w");
    for _ in 0..4 {
        out.push(char::from(b'a' + (v % 26) as u8));
        v /= 26;
    }
    out
}

/// `n` words picked by `seed`: wide enough that one step cannot pre-fold a whole page.
fn words(seed: u64, n: usize) -> String {
    let mut x = seed.wrapping_add(0x9e37_79b9_7f4a_7c15);
    let mut out = Vec::with_capacity(n);
    for _ in 0..n {
        x = x
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        out.push(word(x >> 33));
    }
    out.join(" ")
}

fn page(store: &Store, slug: &str, body: &str) {
    let input: PageInput = serde_json::from_value(json!({
        "type": "note", "title": format!("Title {slug}"), "compiled_truth": body,
    }))
    .unwrap();
    store
        .put_page(slug, &input, &PutPageOptions::default())
        .unwrap();
}

/// Single-word, two-word and phrase queries over the vocabulary.
fn queries() -> Vec<String> {
    let mut out: Vec<String> = (0..12).map(|i| word(i * (VOCABULARY / 12) + 7)).collect();
    for i in 0..4 {
        out.push(format!("{} {}", word(i * 911 + 3), word(i * 577 + 11)));
    }
    out.push(words(3, 2));
    out
}

/// Every keyword answer for `queries()`, as text. On `checked`, each answer is also the scan's.
fn answers(store: &Store, checked: bool) -> String {
    let mut out = String::new();
    for q in queries() {
        for o in [
            json!({}),
            json!({ "phrase": true }),
            json!({ "limit": 3.0 }),
        ] {
            let o = opts(o);
            let pages = || store.search_keyword_pages(&q, &o);
            let chunks = || store.search_keyword_chunks(&q, &o);
            let count = || store.count_keyword_pages(&q, &o);
            if checked {
                same(&format!("pages {q}"), pages);
                same(&format!("chunks {q}"), chunks);
                same(&format!("count {q}"), count);
            }
            out.push_str(&text(pages()));
            out.push_str(&text(chunks()));
            out.push_str(&text(count()));
        }
        let terms: Vec<String> = q.split_whitespace().map(str::to_owned).collect();
        out.push_str(&text(store.keyword_rare_term_pages(&terms, 5.0)));
    }
    out
}

fn assert_verified(store: &Store) {
    let report = store.keyword_index_verify(None).unwrap();
    assert!(report.ok, "verify: {report:?}");
}

fn steps() -> Vec<Spent> {
    STEPS.with(|s| s.borrow().clone())
}

fn clear_steps() {
    STEPS.with(|s| s.borrow_mut().clear());
}

/// Runs `f` with `n` slices in place of `PREFOLD_SLICES` (1: a step may walk every entry, so a
/// short workload retires documents and reaches the budget), then restores the count before it.
fn with_slices<T>(n: usize, f: impl FnOnce() -> T) -> T {
    let outer = SLICES_OVERRIDE.with(|s| s.replace(Some(n)));
    let out = f();
    SLICES_OVERRIDE.with(|s| s.set(outer));
    out
}

/// The postings every pending record holds (the entries a step walks).
fn pending_entries(store: &Store) -> usize {
    let read = store.read().unwrap();
    let mut n = 0;
    for kind in [keys::KW_CHUNK_PENDING, keys::KW_PAGE_PENDING] {
        scan_prefix(&*read, &[keys::TRIGRAM, kind], false, &mut |_, v| {
            n += super::decode(v).unwrap().len();
            true
        })
        .unwrap();
    }
    n
}

fn pending(store: &Store) -> i64 {
    pending_count(&*store.read().unwrap()).unwrap()
}

/// The posting key the pre-fold's cursor record holds: where the next step starts.
fn cursor(store: &Store) -> Option<Vec<u8>> {
    store
        .read()
        .unwrap()
        .get(&keys::keyword_prefold_cursor())
        .unwrap()
}

/// Writes the cursor record (`None` deletes it) in a write that stages nothing and so runs no
/// step.
fn set_cursor(store: &Store, key: Option<Vec<u8>>) {
    store
        .write(|w| match &key {
            Some(k) => w.put(&keys::keyword_prefold_cursor(), k),
            None => w.delete(&keys::keyword_prefold_cursor()),
        })
        .unwrap();
}

/// The keys of every posting a pending document has (the keys a step wrote early).
fn prefolded_keys(store: &Store) -> usize {
    let read = store.read().unwrap();
    let mut pending = Vec::new();
    for kind in [keys::KW_CHUNK_PENDING, keys::KW_PAGE_PENDING] {
        scan_prefix(&*read, &[keys::TRIGRAM, kind], false, &mut |k, v| {
            pending.push((k.to_vec(), v.to_vec()));
            true
        })
        .unwrap();
    }
    let mut n = 0;
    for (key, value) in pending {
        let (forward, doc) = super::doc_keys(&key).unwrap();
        let listed: std::collections::BTreeSet<(u8, Vec<u8>)> = read
            .get(&forward)
            .unwrap()
            .map(|bytes| super::decode_forward(&bytes).into_iter().collect())
            .unwrap_or_default();
        for p in super::decode(&value).unwrap() {
            let key = super::posting_key(p.kind, &p.term, &doc);
            if !listed.contains(&(p.kind, p.term.clone())) && read.get(&key).unwrap().is_some() {
                n += 1;
            }
        }
    }
    n
}

/// One write of the shared workload: new wide pages, edits that only add words (staged), edits
/// that drop words (written at once), a soft delete and purge, a delete and an A-to-B-to-A edit.
fn workload(store: &Store, i: u64) {
    let slug = |n: u64| format!("notes/p{n}");
    match i {
        45 => {
            store.soft_delete_page(&slug(3), None).unwrap();
            let purged = store
                .purge_deleted_pages(0.0, &PurgeOptions::default())
                .unwrap();
            assert_eq!(purged["count"], json!(1), "{purged}");
        }
        50 => store.delete_page(&slug(5), None).unwrap(),
        // A, then A plus words (staged), then A again (drops the added words).
        52 => page(store, &slug(7), &words(7, 300)),
        53 => page(
            store,
            &slug(7),
            &format!("{} {}", words(7, 300), words(70, 40)),
        ),
        54 => page(store, &slug(7), &words(7, 300)),
        _ if i < 30 => page(store, &slug(i), &words(i, 300)),
        _ if i.is_multiple_of(2) => {
            let n = i % 30;
            page(
                store,
                &slug(n),
                &format!("{} {}", words(n, 300), words(i * 31, 20)),
            );
        }
        _ => page(store, &slug(i % 30), &words(i * 17, 300)),
    }
}

/// Runs `workload` writes `from..to` on `store` with the pre-fold and on `folded` with a fold at
/// every write, checking after each that both answer the same, the pre-folded store's index
/// answers as its scan, and `verify` passes.
fn run_both(store: &Store, folded: &Store, from: u64, to: u64) {
    for i in from..to {
        workload(store, i);
        with_fold_at(1, || workload(folded, i));
        assert_eq!(
            answers(store, i % 5 == 0),
            answers(folded, false),
            "write {i}"
        );
        assert_verified(store);
    }
}

#[test]
fn every_commit_answers_as_a_store_that_folds_every_write_and_after_a_reopen() {
    let kv = mem_kv();
    let store = indexed(open(&kv, 0));
    let folded = indexed(open(&mem_kv(), 0));
    clear_steps();
    let mut partial = false;
    with_slices(1, || {
        for i in 0..60 {
            run_both(&store, &folded, i, i + 1);
            partial |= pending(&store) > 0 && prefolded_keys(&store) > 0;
        }
    });
    assert!(partial, "the workload leaves documents partly pre-folded");
    let all = steps();
    assert!(all.iter().all(|s| s.units <= PREFOLD_BUDGET), "{all:?}");
    assert!(all.iter().any(|s| s.retired > 0), "steps retire documents");
    assert!(
        all.iter().any(|s| s.units > PREFOLD_BUDGET - 8),
        "steps spend the budget"
    );
    let at = cursor(&store);
    assert!(at.is_some() || pending(&store) == 0);

    // A reopen starts with an empty hint, keeps the cursor record and answers the same.
    let before = pending(&store);
    drop(store);
    let store = open(&kv, 1 << 32);
    assert_eq!(cursor(&store), at);
    assert_eq!(store.prefold.cached(), 0);
    assert_eq!(pending(&store), before);
    assert_eq!(answers(&store, true), answers(&folded, false));
    run_both(&store, &folded, 60, 75);
    assert_fresh(&store);
}

/// A step visits about `1/PREFOLD_SLICES` of the pending entries (at least `MIN_VISITS`), so a
/// commit's posting puts cover a thin key range; within about `PREFOLD_SLICES` writes the walk
/// passes every entry and the staged documents retire.
#[test]
fn a_step_visits_a_slice_of_the_pending_entries_and_a_pass_retires_documents() {
    let store = indexed(open(&mem_kv(), 0));
    let folded = indexed(open(&mem_kv(), 0));
    for i in 0..20u64 {
        page(&store, &format!("notes/s{i}"), &words(i, 300));
        with_fold_at(1, || page(&folded, &format!("notes/s{i}"), &words(i, 300)));
    }
    let staged = pending_entries(&store);
    assert!(staged > 16 * PREFOLD_SLICES, "{staged}");
    clear_steps();
    let mut retired = false;
    for j in 0..(2 * PREFOLD_SLICES as u64) {
        // A new page adds a few dozen entries at most before its write's step runs.
        let cap = (pending_entries(&store) + 64)
            .div_ceil(PREFOLD_SLICES)
            .max(MIN_VISITS);
        clear_steps();
        page(&store, &format!("notes/q{j}"), &words(5_000 + j, 2));
        with_fold_at(1, || {
            page(&folded, &format!("notes/q{j}"), &words(5_000 + j, 2))
        });
        let all = steps();
        assert!(
            all.iter()
                .all(|s| s.visits <= cap && s.units <= PREFOLD_BUDGET),
            "{cap} {all:?}"
        );
        retired |= all.iter().any(|s| s.retired > 0);
        if pending_entries(&store) < staged / 2 {
            break;
        }
    }
    assert!(retired, "a pass retires documents");
    assert!(pending_entries(&store) < staged / 2, "{staged}");
    assert_eq!(answers(&store, true), answers(&folded, false));
    assert_verified(&store);
    assert_fresh(&store);
}

/// A process that opens the brain for one save and exits (each CLI command) goes on from where
/// the last process's step left the walk: within about two passes the staged documents retire,
/// as they do on a store that stays open.
#[test]
fn a_store_reopened_for_every_save_goes_on_where_the_last_step_left_the_walk() {
    let kv = mem_kv();
    let folded = indexed(open(&mem_kv(), 0));
    drop(indexed(open(&kv, 0)));
    for i in 0..20u64 {
        page(
            &open(&kv, (i + 1) << 32),
            &format!("notes/s{i}"),
            &words(i, 300),
        );
        with_fold_at(1, || page(&folded, &format!("notes/s{i}"), &words(i, 300)));
    }
    let staged = pending_entries(&open(&kv, 99 << 32));
    assert!(staged > 16 * PREFOLD_SLICES, "{staged}");
    let mut retired = false;
    for j in 0..(2 * PREFOLD_SLICES as u64) {
        clear_steps();
        let store = open(&kv, (100 + j) << 32);
        page(&store, &format!("notes/q{j}"), &words(5_000 + j, 2));
        with_fold_at(1, || {
            page(&folded, &format!("notes/q{j}"), &words(5_000 + j, 2))
        });
        retired |= steps().iter().any(|s| s.retired > 0);
        if pending_entries(&store) < staged / 2 {
            break;
        }
    }
    let store = open(&kv, 1 << 40);
    assert!(
        pending_entries(&store) < staged / 2,
        "after {} reopened saves {} of {staged} entries are still pending (retired any: {retired})",
        2 * PREFOLD_SLICES,
        pending_entries(&store)
    );
    assert_eq!(answers(&store, true), answers(&folded, false));
    assert_verified(&store);
    assert_fresh(&store);
}

/// A pending record whose retirement costs more than the whole budget (a forward record over
/// 1 MB, which a store with concurrent writers stages without the one-writer width check): the
/// step that finds it complete retires it alone, and the walk then goes on with the other
/// documents. Before, every step reserved its whole cost, so no step put a posting again.
#[test]
fn a_retirement_that_costs_more_than_the_budget_runs_alone() {
    let store = indexed(open(&mem_kv(), 0));
    with_fold_at(1, || page(&store, "notes/huge", "seed words"));
    let (forward, id) = {
        let read = store.read().unwrap();
        let mut found = Vec::new();
        scan_prefix(
            &*read,
            &[keys::TRIGRAM, keys::KW_PAGE_FORWARD],
            false,
            &mut |k, v| {
                found.push((k.to_vec(), v.to_vec()));
                true
            },
        )
        .unwrap();
        assert_eq!(found.len(), 1, "setup: one page");
        let id = u64::from_be_bytes(found[0].0[2..10].try_into().unwrap());
        (found[0].1.clone(), id)
    };
    for i in 0..4u64 {
        page(&store, &format!("notes/s{i}"), &words(i, 300));
    }
    // The page's own postings, then 520 terms of 2,000 bytes: its retirement puts a forward
    // record of about 1 MB.
    let read = store.read().unwrap();
    let mut postings: Vec<super::Posting> = super::decode_forward(&forward)
        .into_iter()
        .map(|(kind, term)| {
            let value = read
                .get(&super::posting_key(kind, &term, &id.to_be_bytes()))
                .unwrap()
                .unwrap();
            super::Posting { kind, term, value }
        })
        .collect();
    drop(read);
    for i in 0..520u32 {
        let mut term = format!("z{i:06}").into_bytes();
        term.resize(2_000, b'z');
        postings.push(super::Posting {
            kind: keys::KW_PAGE_POSTING,
            term,
            value: vec![0, 1],
        });
    }
    let cost = super::forward_put_cost(super::encode_forward(&postings).len()) + super::DROP_COST;
    assert!(cost > PREFOLD_BUDGET, "setup: the retirement costs {cost}");
    let huge = keys::page_pending(id);
    store
        .write(|w| {
            w.put(&huge, &super::super::pending::encode(&postings))?;
            w.add_i64(&keys::keyword_pending_count(), 1)?;
            Ok(())
        })
        .unwrap();
    let staged = pending(&store);
    assert!(staged > 1, "setup: {staged} pending");
    let steps_until_empty = || {
        with_slices(1, || {
            for _ in 0..64 {
                if pending(&store) == 0 {
                    break;
                }
                step_alone(&store);
            }
        })
    };
    steps_until_empty();
    // A page staged after the wide record waited: the walk still puts its keys.
    page(&store, "notes/late", &words(9, 300));
    steps_until_empty();
    let read = store.read().unwrap();
    assert!(
        read.get(&huge).unwrap().is_none(),
        "the wide record is still pending ({} of {staged} records pending)",
        pending(&store)
    );
    drop(read);
    assert_eq!(pending(&store), 0, "the other documents did not retire");
    assert_eq!(stale_keys(&store), 0);
}

/// A word of `len` letters picked by `seed`, letters only, so the parser keeps it whole.
fn letters(seed: u64, len: usize) -> String {
    let mut x = seed.wrapping_mul(0x9e37_79b9_7f4a_7c15) | 1;
    (0..len)
        .map(|_| {
            x = x
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            char::from(b'a' + ((x >> 33) % 26) as u8)
        })
        .collect()
}

/// `SW_PENDING_LIMIT` chunks of `n` words of 250 letters on page `slug`, in one write, to `store`
/// and to `folded` (which folds every write); the chunks past the pending limit write at once.
/// Returns the chunks written.
fn long_chunks(store: &Store, folded: &Store, slug: &str, n: u64) -> u64 {
    let written = SW_PENDING_LIMIT as u64;
    let chunks: Vec<crate::chunks::ChunkInput> = (0..written)
        .map(|c| crate::chunks::ChunkInput {
            chunk_index: c as u32,
            chunk_text: (0..n)
                .map(|k| letters(c * 1_000 + k, 250))
                .collect::<Vec<_>>()
                .join(" "),
            modality: Some("text".to_owned()),
            ..crate::chunks::ChunkInput::default()
        })
        .collect();
    let o = crate::chunks::UpsertChunksOptions::default();
    store.upsert_chunks(slug, &chunks, &o).unwrap();
    with_fold_at(1, || folded.upsert_chunks(slug, &chunks, &o).unwrap());
    written
}

/// The pre-fold cache keeps each pending record three times (its bytes, its decoded postings and
/// its sorted posting keys). With the pending limit filled by chunks of very long words, the text
/// it holds stays under 50 MiB: first chunks whose records would be about 52 KB, then chunks whose
/// records are just under the 32 KiB staging limit. Every answer equals a store that folds every
/// write.
#[test]
fn the_pre_fold_cache_stays_under_50_mib_with_the_pending_limit_full_of_very_long_words() {
    const LIMIT_MIB: f64 = 50.0;
    for (shape, n) in [("wide", 200u64), ("near", 120)] {
        let store = indexed(open(&mem_kv(), 0));
        let folded = indexed(open(&mem_kv(), 0));
        let slug = format!("{shape}/p");
        page(&store, &slug, "zebra");
        with_fold_at(1, || page(&folded, &slug, "zebra"));
        let written = with_slices(1 << 20, || long_chunks(&store, &folded, &slug, n));
        let (records, bytes) = pending_bytes(&store);
        let mib = store.prefold.cached_bytes() as f64 / f64::from(1u32 << 20);
        eprintln!(
            "{shape}: {written} chunks written, {records} pending records of {bytes} bytes, \
             {} cached, cache {mib:.1} MiB",
            store.prefold.cached()
        );
        assert!(
            mib < LIMIT_MIB,
            "{shape}: the pre-fold cache holds {mib:.1} MiB for {records} pending records of \
             {bytes} bytes (limit {LIMIT_MIB} MiB)"
        );
        for c in [0, 7, written / 2, written - 1] {
            let w = |k: u64| letters(c * 1_000 + k, 250);
            for (q, phrase) in [
                (w(0), false),
                (w(n - 1), false),
                (format!("{} {}", w(3), w(4)), true),
            ] {
                let o = opts(json!({ "phrase": phrase }));
                let got = text(store.search_keyword_chunks(&q, &o));
                assert!(
                    got.contains(&w(0)[..40]),
                    "{shape}: chunk {c} not found: {got:.200}"
                );
                assert_eq!(
                    got,
                    text(folded.search_keyword_chunks(&q, &o)),
                    "{shape} chunk {c}"
                );
            }
        }
        // Unchecked against the scan: a scan parses every chunk's text again for each query.
        assert_eq!(answers(&store, false), answers(&folded, false), "{shape}");
        assert_eq!(stale_keys(&store), 0, "{shape}");
        assert_verified(&store);
        assert_fresh(&store);
    }
}

#[test]
fn a_rebuild_of_a_partly_pre_folded_index_answers_the_same() {
    let store = indexed(open(&mem_kv(), 0));
    let folded = indexed(open(&mem_kv(), 0));
    run_both(&store, &folded, 0, 12);
    assert!(prefolded_keys(&store) > 0);
    store.keyword_index_rebuild().unwrap();
    while !store.keyword_index_build_step(8).unwrap().unwrap().complete {}
    assert_verified(&store);
    assert_eq!(pending(&store), 0);
    assert_eq!(answers(&store, true), answers(&folded, false));
    run_both(&store, &folded, 12, 20);
    assert_fresh(&store);
}

/// The `p` percentile of `sorted` (ascending) by nearest rank: index `ceil(p * N) - 1`, kept
/// inside `[0, N - 1]`.
fn nearest_rank(sorted: &[f64], p: f64) -> f64 {
    let rank = (p * sorted.len() as f64).ceil() as usize;
    sorted[rank.saturating_sub(1).min(sorted.len() - 1)]
}

/// Whether `bytes` hold `needle`.
fn holds(bytes: &[u8], needle: &[u8]) -> bool {
    bytes.windows(needle.len()).any(|w| w == needle)
}

/// A purge that removes a word the cursor record's posting key holds deletes the record, even in
/// a write that runs no step: no removed text stays in a live record.
#[test]
fn a_purge_leaves_no_purged_word_in_the_cursor_record() {
    let needle: &[u8] = b"quokkasecret";
    let store = indexed(open(&mem_kv(), 0));
    with_fold_at(1, || {
        page(&store, "notes/other", "zebra walrus");
        let input: PageInput = serde_json::from_value(json!({
            "type": "note", "title": "Secret", "compiled_truth": "zebra walrus",
            "timeline": "met quokkasecret at noon",
        }))
        .unwrap();
        store
            .put_page("notes/secret", &input, &PutPageOptions::default())
            .unwrap();
    });
    // Page postings only: a purge rewrites a page's chunks in its own later write.
    let page_keys = |s: &Store| -> Vec<Vec<u8>> {
        posting_keys(s)
            .into_iter()
            .filter(|k| k[1] != keys::KW_CHUNK_POSTING && holds(k, needle))
            .collect()
    };
    let key = page_keys(&store)
        .into_iter()
        .next()
        .expect("setup: a page posting key holds the word");
    set_cursor(&store, Some(key));
    let id = crate::pages::read_page(&*store.read().unwrap(), "default", "notes/secret")
        .unwrap()
        .unwrap()
        .id;
    // A fold threshold no write reaches: the purge stages and folds nothing and runs no step.
    with_fold_at(i64::MAX, || {
        store
            .update_page_body_for_purge("default", id as i64, "zebra walrus", "met at noon", "h")
            .unwrap()
    });
    assert!(
        page_keys(&store).is_empty(),
        "setup: the purge left a page posting of the word"
    );
    let left = cursor(&store);
    assert!(
        !left.as_deref().is_some_and(|k| holds(k, needle)),
        "the cursor record still holds the purged word: {left:?}"
    );
    assert_fresh(&store);
}

/// Edits that keep every word of a document and only move them (a repeated word added, then
/// removed) keep the cursor record: the walk goes on past the edited document, so a document
/// whose keys sort after it still retires, on a store kept open and on one reopened per save.
#[test]
fn edits_that_keep_every_word_do_not_hold_back_the_walk() {
    let letter = |v: usize| char::from(b'a' + (v % 26) as u8);
    // Words of one length, so every key of `a` sorts before every key of `b` in each kind.
    let words_of = |first: char| -> Vec<String> {
        (0..300)
            .map(|m| format!("w{first}{}{}b", letter(m), letter(m / 26)))
            .collect()
    };
    let (a, b) = (words_of('a').join(" "), words_of('z').join(" "));
    let last = words_of('a').pop().unwrap();
    for reopen in [false, true] {
        let kv = mem_kv();
        let kept = indexed(open(&kv, 0));
        let folded = indexed(open(&mem_kv(), 0));
        for (slug, body) in [("notes/a", &a), ("notes/b", &b)] {
            page(&kept, slug, body);
            with_fold_at(1, || page(&folded, slug, body));
        }
        let b_id = crate::pages::read_page(&*kept.read().unwrap(), "default", "notes/b")
            .unwrap()
            .unwrap()
            .id as u64;
        let b_pending = |store: &Store| {
            let read = store.read().unwrap();
            let mut n = 0;
            for kind in [keys::KW_CHUNK_PENDING, keys::KW_PAGE_PENDING] {
                scan_prefix(&*read, &[keys::TRIGRAM, kind], false, &mut |k, _| {
                    let (_, doc) = super::doc_keys(k).unwrap();
                    n += usize::from(doc[..8] == b_id.to_be_bytes());
                    true
                })
                .unwrap();
            }
            n
        };
        assert!(b_pending(&kept) > 0, "setup: b is pending");
        let mut store = kept;
        for j in 0..(2 * PREFOLD_SLICES as u64) {
            if reopen {
                drop(store);
                store = open(&kv, (j + 1) << 32);
            }
            let body = if j % 2 == 0 {
                format!("{a} {last}")
            } else {
                a.clone()
            };
            page(&store, "notes/a", &body);
            with_fold_at(1, || page(&folded, "notes/a", &body));
            if b_pending(&store) == 0 {
                break;
            }
        }
        assert_eq!(
            b_pending(&store),
            0,
            "reopen {reopen}: after {} edits of a, b still has pending records ({} entries pending)",
            2 * PREFOLD_SLICES,
            pending_entries(&store)
        );
        assert_eq!(answers(&store, true), answers(&folded, false));
        assert_eq!(stale_keys(&store), 0);
        assert_verified(&store);
        assert_fresh(&store);
    }
}

/// Edits that replace every word of a pending document hold the walk back no longer: each edit
/// drops the word the cursor record names, and the walk goes on at the next posting key, so a
/// document whose keys sort after the edited one retires within a stated number of saves, on a
/// store kept open and on one reopened per save.
#[test]
fn edits_that_replace_every_word_do_not_hold_back_the_walk() {
    let letter = |v: usize| char::from(b'a' + (v % 26) as u8);
    // Words of one length, so every key of `a` sorts before every key of `b` in each kind.
    let words_of = |first: char, second: char| -> String {
        (0..300)
            .map(|m| format!("w{first}{second}{}{}b", letter(m), letter(m / 26)))
            .collect::<Vec<_>>()
            .join(" ")
    };
    let (v1, v2, b) = (words_of('a', 'a'), words_of('a', 'b'), words_of('z', 'z'));
    // The saves `b` may wait: two passes of the walk's slices.
    let saves = 2 * PREFOLD_SLICES as u64;
    for reopen in [false, true] {
        let kv = mem_kv();
        let kept = indexed(open(&kv, 0));
        let folded = indexed(open(&mem_kv(), 0));
        for (slug, body) in [("notes/a", &v1), ("notes/b", &b)] {
            page(&kept, slug, body);
            with_fold_at(1, || page(&folded, slug, body));
        }
        let b_id = crate::pages::read_page(&*kept.read().unwrap(), "default", "notes/b")
            .unwrap()
            .unwrap()
            .id as u64;
        let b_pending = |store: &Store| {
            let read = store.read().unwrap();
            let mut n = 0;
            for kind in [keys::KW_CHUNK_PENDING, keys::KW_PAGE_PENDING] {
                scan_prefix(&*read, &[keys::TRIGRAM, kind], false, &mut |k, _| {
                    let (_, doc) = super::doc_keys(k).unwrap();
                    n += usize::from(doc[..8] == b_id.to_be_bytes());
                    true
                })
                .unwrap();
            }
            n
        };
        assert!(b_pending(&kept) > 0, "setup: b is pending");
        let mut store = kept;
        let mut took = None;
        for j in 0..saves {
            if reopen {
                drop(store);
                store = open(&kv, (j + 1) << 32);
            }
            let body = if j % 2 == 0 { &v2 } else { &v1 };
            page(&store, "notes/a", body);
            with_fold_at(1, || page(&folded, "notes/a", body));
            if b_pending(&store) == 0 {
                took = Some(j + 1);
                break;
            }
        }
        eprintln!("reopen {reopen}: b retired after {took:?} edits of a (limit {saves})");
        assert_eq!(
            b_pending(&store),
            0,
            "reopen {reopen}: after {saves} edits of a that replace every word, b still has \
             pending records ({} entries pending)",
            pending_entries(&store)
        );
        assert_eq!(answers(&store, true), answers(&folded, false));
        assert_eq!(stale_keys(&store), 0);
        assert_verified(&store);
        assert_fresh(&store);
    }
}

/// A write that deletes many pending documents puts the cursor record back with one scan of the
/// pending records, however their keys sort. Here each chunk holds one word that sorts before the
/// word of every chunk below it, so after each chunk the delete drops, the largest key before the
/// dropped one is the next chunk's, which the same write drops next.
#[test]
fn a_delete_of_many_pending_chunks_puts_the_cursor_back_with_one_scan() {
    let n = 64u64;
    let word_of = |c: u64| -> String {
        let mut v = n - 1 - c;
        let mut digits = Vec::new();
        for _ in 0..4 {
            digits.push(char::from(b"bcdfg"[(v % 5) as usize]));
            v /= 5;
        }
        format!("q{}k", digits.iter().rev().collect::<String>())
    };
    let store = indexed(open(&mem_kv(), 0));
    let folded = indexed(open(&mem_kv(), 0));
    // A page the delete keeps, so the index it leaves is not empty.
    for (slug, body) in [("notes/keep", "zebra walrus"), ("notes/p", "zebra")] {
        page(&store, slug, body);
        with_fold_at(1, || page(&folded, slug, body));
    }
    let chunks: Vec<crate::chunks::ChunkInput> = (0..n)
        .map(|c| crate::chunks::ChunkInput {
            chunk_index: c as u32,
            chunk_text: word_of(c),
            modality: Some("text".to_owned()),
            ..crate::chunks::ChunkInput::default()
        })
        .collect();
    let o = crate::chunks::UpsertChunksOptions::default();
    store.upsert_chunks("notes/p", &chunks, &o).unwrap();
    with_fold_at(1, || folded.upsert_chunks("notes/p", &chunks, &o).unwrap());
    // The cursor at the largest posting key a pending chunk holds: the first pending chunk's word.
    let (mut pending_chunks, mut last) = (0, None::<Vec<u8>>);
    {
        let read = store.read().unwrap();
        scan_prefix(
            &*read,
            &[keys::TRIGRAM, keys::KW_CHUNK_PENDING],
            false,
            &mut |k, v| {
                pending_chunks += 1;
                let (_, doc) = super::doc_keys(k).unwrap();
                for p in super::decode(v).unwrap() {
                    let key = super::posting_key(p.kind, &p.term, &doc);
                    if last.as_ref().is_none_or(|l| key > *l) {
                        last = Some(key);
                    }
                }
                true
            },
        )
        .unwrap();
    }
    assert!(
        pending_chunks > n / 2,
        "setup: {pending_chunks} chunks pending"
    );
    set_cursor(&store, last);
    RESUME_SCANS.with(|s| s.set(0));
    store.delete_page("notes/p", None).unwrap();
    let scans = RESUME_SCANS.with(|s| s.get());
    with_fold_at(1, || folded.delete_page("notes/p", None).unwrap());
    eprintln!(
        "the delete of {pending_chunks} pending chunks scanned the pending records {scans} times"
    );
    assert!(
        scans <= 1,
        "the delete of {pending_chunks} pending chunks scanned the pending records {scans} times"
    );
    assert_eq!(answers(&store, true), answers(&folded, false));
    assert_eq!(stale_keys(&store), 0);
    assert_verified(&store);
    assert_fresh(&store);
}

/// The cursor wraps: a step that starts in the middle of the entries takes the rest, then the
/// entries before the cursor, and the answers stay the same.
#[test]
fn a_step_from_any_cursor_keeps_the_answers() {
    let store = indexed(open(&mem_kv(), 0));
    let folded = indexed(open(&mem_kv(), 0));
    run_both(&store, &folded, 0, 6);
    for at in [
        vec![0xff],
        vec![keys::TRIGRAM, keys::KW_PAGE_PENDING, 0, 0, 0, 0, 0, 0, 0, 3],
        vec![],
    ] {
        set_cursor(&store, Some(at));
        run_both(&store, &folded, 6, 8);
    }
    assert_fresh(&store);
}

static ARMED: AtomicBool = AtomicBool::new(false);

/// A posting key of any kind, once armed.
fn armed_posting(key: &[u8]) -> bool {
    ARMED.load(Ordering::Relaxed)
        && key.len() >= 2
        && key[0] == keys::TRIGRAM
        && (keys::KW_CHUNK_POSTING..=keys::KW_BASENAME).contains(&key[1])
}

/// A write whose commit fails keeps none of its step and resets the hint; the next write steps
/// again from the start and answers as the folding store.
#[test]
fn a_failed_write_keeps_nothing_of_its_step_and_resets_the_hint() {
    let inner = mem_kv();
    let kv: Arc<dyn Kv> = Arc::new(FaultyKv {
        inner: inner.clone(),
        code: STORE_IO,
        ops: &[FaultOp::Commit],
        fail_on: armed_posting,
    });
    let store = indexed(open(&kv, 0));
    let folded = indexed(open(&mem_kv(), 0));
    run_both(&store, &folded, 0, 4);
    let at = cursor(&store);
    assert!(at.is_some());
    assert!(store.prefold.cached() > 0);
    let before = super::super::index::tests::postings(&store);
    ARMED.store(true, Ordering::Relaxed);
    let input: PageInput = serde_json::from_value(json!({
        "type": "note", "title": "Fails", "compiled_truth": words(99, 300),
    }))
    .unwrap();
    let err = store
        .put_page("notes/fails", &input, &PutPageOptions::default())
        .unwrap_err();
    ARMED.store(false, Ordering::Relaxed);
    assert_eq!(err.code, STORE_IO);
    assert_eq!(cursor(&store), at);
    assert_eq!(store.prefold.cached(), 0);
    assert_eq!(super::super::index::tests::postings(&store), before);
    // The failed write kept nothing, but it drew a page id, which a sequence never gives back
    // (`Store::burn_page_id`); the folding store spends one too so the later pages get the same ids.
    folded.burn_page_id(&std::cell::Cell::new(true));
    assert_eq!(answers(&store, true), answers(&folded, false));
    run_both(&store, &folded, 4, 10);
    assert_fresh(&store);
}

/// A store with concurrent writers folds at `FOLD_AT` and runs no pre-fold.
#[test]
fn a_store_with_concurrent_writers_runs_no_pre_fold() {
    let store = indexed(occ_store());
    clear_steps();
    let mut most = 0;
    for i in 0..(FOLD_AT as u64 + 6) {
        page(&store, &format!("notes/m{i}"), &words(i, 20));
        most = most.max(pending(&store));
    }
    assert!(steps().is_empty());
    // The count reached the threshold and the fold took it back down.
    assert!(most >= FOLD_AT / 2 && pending(&store) < most, "{most}");
    assert_fresh(&store);
}

/// A statement of an explicit transaction stages and steps as a write of its own does: the
/// pages a transaction writes stage under the pending limit, every statement runs one step, and
/// an edit that only adds words stages. After every statement and after the commit the keyword
/// answers are those of a store that folds every write, and no key is stale. The next write
/// outside the transaction goes on from where the transaction's last step left the walk.
#[test]
fn an_explicit_transaction_stages_under_the_limit_and_steps() {
    let store = indexed(open(&mem_kv(), 0));
    let folded = indexed(open(&mem_kv(), 0));
    for i in 0..4u64 {
        page(&store, &format!("notes/b{i}"), &words(i, 300));
        with_fold_at(1, || page(&folded, &format!("notes/b{i}"), &words(i, 300)));
    }
    assert!(pending(&store) > 0);
    clear_steps();
    let tx = store.begin_transaction(false).unwrap();
    for i in 0..(SW_PENDING_LIMIT as u64 / 8) {
        page(&tx, &format!("notes/t{i}"), &words(100 + i, 8));
        with_fold_at(1, || {
            page(&folded, &format!("notes/t{i}"), &words(100 + i, 8))
        });
        assert_eq!(
            answers(&tx, false),
            answers(&folded, false),
            "statement {i}"
        );
    }
    // An edit that only adds words stages, in a transaction as outside one.
    let grown = format!("{} {}", words(0, 300), words(900, 20));
    page(&tx, "notes/b0", &grown);
    with_fold_at(1, || page(&folded, "notes/b0", &grown));
    let in_tx = steps().len();
    assert!(in_tx > SW_PENDING_LIMIT as usize / 8, "{in_tx} steps");
    let read = tx.read().unwrap();
    let ids: Vec<u64> = (0..(SW_PENDING_LIMIT as u64 / 8))
        .map(|i| format!("notes/t{i}"))
        .map(|slug| {
            crate::pages::read_page(&*read, "default", &slug)
                .unwrap()
                .unwrap()
                .id
        })
        .collect();
    let b0 = crate::pages::read_page(&*read, "default", "notes/b0")
        .unwrap()
        .unwrap()
        .id;
    let mut staged = 0;
    for kind in [keys::KW_CHUNK_PENDING, keys::KW_PAGE_PENDING] {
        scan_prefix(&*read, &[keys::TRIGRAM, kind], false, &mut |k, _| {
            let id = u64::from_be_bytes(k[2..10].try_into().unwrap());
            staged += usize::from(ids.contains(&id));
            true
        })
        .unwrap();
    }
    assert!(staged > 0, "no page the transaction wrote is pending");
    assert!(
        read.get(&keys::page_pending(b0)).unwrap().is_some(),
        "notes/b0 did not stage"
    );
    assert!(pending_count(&*read).unwrap() <= SW_PENDING_LIMIT);
    drop(read);
    tx.commit_transaction().unwrap();
    assert_eq!(steps().len(), in_tx, "the commit ran a step");
    assert_eq!(answers(&store, true), answers(&folded, false));
    assert_eq!(stale_keys(&store), 0);
    assert_verified(&store);
    assert!(
        cursor(&store).is_some(),
        "the transaction's steps left no cursor"
    );
    page(&store, "notes/after", &words(2_000, 8));
    with_fold_at(1, || page(&folded, "notes/after", &words(2_000, 8)));
    assert_eq!(steps().len(), in_tx + 1);
    assert_eq!(answers(&store, true), answers(&folded, false));
    assert_fresh(&store);
}

const CRASH_DIR: &str = "GBRAIN_PREFOLD_CRASH_DIR";

/// The child of the crash test: writes wide pages to the brain in `GBRAIN_PREFOLD_CRASH_DIR`,
/// printing each acknowledged write, until it is killed.
#[test]
#[ignore]
fn crash_child() {
    let Some(dir) = std::env::var_os(CRASH_DIR) else {
        return;
    };
    let store =
        indexed(Store::open_dir(std::path::Path::new(&dir), OpenOptions::default()).unwrap());
    assert!(store.occ_stats().is_none());
    let mut out = std::io::stdout();
    for i in 0..10_000 {
        workload(&store, i % 45);
        writeln!(out, "@@W {i}").unwrap();
        out.flush().unwrap();
    }
}

/// A process killed between writes, with documents partly pre-folded, reopens with every
/// acknowledged write, `verify` passes, the index answers as the scan, and folding every pending
/// record changes no answer.
#[test]
fn a_killed_process_reopens_with_the_answers_of_a_full_fold() {
    let exe = std::env::current_exe().unwrap();
    for (run, acks) in [(0u32, 3usize), (1, 9), (2, 23)] {
        let dir =
            std::env::temp_dir().join(format!("gbrain-prefold-crash-{}-{run}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut child = Command::new(&exe)
            .args([
                "keyword::prefold::tests::crash_child",
                "--exact",
                "--ignored",
            ])
            .args(["--nocapture", "--test-threads=1", "-q"])
            .env(CRASH_DIR, &dir)
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let mut lines = std::io::BufReader::new(child.stdout.take().unwrap()).lines();
        let mut seen = 0;
        while seen < acks {
            let line = lines.next().expect("the child ended early").unwrap();
            if line.starts_with("@@W ") {
                seen += 1;
            }
        }
        child.kill().unwrap();
        child.wait().unwrap();
        let store = Store::open_dir(&dir, OpenOptions::default()).unwrap();
        for i in 0..(acks as u64).min(30) {
            assert!(
                crate::pages::read_page(&*store.read().unwrap(), "default", &format!("notes/p{i}"))
                    .unwrap()
                    .is_some(),
                "run {run}: acknowledged write {i} was lost"
            );
        }
        assert_verified(&store);
        let kept = answers(&store, true);
        store.write(|w| super::super::pending::fold_all(w)).unwrap();
        assert_eq!(answers(&store, true), kept, "run {run}");
        assert_fresh(&store);
        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

/// Posting keys no document's effective postings hold (a pending document's pending record,
/// else its forward record): a key that outlived a dropped term or a deleted document.
fn stale_keys(store: &Store) -> usize {
    let read = store.read().unwrap();
    let mut found = Vec::new();
    for kind in [
        keys::KW_CHUNK_POSTING,
        keys::KW_PAGE_POSTING,
        keys::KW_TITLE_TRIGRAM,
        keys::KW_BASENAME,
    ] {
        scan_prefix(&*read, &[keys::TRIGRAM, kind], false, &mut |k, _| {
            found.push(k.to_vec());
            true
        })
        .unwrap();
    }
    let mut n = 0;
    for k in found {
        let kind = k[1];
        let len = usize::from(u16::from_be_bytes([k[2], k[3]]));
        let (term, doc) = (&k[4..4 + len], &k[4 + len..]);
        let id = u64::from_be_bytes(doc[..8].try_into().unwrap());
        let (pending, forward) = if kind == keys::KW_CHUNK_POSTING {
            let index = u32::from_be_bytes(doc[8..12].try_into().unwrap());
            (
                keys::chunk_pending(id, index),
                keys::chunk_forward(id, index),
            )
        } else {
            (keys::page_pending(id), keys::page_forward(id))
        };
        let held = match read.get(&pending).unwrap() {
            Some(v) => super::decode(&v)
                .unwrap()
                .iter()
                .any(|p| p.kind == kind && p.term == term),
            None => read
                .get(&forward)
                .unwrap()
                .is_some_and(|b| super::decode_forward(&b).contains(&(kind, term.to_vec()))),
        };
        n += usize::from(!held);
    }
    n
}

/// Folding every pending record changes no answer, and the folded index is byte for byte the
/// index a rebuild from the pages writes.
fn assert_full_fold_is_a_rebuild(store: &Store) {
    let kept = answers(store, true);
    store.write(|w| super::super::pending::fold_all(w)).unwrap();
    assert_eq!(answers(store, true), kept, "a full fold changed an answer");
    let folded = super::super::index::tests::postings(store);
    store.keyword_index_rebuild().unwrap();
    while !store.keyword_index_build_step(8).unwrap().unwrap().complete {}
    assert_eq!(
        super::super::index::tests::postings(store),
        folded,
        "a rebuild differs"
    );
    assert_eq!(answers(store, true), kept);
}

/// One import transaction: `n` pages from `first`, some new, some replacing pages a save staged.
fn import(store: &Store, first: u64, n: u64) {
    let tx = store.begin_transaction(false).unwrap();
    for i in first..first + n {
        page(&tx, &format!("notes/p{}", i % 40), &words(10_000 + i, 60));
    }
    tx.commit_transaction().unwrap();
}

/// What `import_acknowledged(k)` leaves in `slug` of the 40 `notes/p` pages: the body of the one of
/// its 40 consecutive documents whose number is that page's.
fn imported_body(k: u64, n: u64) -> String {
    let first = k * 7;
    words(10_000 + first + (n + 40 - first % 40) % 40, 60)
}

/// The body of `save(k)` on the page it targets: `notes/p{k % 40}` for an even `k`, `notes/n{k}` for an odd one.
fn saved_body(k: u64) -> String {
    if k.is_multiple_of(2) {
        format!("{} {}", words(10_000 + k % 40, 60), words(700 + k, 10))
    } else {
        words(20_000 + k, 80)
    }
}

/// The import of transaction `k` of the crash child: the 40 documents of `import(k * 7, 40)` and, in the same
/// transaction, an immutable receipt page `receipts/t{k}`. Whatever survives a crash, a receipt is there only
/// together with the import it belongs to.
fn import_acknowledged(store: &Store, k: u64) {
    let tx = store.begin_transaction(false).unwrap();
    for i in k * 7..k * 7 + 40 {
        page(&tx, &format!("notes/p{}", i % 40), &words(10_000 + i, 60));
    }
    page(&tx, &format!("receipts/t{k}"), &format!("acknowledged {k}"));
    tx.commit_transaction().unwrap();
}

/// One save that only adds words to a page (it stages), or writes a new page.
fn save(store: &Store, k: u64) {
    if k.is_multiple_of(2) {
        let n = k % 40;
        page(
            store,
            &format!("notes/p{n}"),
            &format!("{} {}", words(10_000 + n, 60), words(700 + k, 10)),
        );
    } else {
        page(store, &format!("notes/n{k}"), &words(20_000 + k, 80));
    }
}

/// An import (statements of an explicit transaction, staged and pre-folded as saves are) then
/// saves, and saves then an import over the documents the saves left pending: after every
/// write the keyword answers are byte for byte those of a store that folds every write (the
/// answers the trunk gives), no key is stale and the full fold is a rebuild.
#[test]
fn an_import_then_saves_and_saves_then_an_import_answer_as_a_store_that_folds_every_write() {
    for saves_first in [false, true] {
        let store = indexed(open(&mem_kv(), 0));
        let folded = indexed(open(&mem_kv(), 0));
        let both = |f: &dyn Fn(&Store)| {
            f(&store);
            with_fold_at(1, || f(&folded));
            assert_eq!(
                answers(&store, false),
                answers(&folded, false),
                "saves first: {saves_first}"
            );
            assert_eq!(stale_keys(&store), 0);
            assert_verified(&store);
        };
        let saves = |from: u64| {
            for k in from..from + 30 {
                both(&|s| save(s, k));
            }
        };
        if saves_first {
            both(&|s| import(s, 0, 40));
            saves(0);
            assert!(pending(&store) > 0 && prefolded_keys(&store) > 0);
            both(&|s| import(s, 20, 40));
        } else {
            both(&|s| import(s, 0, 40));
            assert!(pending(&store) > 0, "the import staged nothing");
            saves(0);
        }
        assert_eq!(answers(&store, true), answers(&folded, false));
        assert_full_fold_is_a_rebuild(&store);
    }
}

/// An import transaction that rolls back, the steps its statements ran included, writes no
/// posting: the keyword records and answers are those of the brain before the transaction,
/// documents pending before it included.
#[test]
fn a_rolled_back_import_writes_no_postings() {
    let store = indexed(open(&mem_kv(), 0));
    for k in 0..12 {
        save(&store, k);
    }
    assert!(pending(&store) > 0);
    let before = super::super::index::tests::postings(&store);
    let answered = answers(&store, true);
    clear_steps();
    let tx = store.begin_transaction(false).unwrap();
    for i in 0..40u64 {
        page(&tx, &format!("notes/p{i}"), &words(30_000 + i, 60));
    }
    assert!(!steps().is_empty(), "the import's statements ran no step");
    tx.rollback_transaction().unwrap();
    assert_eq!(super::super::index::tests::postings(&store), before);
    assert_eq!(answers(&store, true), answered);
    assert_eq!(stale_keys(&store), 0);
    assert_verified(&store);
    clear_steps();
    save(&store, 12);
    assert!(!steps().is_empty());
    assert_fresh(&store);
}

/// The posting keys a store holds.
fn posting_keys(store: &Store) -> std::collections::BTreeSet<Vec<u8>> {
    super::super::index::tests::postings(store)
        .into_keys()
        .filter(|k| (keys::KW_CHUNK_POSTING..=keys::KW_BASENAME).contains(&k[1]))
        .collect()
}

/// The posting key of every entry of every pending record: the keys the walk puts.
fn walked_keys(store: &Store) -> std::collections::BTreeSet<Vec<u8>> {
    let read = store.read().unwrap();
    let mut out = std::collections::BTreeSet::new();
    for kind in [keys::KW_CHUNK_PENDING, keys::KW_PAGE_PENDING] {
        scan_prefix(&*read, &[keys::TRIGRAM, kind], false, &mut |k, v| {
            let (_, doc) = super::doc_keys(k).unwrap();
            for p in super::decode(v).unwrap() {
                out.insert(super::posting_key(p.kind, &p.term, &doc));
            }
            true
        })
        .unwrap();
    }
    out
}

/// One step in a write of its own, published as a kept write publishes it: the posting keys it
/// put.
fn step_alone(store: &Store) -> std::collections::BTreeSet<Vec<u8>> {
    let before = posting_keys(store);
    let ticket = store.prefold.ticket();
    store
        .write(|w| super::step(w, &store.prefold, ticket).map(|_| ()))
        .unwrap();
    store.prefold.publish(ticket);
    posting_keys(store).difference(&before).cloned().collect()
}

/// A write handle that counts the posting keys read through it: each walk visit and each key a
/// retirement check compares is one read.
struct CountedReads<'a> {
    inner: &'a mut dyn crate::kv::KvWrite,
    posting_reads: std::cell::Cell<usize>,
}

impl crate::kv::KvRead for CountedReads<'_> {
    fn get(&self, key: &[u8]) -> crate::error::Result<Option<Vec<u8>>> {
        if key.len() > 2
            && key[0] == keys::TRIGRAM
            && (keys::KW_CHUNK_POSTING..=keys::KW_BASENAME).contains(&key[1])
        {
            self.posting_reads.set(self.posting_reads.get() + 1);
        }
        self.inner.get(key)
    }
    fn scan(
        &self,
        start: &[u8],
        end: &[u8],
        reverse: bool,
        f: &mut dyn FnMut(&[u8], &[u8]) -> bool,
    ) -> crate::error::Result<()> {
        self.inner.scan(start, end, reverse, f)
    }
}

impl crate::kv::KvWrite for CountedReads<'_> {
    fn put(&mut self, key: &[u8], value: &[u8]) -> crate::error::Result<()> {
        self.inner.put(key, value)
    }
    fn delete(&mut self, key: &[u8]) -> crate::error::Result<()> {
        self.inner.delete(key)
    }
    fn commit(self: Box<Self>) -> crate::error::Result<u64> {
        unreachable!("the store commits the write")
    }
    fn allocate(&mut self, key: &[u8], count: u64) -> crate::error::Result<u64> {
        self.inner.allocate(key, count)
    }
    fn raise_counter(&mut self, key: &[u8], value: u64) -> crate::error::Result<()> {
        self.inner.raise_counter(key, value)
    }
    fn add_i64(&mut self, key: &[u8], delta: i64) -> crate::error::Result<()> {
        self.inner.add_i64(key, delta)
    }
    fn counter_below(&mut self, key: &[u8], cap: i64) -> crate::error::Result<Option<i64>> {
        self.inner.counter_below(key, cap)
    }
}

/// One step in a write of its own, published as a kept write publishes it: the posting keys it
/// read.
fn step_reads(store: &Store) -> usize {
    let ticket = store.prefold.ticket();
    let reads = store
        .write(|w| {
            let mut counted = CountedReads {
                inner: w,
                posting_reads: std::cell::Cell::new(0),
            };
            super::step(&mut counted, &store.prefold, ticket)?;
            Ok(counted.posting_reads.get())
        })
        .unwrap();
    store.prefold.publish(ticket);
    reads
}

/// Retirement checks have a read cap of their own (K4): with 200 pending chunks whose every
/// posting key is already in place and the cursor just before the term they all end with, one
/// step passes every chunk's last key. Checking all 200 for retirement would read 60,200 posting
/// keys while the step holds the only writer. A step reads at most its visit cap plus
/// `RETIRE_CHECK_READS` (or one document's keys, when its first check is larger) and leaves the
/// rest waiting. The documents still all retire.
#[test]
fn retirement_checks_read_within_the_steps_visit_cap() {
    const DOCS: u64 = 200;
    const TERMS: usize = 300;
    let store = indexed(open(&mem_kv(), 0));
    let term = |t: usize| format!("t{t:04}").into_bytes();
    let mut last_shared = Vec::new();
    store
        .write(|w| {
            for d in 0..DOCS {
                let pending_key = keys::chunk_pending(1_000 + d, 0);
                let (_, doc) = super::doc_keys(&pending_key)?;
                let mut postings: Vec<super::Posting> = (0..TERMS)
                    .map(|t| super::Posting {
                        kind: keys::KW_CHUNK_POSTING,
                        term: term(t),
                        value: vec![0, 1],
                    })
                    .collect();
                postings.push(super::Posting {
                    kind: keys::KW_CHUNK_POSTING,
                    term: b"zzzz".to_vec(),
                    value: vec![0, 1],
                });
                for p in &postings {
                    w.put(&super::posting_key(p.kind, &p.term, &doc), &p.value)?;
                }
                last_shared = super::posting_key(keys::KW_CHUNK_POSTING, &term(TERMS - 1), &doc);
                w.put(&pending_key, &super::super::pending::encode(&postings))?;
                w.add_i64(&keys::keyword_pending_count(), 1)?;
            }
            Ok(())
        })
        .unwrap();
    set_cursor(&store, Some(last_shared));
    let one_doc = TERMS + 1;
    let mut steps = 0;
    while pending(&store) > 0 {
        steps += 1;
        assert!(
            steps <= 2_000,
            "{} documents still pending",
            pending(&store)
        );
        let cap = pending_entries(&store)
            .div_ceil(PREFOLD_SLICES)
            .max(MIN_VISITS);
        let reads = step_reads(&store);
        assert!(
            reads <= cap + super::RETIRE_CHECK_READS.max(one_doc),
            "step {steps} read {reads} posting keys (visit cap {cap}, check cap {}, one document {one_doc})",
            super::RETIRE_CHECK_READS
        );
    }
}

/// A statement of a transaction that steps (the hint takes its cursor), then a rollback of the
/// transaction or of the savepoint around the statement: no stale key, the keyword records are
/// those before the statement, the next step puts again every key the rolled-back step put for a
/// document still pending (the hint skips none of the work the rollback undid), and after more
/// writes the keyword answers are byte for byte those of a store that folds every write.
#[test]
fn a_statement_that_steps_and_then_rolls_back_leaves_no_stale_key_and_no_skipped_work() {
    for savepoint in [false, true] {
        let store = indexed(open(&mem_kv(), 0));
        let folded = indexed(open(&mem_kv(), 0));
        let both = |f: &dyn Fn(&Store)| {
            f(&store);
            with_fold_at(1, || f(&folded));
        };
        with_slices(1 << 20, || {
            for i in 0..6u64 {
                both(&|s| page(s, &format!("notes/r{i}"), &words(50_000 + i, 300)));
            }
            assert!(pending(&store) > 0 && prefolded_keys(&store) > 0);
            let before = super::super::index::tests::postings(&store);
            let undone = |s: &Store| {
                let tx = s.begin_transaction(false).unwrap();
                let depth = savepoint.then(|| tx.savepoint().unwrap());
                let had = posting_keys(&tx);
                page(&tx, "notes/rolled-back", &words(60_000, 40));
                let put: std::collections::BTreeSet<Vec<u8>> =
                    posting_keys(&tx).difference(&had).cloned().collect();
                (tx, depth, put)
            };
            let (tx, depth, put) = undone(&store);
            let (ftx, fdepth, _) = with_fold_at(1, || undone(&folded));
            assert!(!put.is_empty(), "the statement's step put no key");
            let redo = match (depth, fdepth) {
                (Some(d), Some(fd)) => {
                    tx.rollback_savepoint(d).unwrap();
                    with_fold_at(1, || ftx.rollback_savepoint(fd).unwrap());
                    assert_eq!(super::super::index::tests::postings(&tx), before);
                    let survivors: std::collections::BTreeSet<Vec<u8>> =
                        put.intersection(&walked_keys(&tx)).cloned().collect();
                    assert!(!survivors.is_empty(), "no key of a surviving document");
                    let redo = step_alone(&tx);
                    tx.commit_transaction().unwrap();
                    with_fold_at(1, || ftx.commit_transaction().unwrap());
                    (survivors, redo)
                }
                _ => {
                    tx.rollback_transaction().unwrap();
                    with_fold_at(1, || ftx.rollback_transaction().unwrap());
                    assert_eq!(super::super::index::tests::postings(&store), before);
                    let survivors: std::collections::BTreeSet<Vec<u8>> =
                        put.intersection(&walked_keys(&store)).cloned().collect();
                    assert!(!survivors.is_empty(), "no key of a surviving document");
                    (survivors, step_alone(&store))
                }
            };
            let (survivors, redo) = redo;
            let skipped: Vec<_> = survivors.difference(&redo).collect();
            assert!(
                skipped.is_empty(),
                "savepoint {savepoint}: the next step skipped {} of {} keys the rollback undid",
                skipped.len(),
                survivors.len()
            );
            assert_eq!(stale_keys(&store), 0);
            assert_verified(&store);
            assert_eq!(answers(&store, true), answers(&folded, false));
            for k in 0..8u64 {
                both(&|s| page(s, &format!("notes/a{k}"), &words(61_000 + k, 30)));
                assert_eq!(answers(&store, false), answers(&folded, false));
                assert_eq!(stale_keys(&store), 0);
            }
        });
        assert_full_fold_is_a_rebuild(&store);
        assert_eq!(answers(&store, true), answers(&folded, false));
    }
}

/// A pending record's entries: the posting key and value of each.
type Entries = Vec<(Vec<u8>, Vec<u8>)>;

/// Every pending record: its key and its entries.
fn pending_postings(store: &Store) -> std::collections::BTreeMap<Vec<u8>, Entries> {
    let read = store.read().unwrap();
    let mut out = std::collections::BTreeMap::new();
    for kind in [keys::KW_CHUNK_PENDING, keys::KW_PAGE_PENDING] {
        scan_prefix(&*read, &[keys::TRIGRAM, kind], false, &mut |k, v| {
            let (_, doc) = super::doc_keys(k).unwrap();
            let entries = super::decode(v)
                .unwrap()
                .into_iter()
                .map(|p| (super::posting_key(p.kind, &p.term, &doc), p.value))
                .collect();
            out.insert(k.to_vec(), entries);
            true
        })
        .unwrap();
    }
    out
}

/// A statement that saves a new page whose chunk the statement's own step retires, while the same
/// step puts keys of a page pending from before, then a rollback of the transaction or of the
/// savepoint around the statement: the next step puts again every key the rolled-back step put
/// for the older page. The new chunk's pending key is absent before the statement and after its
/// step alike, so it cannot show whether a rollback took the step back.
#[test]
fn a_rolled_back_step_that_retired_a_new_document_leaves_no_skipped_work() {
    for savepoint in [false, true] {
        let store = indexed(open(&mem_kv(), 0));
        with_slices(1, || {
            page(&store, "notes/wide", &words(70_000, 3_000));
            // Where the new page's chunk entries sort: a statement that steps from the cursor
            // after the wide page's first key cannot reach them, so they stay pending.
            let first = walked_keys(&store).into_iter().next().unwrap();
            let before = pending_postings(&store);
            let probe = store.begin_transaction(false).unwrap();
            set_cursor(&probe, Some(first.clone()));
            with_slices(1 << 20, || page(&probe, "notes/new", "aaa"));
            let chunk: Vec<(Vec<u8>, Entries)> = pending_postings(&probe)
                .into_iter()
                .filter(|(k, _)| !before.contains_key(k) && k[1] == keys::KW_CHUNK_PENDING)
                .collect();
            probe.rollback_transaction().unwrap();
            store.prefold.reset();
            assert_eq!(chunk.len(), 1, "setup: the new page has one pending chunk");
            let (chunk_key, chunk_entries) = &chunk[0];
            let bound = chunk_entries.iter().map(|(k, _)| k.clone()).max().unwrap();
            // Every pending key up to the new chunk's last one holds its value already, the
            // documents that leaves complete retire, and the walk starts at the first key.
            let early: Vec<(Vec<u8>, Vec<u8>)> = pending_postings(&store)
                .into_values()
                .flatten()
                .filter(|(k, _)| *k <= bound)
                .collect();
            store
                .write(|w| {
                    for (k, v) in &early {
                        w.put(k, v)?;
                    }
                    Ok(())
                })
                .unwrap();
            let complete = |s: &Store| {
                pending_postings(s)
                    .into_values()
                    .filter(|entries| entries.iter().all(|(k, _)| *k <= bound))
                    .count()
            };
            for _ in 0..64 {
                if complete(&store) == 0 {
                    break;
                }
                set_cursor(&store, None);
                step_alone(&store);
            }
            assert_eq!(
                complete(&store),
                0,
                "setup: a complete document is still pending"
            );
            set_cursor(&store, None);
            let rest = pending_postings(&store)
                .into_values()
                .flatten()
                .filter(|(k, _)| *k > bound)
                .count();
            assert!(
                rest > 2 * PREFOLD_BUDGET,
                "setup: {rest} keys after the new chunk's"
            );
            let before = super::super::index::tests::postings(&store);
            let tx = store.begin_transaction(false).unwrap();
            let depth = savepoint.then(|| tx.savepoint().unwrap());
            let had = posting_keys(&tx);
            clear_steps();
            page(&tx, "notes/new", "aaa");
            let spent = *steps().last().expect("the statement stepped");
            assert!(
                spent.retired >= 1 && !pending_postings(&tx).contains_key(chunk_key),
                "setup: the statement's step retired the new chunk ({spent:?})"
            );
            let put: std::collections::BTreeSet<Vec<u8>> =
                posting_keys(&tx).difference(&had).cloned().collect();
            let (survivors, redo) = match depth {
                Some(d) => {
                    tx.rollback_savepoint(d).unwrap();
                    assert_eq!(super::super::index::tests::postings(&tx), before);
                    let survivors: std::collections::BTreeSet<Vec<u8>> =
                        put.intersection(&walked_keys(&tx)).cloned().collect();
                    let redo = step_alone(&tx);
                    tx.commit_transaction().unwrap();
                    (survivors, redo)
                }
                None => {
                    tx.rollback_transaction().unwrap();
                    assert_eq!(super::super::index::tests::postings(&store), before);
                    let survivors: std::collections::BTreeSet<Vec<u8>> =
                        put.intersection(&walked_keys(&store)).cloned().collect();
                    (survivors, step_alone(&store))
                }
            };
            assert!(
                !survivors.is_empty(),
                "setup: no key of the older page ({spent:?}, {} put)",
                put.len()
            );
            let skipped: Vec<_> = survivors.difference(&redo).collect();
            assert!(
                skipped.is_empty(),
                "savepoint {savepoint}: after a retirement the next step skipped {} of {} keys the rollback undid",
                skipped.len(),
                survivors.len()
            );
            assert_eq!(stale_keys(&store), 0);
            assert_verified(&store);
        });
    }
}

/// A document partly pre-folded, re-staged twice (the second time without the words the first
/// added) and then deleted leaves no stale key, and the keyword answers are byte for byte those
/// of a store that folds every write, before and after a full fold.
#[test]
fn a_partly_pre_folded_document_re_staged_twice_then_deleted_leaves_no_stale_key() {
    let store = indexed(open(&mem_kv(), 0));
    let folded = indexed(open(&mem_kv(), 0));
    let both = |f: &dyn Fn(&Store)| {
        f(&store);
        with_fold_at(1, || f(&folded));
        assert_eq!(stale_keys(&store), 0);
        assert_verified(&store);
        assert_eq!(answers(&store, false), answers(&folded, false));
    };
    let base = words(1, 300);
    both(&|s| page(s, "notes/d", &base));
    let others = |from: u64| {
        for k in from..from + 3 {
            both(&|s| page(s, &format!("notes/o{k}"), &words(40_000 + k, 4)));
        }
    };
    others(0);
    let d = crate::pages::read_page(&*store.read().unwrap(), "default", "notes/d")
        .unwrap()
        .unwrap()
        .id;
    let pending_d = || {
        store
            .read()
            .unwrap()
            .get(&keys::page_pending(d))
            .unwrap()
            .is_some()
    };
    assert!(
        pending_d() && prefolded_keys(&store) > 0,
        "notes/d is partly pre-folded"
    );
    let first = format!("{base} {}", words(500, 30));
    both(&|s| page(s, "notes/d", &first));
    others(3);
    let second = format!("{base} {}", words(600, 30));
    both(&|s| page(s, "notes/d", &second));
    others(6);
    assert!(pending_d(), "notes/d is still pending before the delete");
    both(&|s| s.delete_page("notes/d", None).unwrap());
    assert_eq!(answers(&store, true), answers(&folded, false));
    assert_full_fold_is_a_rebuild(&store);
    assert_eq!(stale_keys(&store), 0);
}

const IMPORT_CRASH_DIR: &str = "GBRAIN_PREFOLD_IMPORT_CRASH_DIR";

/// The child of the import crash test: alternates import transactions and saves on the brain in
/// `GBRAIN_PREFOLD_IMPORT_CRASH_DIR`, printing each acknowledged transaction, until killed.
#[test]
#[ignore]
fn import_crash_child() {
    let Some(dir) = std::env::var_os(IMPORT_CRASH_DIR) else {
        return;
    };
    let store =
        indexed(Store::open_dir(std::path::Path::new(&dir), OpenOptions::default()).unwrap());
    assert!(store.occ_stats().is_none());
    let mut out = std::io::stdout();
    for k in 0..10_000u64 {
        save(&store, k);
        import_acknowledged(&store, k);
        writeln!(out, "@@T {k}").unwrap();
        out.flush().unwrap();
    }
}

/// A process killed during an import, with documents partly pre-folded by the saves between the
/// transactions, reopens with every acknowledged transaction, no stale key, `verify` passing,
/// and keyword answers byte for byte those of a full fold.
#[test]
fn a_process_killed_mid_import_reopens_with_no_stale_key() {
    let exe = std::env::current_exe().unwrap();
    for (run, acks) in [(0u32, 2usize), (1, 5), (2, 11)] {
        let dir = std::env::temp_dir().join(format!(
            "gbrain-prefold-import-crash-{}-{run}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let mut child = Command::new(&exe)
            .args([
                "keyword::prefold::tests::import_crash_child",
                "--exact",
                "--ignored",
            ])
            .args(["--nocapture", "--test-threads=1", "-q"])
            .env(IMPORT_CRASH_DIR, &dir)
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let mut lines = std::io::BufReader::new(child.stdout.take().unwrap()).lines();
        let mut seen = 0;
        while seen < acks {
            let line = lines.next().expect("the child ended early").unwrap();
            if line.starts_with("@@T ") {
                seen += 1;
            }
        }
        // Killed while the next save or import runs.
        child.kill().unwrap();
        child.wait().unwrap();
        let store = Store::open_dir(&dir, OpenOptions::default()).unwrap();
        let body = |slug: &str| -> Option<String> {
            crate::pages::read_page(&*store.read().unwrap(), "default", slug)
                .unwrap()
                .map(|p| (*p.compiled_truth).to_string())
        };
        // Every acknowledged transaction left its receipt, receipts form a prefix (a transaction that
        // is there is whole, and none before it is missing), and the child may have gone on past `acks`.
        let newest = (0..4000u64)
            .rev()
            .find(|k| body(&format!("receipts/t{k}")).is_some())
            .unwrap_or_else(|| panic!("run {run}: no receipt survived"));
        assert!(
            newest + 1 >= acks as u64,
            "run {run}: transaction {} was acknowledged but receipt {newest} is the newest",
            acks - 1
        );
        for k in 0..=newest {
            assert_eq!(
                body(&format!("receipts/t{k}")),
                Some(format!("acknowledged {k}")),
                "run {run}: receipt {k}"
            );
        }
        // The brain is exactly the state after transaction `newest`, plus the one save the child may have made
        // before it was killed in the transaction after: no older import's bodies, no half an import.
        let next = newest + 1;
        for n in 0..40u64 {
            let mut allowed = vec![imported_body(newest, n)];
            if next.is_multiple_of(2) && next % 40 == n {
                allowed.push(saved_body(next));
            }
            let got = body(&format!("notes/p{n}"))
                .unwrap_or_else(|| panic!("run {run}: acknowledged page p{n} was lost"));
            assert!(
                allowed.contains(&got),
                "run {run}: notes/p{n} holds {got:?}, not the body of import {newest}"
            );
        }
        for k in (1..=newest + 60).filter(|k| k % 2 == 1) {
            let expected = (k <= newest).then(|| saved_body(k));
            let got = body(&format!("notes/n{k}"));
            if k == next {
                assert!(
                    got.is_none() || got == Some(saved_body(k)),
                    "run {run}: n{k}"
                );
            } else {
                assert_eq!(got, expected, "run {run}: notes/n{k}");
            }
        }
        assert_eq!(stale_keys(&store), 0, "run {run}");
        assert_verified(&store);
        assert_full_fold_is_a_rebuild(&store);
        assert_fresh(&store);
        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

/// The last store format whose brains hold no pre-folded key: what an older build wrote and what
/// a build that stops before the pre-fold opens. A historical number, never this build's.
const BEFORE_PREFOLD: u32 = 14;

/// A fresh directory for one brain.
fn brain_dir(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("gbrain-prefold-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    dir
}

/// Every record of the closed brain in `dir` but its format record, key and value.
fn records_but_format(dir: &std::path::Path) -> Vec<(Vec<u8>, Vec<u8>)> {
    let kv =
        crate::redb_kv::RedbKv::open_existing_path(&dir.join(crate::format::RECORDS_FILE)).unwrap();
    let snap = kv.snapshot().unwrap();
    let format_key = keys::meta("format");
    let mut out = Vec::new();
    scan_prefix(&*snap, &[], false, &mut |k, v| {
        if k != format_key.as_slice() {
            out.push((k.to_vec(), v.to_vec()));
        }
        true
    })
    .unwrap();
    out
}

/// Every file under `dir`, path and bytes.
fn files(dir: &std::path::Path) -> std::collections::BTreeMap<std::path::PathBuf, Vec<u8>> {
    let mut out = std::collections::BTreeMap::new();
    let mut todo = vec![dir.to_path_buf()];
    while let Some(d) = todo.pop() {
        for entry in std::fs::read_dir(&d).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                todo.push(path);
            } else {
                out.insert(path.clone(), std::fs::read(&path).unwrap());
            }
        }
    }
    out
}

/// A closed brain in `dir` as a format-14 build leaves it: `pages` wide pages staged as pending
/// records with no pre-folded key (the concurrent-writer store stages them and runs no step),
/// stamped format 14 in `FORMAT` and in its format record. Returns its keyword answers.
fn format_14_brain(dir: &std::path::Path, pages: u64) -> String {
    let options = OpenOptions {
        concurrent_writes: true,
        keyword_index_builder: false,
        ..OpenOptions::default()
    };
    let store = indexed(Store::open_dir(dir, options).unwrap());
    assert!(store.occ_stats().is_some());
    with_fold_at(i64::MAX, || {
        for i in 0..pages {
            page(&store, &format!("notes/u{i}"), &words(70_000 + i, 120));
        }
    });
    assert!(pending(&store) as u64 >= pages / 2, "{}", pending(&store));
    assert_eq!(prefolded_keys(&store), 0);
    let said = answers(&store, true);
    store
        .write(|w| {
            let mut stored: crate::StoredFormat =
                crate::get_json(&*w, &keys::meta("format"))?.unwrap();
            stored.format_version = BEFORE_PREFOLD;
            crate::put_json(w, &keys::meta("format"), &stored)
        })
        .unwrap();
    drop(store);
    let mut record = crate::format::read(dir).unwrap().unwrap();
    record.format_version = BEFORE_PREFOLD;
    crate::format::write(dir, &record).unwrap();
    said
}

/// Upgrade test (a): a format-14 brain with pending records opens at this build's format with
/// only its format record changed (no record rewritten, no key pre-folded by the open), and its
/// keyword answers are byte for byte those it gave at format 14 and those of a full fold.
#[test]
fn a_format_14_brain_upgrades_writing_only_the_format_record_and_answers_byte_for_byte() {
    let dir = brain_dir("upgrade-a");
    let said = format_14_brain(&dir, 60);
    let before = records_but_format(&dir);
    let store = Store::open_dir(&dir, OpenOptions::default()).unwrap();
    assert!(
        store.info().format_version > BEFORE_PREFOLD,
        "the open left the brain at format {}",
        store.info().format_version
    );
    assert_eq!(store.info().format_version, crate::FORMAT_VERSION);
    let file = crate::format::read(&dir).unwrap().unwrap();
    assert_eq!(file.format_version, crate::FORMAT_VERSION);
    assert_eq!(answers(&store, true), said);
    drop(store);
    assert!(
        records_but_format(&dir) == before,
        "the upgrade from format 14 changed a record"
    );
    let store = indexed(Store::open_dir(&dir, OpenOptions::default()).unwrap());
    assert_eq!(prefolded_keys(&store), 0);
    assert_eq!(stale_keys(&store), 0);
    assert_verified(&store);
    assert_full_fold_is_a_rebuild(&store);
    assert_eq!(answers(&store, true), said);
    drop(store);
    let _ = std::fs::remove_dir_all(&dir);
}

/// Upgrade test (b): a build that stops at format 14 refuses a brain this build upgraded and
/// pre-folded, with the existing newer-format message, and changes no byte of it.
#[test]
fn a_build_that_stops_at_format_14_refuses_an_upgraded_brain_with_pre_folded_keys() {
    let dir = brain_dir("upgrade-b");
    format_14_brain(&dir, 60);
    let store = indexed(Store::open_dir(&dir, OpenOptions::default()).unwrap());
    for i in 0..8 {
        page(&store, &format!("notes/s{i}"), &words(80_000 + i, 8));
    }
    assert!(prefolded_keys(&store) > 0, "the saves pre-folded no key");
    drop(store);
    let older: Vec<u32> = crate::FORMAT_VERSIONS
        .iter()
        .copied()
        .filter(|v| *v <= BEFORE_PREFOLD)
        .collect();
    let before = files(&dir);
    let err = Store::open_dir_in(&dir, OpenOptions::default(), &older)
        .err()
        .expect("a build that stops at format 14 must refuse a brain with pre-folded keys");
    assert_eq!(err.code, crate::error::FORMAT_UNKNOWN, "{}", err.message);
    assert_eq!(
        err.message,
        format!(
            "this brain has store format {}, newer than the formats this build opens ({older:?}); nothing was changed",
            crate::FORMAT_VERSION
        )
    );
    assert!(files(&dir) == before, "the refused open changed a file");
    let _ = std::fs::remove_dir_all(&dir);
}

const UPGRADE_CRASH_DIR: &str = "GBRAIN_PREFOLD_UPGRADE_CRASH_DIR";

/// The child of the upgrade crash test: opens the format-14 brain in
/// `GBRAIN_PREFOLD_UPGRADE_CRASH_DIR` (the open upgrades it), then saves small pages, each of which
/// runs a pre-fold step, printing each acknowledged save, until it is killed.
#[test]
#[ignore]
fn upgrade_crash_child() {
    let Some(dir) = std::env::var_os(UPGRADE_CRASH_DIR) else {
        return;
    };
    let store =
        indexed(Store::open_dir(std::path::Path::new(&dir), OpenOptions::default()).unwrap());
    assert!(store.occ_stats().is_none());
    let mut out = std::io::stdout();
    for i in 0..10_000u64 {
        page(&store, &format!("notes/s{i}"), &words(90_000 + i, 8));
        writeln!(out, "@@W {i}").unwrap();
        out.flush().unwrap();
    }
}

/// Upgrade test (c): a process killed while the pre-fold walks an upgraded format-14 brain's
/// pending records reopens at this build's format with every acknowledged save, no stale key,
/// `verify` passing, and keyword answers byte for byte those of a full fold.
#[test]
fn a_process_killed_mid_walk_after_the_upgrade_answers_as_a_full_fold() {
    let exe = std::env::current_exe().unwrap();
    for (run, acks) in [(0u32, 1usize), (1, 4), (2, 9)] {
        let dir = brain_dir(&format!("upgrade-crash-{run}"));
        format_14_brain(&dir, 80);
        let mut child = Command::new(&exe)
            .args([
                "keyword::prefold::tests::upgrade_crash_child",
                "--exact",
                "--ignored",
            ])
            .args(["--nocapture", "--test-threads=1", "-q"])
            .env(UPGRADE_CRASH_DIR, &dir)
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let mut lines = std::io::BufReader::new(child.stdout.take().unwrap()).lines();
        let mut seen = 0;
        while seen < acks {
            let line = lines.next().expect("the child ended early").unwrap();
            if line.starts_with("@@W ") {
                seen += 1;
            }
        }
        // Killed while the next save and its step run.
        child.kill().unwrap();
        child.wait().unwrap();
        let store = Store::open_dir(&dir, OpenOptions::default()).unwrap();
        assert!(
            store.info().format_version > BEFORE_PREFOLD,
            "run {run}: the brain is still at format {}",
            store.info().format_version
        );
        for i in 0..acks {
            assert!(
                crate::pages::read_page(&*store.read().unwrap(), "default", &format!("notes/s{i}"))
                    .unwrap()
                    .is_some(),
                "run {run}: acknowledged save {i} was lost"
            );
        }
        assert!(pending(&store) > 0, "run {run}: the walk had finished");
        assert!(
            prefolded_keys(&store) > 0,
            "run {run}: no key was pre-folded"
        );
        assert_eq!(stale_keys(&store), 0, "run {run}");
        assert_verified(&store);
        assert_full_fold_is_a_rebuild(&store);
        assert_fresh(&store);
        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

/// A long word (48 letters) of a 2,000-word vocabulary, for the widest read-cost shape.
fn long_word(v: u64) -> String {
    let mut x = (v % 2_000).wrapping_mul(0x9e37_79b9_7f4a_7c15) | 1;
    let mut out = String::from("l");
    for _ in 0..47 {
        x = x
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        out.push(char::from(b'a' + ((x >> 33) % 26) as u8));
    }
    out
}

/// One save of the typical shape: a 200-word page and three 80-word chunks.
fn typical_save(store: &Store, i: u64) {
    let slug = format!("cost/p{i}");
    page(store, &slug, &words(40_000 + i, 200));
    let chunks: Vec<crate::chunks::ChunkInput> = (0..3u32)
        .map(|c| crate::chunks::ChunkInput {
            chunk_index: c,
            chunk_text: words(50_000 + i * 7 + u64::from(c), 80),
            modality: Some("text".to_owned()),
            ..crate::chunks::ChunkInput::default()
        })
        .collect();
    store
        .upsert_chunks(
            &slug,
            &chunks,
            &crate::chunks::UpsertChunksOptions::default(),
        )
        .unwrap();
}

/// The lexeme the query parser makes of each long word of the vocabulary, so the widest records
/// hold the terms the long-word queries look up.
fn long_lexemes() -> Vec<Vec<u8>> {
    (0..2_000u64)
        .map(|v| {
            let q = super::super::tsearch::websearch_to_tsquery(&long_word(v)).unwrap();
            match q.items.as_slice() {
                [super::super::tsearch::QItem::Val(l)] => l.clone().into_bytes(),
                other => panic!("one lexeme per long word, got {} items", other.len()),
            }
        })
        .collect()
}

/// The widest pending record a write can stage for one document: `STAGE_MAX_POSTINGS` postings of
/// `kind`, each a long-word lexeme at 256 positions (the most a tsvector keeps per lexeme). On
/// `hit`, the record holds every lexeme the long-word queries look up (`cost_queries` uses
/// lexemes 0..80), so every pending document is a candidate; else it holds none of them.
fn widest_pending_record(lexemes: &[Vec<u8>], kind: u8, doc: u64, hit: bool) -> Vec<u8> {
    let value: Vec<u8> = (0..256u16)
        .flat_map(|p| (p * 60 + 1).to_be_bytes())
        .collect();
    let mut postings: Vec<super::super::index::Posting> = (0
        ..super::super::pending::STAGE_MAX_POSTINGS as u64)
        .map(|k| {
            let at = if hit && k < 80 {
                k
            } else {
                80 + (doc * 7 + k) % 1_920
            };
            super::super::index::Posting {
                kind,
                term: lexemes[at as usize].clone(),
                value: value.clone(),
            }
        })
        .collect();
    postings.sort_by(|a, b| a.term.cmp(&b.term));
    postings.dedup_by(|a, b| a.term == b.term);
    super::super::pending::encode(&postings)
}

/// The read-cost queries, by class: one term, eight terms (AND), sixteen terms (OR) and a
/// two-word phrase, over the typical (`long` false) or the long-word vocabulary.
fn cost_queries(long: bool) -> Vec<(&'static str, String, bool)> {
    let w = |v: u64| {
        if long {
            long_word(v * 5)
        } else {
            word(v * 37 + 11)
        }
    };
    let join = |n: u64, sep: &str| (0..n).map(w).collect::<Vec<_>>().join(sep);
    vec![
        ("one", w(3), false),
        ("and8", join(8, " "), false),
        ("or16", join(16, " or "), false),
        ("phrase", format!("{} {}", w(1), w(2)), true),
    ]
}

/// The pending records and their stored bytes, both kinds.
fn pending_bytes(store: &Store) -> (usize, usize) {
    let read = store.read().unwrap();
    let (mut records, mut bytes) = (0, 0);
    for kind in [keys::KW_CHUNK_PENDING, keys::KW_PAGE_PENDING] {
        scan_prefix(&*read, &[keys::TRIGRAM, kind], false, &mut |_, v| {
            records += 1;
            bytes += v.len();
            true
        })
        .unwrap();
    }
    (records, bytes)
}

/// A `/proc/self/status` field in KiB; `None` where the file or the field is missing (not Linux).
fn status_kib(field: &str) -> Option<u64> {
    std::fs::read_to_string("/proc/self/status")
        .ok()?
        .lines()
        .find_map(|l| l.strip_prefix(field))
        .and_then(|v| v.trim().trim_end_matches(" kB").trim().parse().ok())
}

/// Times every keyword member on every query, `reps` times; on `checked`, each answer is first
/// checked against the forced scan. Prints one line per member and query class (p50 and p95 in
/// ms), then the pending records and bytes and the peak memory the timed reads added.
fn time_reads(store: &Store, label: &str, long: bool, checked: bool, reps: usize) {
    let queries = cost_queries(long);
    if checked {
        for (_, q, phrase) in &queries {
            let o = opts(json!({ "phrase": phrase }));
            same(q, || store.search_keyword_pages(q, &o));
            same(q, || store.search_keyword_chunks(q, &o));
            same(q, || store.count_keyword_pages(q, &o));
        }
    }
    let (records, bytes) = pending_bytes(store);
    let _ = std::fs::write("/proc/self/clear_refs", "5");
    let rss = status_kib("VmRSS:");
    let mut all: Vec<f64> = Vec::new();
    for member in ["pages", "chunks", "count"] {
        for (class, q, phrase) in &queries {
            let o = opts(json!({ "phrase": phrase }));
            let mut ms: Vec<f64> = (0..reps)
                .map(|_| {
                    let start = std::time::Instant::now();
                    match member {
                        "pages" => drop(store.search_keyword_pages(q, &o).unwrap()),
                        "chunks" => drop(store.search_keyword_chunks(q, &o).unwrap()),
                        _ => drop(store.count_keyword_pages(q, &o).unwrap()),
                    }
                    start.elapsed().as_secs_f64() * 1000.0
                })
                .collect();
            all.extend(&ms);
            ms.sort_by(f64::total_cmp);
            let at = |p: f64| nearest_rank(&ms, p);
            eprintln!(
                "READCOST {label} {member} {class}: p50 {:.2} ms p95 {:.2} ms",
                at(0.5),
                at(0.95)
            );
        }
    }
    all.sort_by(f64::total_cmp);
    let at = |p: f64| nearest_rank(&all, p);
    eprintln!(
        "READCOST {label} ALL: p50 {:.2} ms p95 {:.2} ms; pending records {records}, pending \
         bytes {bytes}; peak memory added by the reads {} KiB",
        at(0.5),
        at(0.95),
        match (status_kib("VmHWM:"), rss) {
            (Some(peak), Some(rss)) => peak.saturating_sub(rss).to_string(),
            _ => "not measured".to_string(),
        }
    );
}

/// Read cost of the pending layer (a measurement, ignored in a normal run; run it with
/// `cargo test --release -p gbrain-store --lib -- --ignored --nocapture read_cost`), on a brain
/// of 2,000 imported pages, one writer:
/// - typical: saves of a page and three chunks, one at a time with a slow walk, so the pending
///   records build up partly pre-folded as on a busy brain; timed at 64 pending records (the
///   most the trunk keeps), at `SW_PENDING_LIMIT` (512) and after a full fold of the same
///   records (0), each answer first checked against the forced scan;
/// - widest: 64 and then 512 pending chunk records of the widest shape a write stages, written
///   directly over imported pages (`widest_pending_record`) and queried with long words: `miss`
///   (no record holds a query lexeme: the decode cost) and `hit` (every record holds every query
///   lexeme: every pending chunk is a candidate), then the hit records folded. Timed only (the
///   records do not match the pages' text, so no answer is checked). The three members read
///   chunk postings only.
#[test]
#[ignore]
fn read_cost_with_pending_records_up_to_the_limit() {
    let dir = brain_dir("read-cost");
    let options = OpenOptions {
        keyword_index_builder: false,
        ..OpenOptions::default()
    };
    let store = indexed(Store::open_dir(&dir, options).unwrap());
    assert!(store.occ_stats().is_none());
    for batch in 0..10 {
        let tx = store.begin_transaction(false).unwrap();
        for i in batch * 200..(batch + 1) * 200 {
            page(&tx, &format!("base/p{i}"), &words(i, 200));
        }
        tx.commit_transaction().unwrap();
    }
    // The import's statements staged and stepped; the timed states start from no pending record.
    store.write(|w| super::super::pending::fold_all(w)).unwrap();
    assert_eq!(pending(&store), 0);
    let mut i = 0;
    with_slices(1 << 20, || {
        while pending(&store) < 64 {
            typical_save(&store, i);
            i += 1;
        }
    });
    time_reads(&store, "typical 64", false, true, 30);
    with_slices(1 << 20, || {
        while pending(&store) < SW_PENDING_LIMIT {
            typical_save(&store, i);
            i += 1;
        }
    });
    eprintln!(
        "READCOST typical: {i} saves, {} pending, {} pre-folded keys",
        pending(&store),
        prefolded_keys(&store)
    );
    time_reads(&store, "typical 512", false, true, 30);
    store.write(|w| super::super::pending::fold_all(w)).unwrap();
    assert_eq!(pending(&store), 0);
    time_reads(&store, "typical 0", false, true, 30);
    time_reads(&store, "widest 0", true, false, 30);
    let lexemes = long_lexemes();
    for hit in [false, true] {
        for n in [64u64, SW_PENDING_LIMIT as u64] {
            store
                .write(|w| {
                    for doc in 1..=SW_PENDING_LIMIT as u64 {
                        w.delete(&keys::chunk_pending(doc, 0))?;
                    }
                    for doc in 1..=n {
                        let record =
                            widest_pending_record(&lexemes, keys::KW_CHUNK_POSTING, doc, hit);
                        w.put(&keys::chunk_pending(doc, 0), &record)?;
                    }
                    Ok(())
                })
                .unwrap();
            let shape = if hit { "hit" } else { "miss" };
            time_reads(&store, &format!("widest {shape} {n}"), true, false, 30);
        }
    }
    // The same 512 widest documents folded: the candidate cost a store that keeps no pending
    // record pays for them, so the line above minus this one is the pending layer's own cost.
    store.write(|w| super::super::pending::fold_all(w)).unwrap();
    assert_eq!(pending(&store), 0);
    time_reads(&store, "widest hit 512 folded", true, false, 30);
    drop(store);
    let _ = std::fs::remove_dir_all(&dir);
}
