//! Tests of the backlog drain (`drain.rs`): the first write of a store with concurrent writers
//! that opened a full single-writer backlog folds no more than the threshold.

use serde_json::json;

use super::super::index::tests::{indexed, postings};
use super::super::pending::{FOLD_AT, FOLD_AT_OVERRIDE, SW_PENDING_LIMIT, fold_all, pending_count};
use crate::pages::{PageInput, PutPageOptions};
use crate::{OpenOptions, Store};

/// A fresh directory for one brain.
fn brain_dir(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("gbrain-drain-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    dir
}

fn options(concurrent_writes: bool) -> OpenOptions {
    OpenOptions {
        concurrent_writes,
        keyword_index_builder: false,
        ..OpenOptions::default()
    }
}

fn word(v: u64) -> String {
    let mut v = v % 5_000;
    let mut out = String::from("w");
    for _ in 0..4 {
        out.push(char::from(b'a' + (v % 26) as u8));
        v /= 26;
    }
    out
}

/// `n` words picked by `seed`.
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

pub(super) fn page(store: &Store, slug: &str, body: &str) {
    let input: PageInput = serde_json::from_value(json!({
        "type": "note", "title": format!("Title {slug}"), "compiled_truth": body,
    }))
    .unwrap();
    store
        .put_page(slug, &input, &PutPageOptions::default())
        .unwrap();
}

pub(super) fn pending(store: &Store) -> i64 {
    pending_count(&*store.read().unwrap()).unwrap()
}

/// A closed brain in `dir` holding a full single-writer backlog: at least `SW_PENDING_LIMIT - 1`
/// pending records and no fold. Returns the postings a full fold of it leaves.
pub(super) fn backlog_brain(dir: &std::path::Path) -> std::collections::BTreeMap<Vec<u8>, Vec<u8>> {
    let store = indexed(Store::open_dir(dir, options(true)).unwrap());
    FOLD_AT_OVERRIDE.with(|c| c.set(Some(i64::MAX)));
    let mut i = 0u64;
    while pending(&store) < SW_PENDING_LIMIT - 1 {
        page(&store, &format!("notes/b{i}"), &words(i, 120));
        i += 1;
    }
    FOLD_AT_OVERRIDE.with(|c| c.set(None));
    drop(store);
    // The postings a full fold leaves, read from a copy so the brain itself keeps its backlog.
    let copy = dir.with_extension("folded");
    let _ = std::fs::remove_dir_all(&copy);
    std::fs::create_dir_all(&copy).unwrap();
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_file() {
            std::fs::copy(&path, copy.join(path.file_name().unwrap())).unwrap();
        }
    }
    let store = Store::open_kv(
        crate::open_records_as(&copy, false, false, crate::FORMAT_VERSIONS).unwrap(),
        std::sync::Arc::new(crate::SystemEnv),
        options(false),
    )
    .unwrap();
    store.write(fold_all).unwrap();
    let folded = postings(&store);
    drop(store);
    let _ = std::fs::remove_dir_all(&copy);
    folded
}

/// K8m, the fail-first test: a store with concurrent writers that opens a brain with a full
/// single-writer backlog folds at most the threshold's worth of records in its first write (the
/// open drains the rest), not the whole backlog in one commit. The postings end as a full fold of
/// the backlog leaves them.
#[test]
fn the_first_concurrent_write_after_a_full_backlog_folds_at_most_the_threshold() {
    let dir = brain_dir("first-write");
    let folded = backlog_brain(&dir);
    let store = Store::open_dir(&dir, options(true)).unwrap();
    assert!(store.occ_stats().is_some());
    let before = pending(&store);
    page(&store, "notes/first", &words(99_999, 8));
    let after = pending(&store);
    let folded_by_first_write = before + 1 - after;
    assert!(
        folded_by_first_write <= FOLD_AT,
        "the first concurrent write folded {folded_by_first_write} records ({before} pending at open)"
    );
    store.write(fold_all).unwrap();
    let mut now = postings(&store);
    // The first write's own page is not in the backlog.
    now.retain(|k, _| folded.contains_key(k));
    assert!(
        now == folded,
        "the postings differ from a full fold of the backlog"
    );
    drop(store);
    let _ = std::fs::remove_dir_all(&dir);
}
