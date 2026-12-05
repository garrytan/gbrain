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

/// The keyword index checks out against the records, before and after folding every record.
fn assert_consistent(store: &Store) {
    let report = store.keyword_index_verify(None).unwrap();
    assert!(report.ok, "verify: {report:?}");
    let read = store.read().unwrap();
    let mut records = 0;
    for kind in [crate::keys::KW_CHUNK_PENDING, crate::keys::KW_PAGE_PENDING] {
        crate::kv::scan_prefix(&*read, &[crate::keys::TRIGRAM, kind], false, &mut |_, _| {
            records += 1;
            true
        })
        .unwrap();
    }
    assert_eq!(
        pending(store),
        records,
        "the pending count is not the record count"
    );
}

/// Records each kept slice of drains on this thread while `f` runs.
fn with_slices_seen<T>(f: impl FnOnce() -> T) -> (T, super::Drained) {
    let seen = std::rc::Rc::new(std::cell::Cell::new(super::Drained::default()));
    let into = seen.clone();
    super::AFTER_SLICE.with(|h| *h.borrow_mut() = Some(Box::new(move |d| into.set(*d))));
    let out = f();
    super::AFTER_SLICE.with(|h| *h.borrow_mut() = None);
    (out, seen.get())
}

/// Term (a): every slice of the drain is a short transaction: one budgeted pre-fold step, no
/// more units and visits than a single-writer save's step. The longest slice's time is printed.
#[test]
fn every_drain_slice_is_one_budgeted_step() {
    let dir = brain_dir("slices");
    let folded = backlog_brain(&dir);
    let (store, drained) = with_slices_seen(|| Store::open_dir(&dir, options(true)).unwrap());
    eprintln!("drain: {drained:?}");
    assert!(drained.slices > 1, "{drained:?}");
    assert!(
        drained.largest.units <= super::super::prefold::PREFOLD_BUDGET,
        "{drained:?}"
    );
    assert!(
        drained.largest.visits <= super::super::prefold::PREFOLD_VISITS,
        "{drained:?}"
    );
    assert!(
        drained.longest_us < 2_000_000,
        "the longest slice took {} ms",
        drained.longest_us / 1_000
    );
    assert!(pending(&store) <= FOLD_AT);
    assert_consistent(&store);
    store.write(fold_all).unwrap();
    assert!(postings(&store) == folded);
    drop(store);
    let _ = std::fs::remove_dir_all(&dir);
}

/// Term (b): a save another writer makes while a drain runs commits; the drain yields to it
/// (a slice that loses the conflict is dropped and read again) and still ends at the threshold.
#[test]
fn a_save_made_during_the_drain_commits() {
    let dir = brain_dir("during");
    let _ = std::fs::create_dir_all(&dir);
    let kv = crate::open_records_as(&dir, true, true, crate::FORMAT_VERSIONS).unwrap();
    let store = indexed(
        Store::open_kv(
            kv.clone(),
            std::sync::Arc::new(crate::SystemEnv),
            options(true),
        )
        .unwrap(),
    );
    FOLD_AT_OVERRIDE.with(|c| c.set(Some(i64::MAX)));
    let mut i = 0u64;
    while pending(&store) < SW_PENDING_LIMIT - 1 {
        page(&store, &format!("notes/b{i}"), &words(i, 120));
        i += 1;
    }
    let (started_tx, started) = std::sync::mpsc::channel::<()>();
    let drainer = {
        let kv = kv.clone();
        std::thread::spawn(move || {
            let mut sent = false;
            super::AFTER_SLICE.with(|h| {
                *h.borrow_mut() = Some(Box::new(move |_| {
                    if !sent {
                        sent = true;
                        let _ = started_tx.send(());
                    }
                    std::thread::sleep(std::time::Duration::from_millis(2));
                }))
            });
            super::drain(&*kv).unwrap()
        })
    };
    started.recv().unwrap();
    // These saves stage (the override keeps this thread's writes from folding), so each one
    // writes the pending records the drain reads.
    for j in 0..20u64 {
        page(&store, &format!("notes/during{j}"), &words(50_000 + j, 30));
    }
    FOLD_AT_OVERRIDE.with(|c| c.set(None));
    let drained = drainer.join().unwrap();
    eprintln!("drain: {drained:?}");
    for j in 0..20u64 {
        assert!(
            crate::pages::read_page(
                &*store.read().unwrap(),
                "default",
                &format!("notes/during{j}")
            )
            .unwrap()
            .is_some(),
            "save {j} made during the drain is missing"
        );
    }
    assert!(pending(&store) <= FOLD_AT + 40, "{}", pending(&store));
    assert_consistent(&store);
    super::super::index::tests::assert_fresh(&store);
    drop(store);
    drop(kv);
    let _ = std::fs::remove_dir_all(&dir);
}

const CRASH_DIR: &str = "GBRAIN_DRAIN_CRASH_DIR";

/// The child of the crash test: opens the brain in `GBRAIN_DRAIN_CRASH_DIR` with concurrent
/// writers (the open drains it), printing each kept slice and then pausing, until it is killed.
#[test]
#[ignore]
fn drain_crash_child() {
    use std::io::Write;
    let Some(dir) = std::env::var_os(CRASH_DIR) else {
        return;
    };
    super::AFTER_SLICE.with(|h| {
        *h.borrow_mut() = Some(Box::new(|d| {
            let mut out = std::io::stdout();
            writeln!(out, "@@S {}", d.slices).unwrap();
            out.flush().unwrap();
            std::thread::sleep(std::time::Duration::from_millis(200));
        }))
    });
    let _ = Store::open_dir(std::path::Path::new(&dir), options(true));
}

/// Term (c): a process killed after one drain slice leaves a valid brain; the next open goes on
/// draining down to the threshold, and no record is lost or folded twice (the pending count
/// matches the records, verify passes, and a full fold leaves the postings of the backlog).
#[test]
fn a_drain_killed_after_one_slice_resumes_on_the_next_open() {
    use std::io::BufRead;
    let dir = brain_dir("crash");
    let folded = backlog_brain(&dir);
    let mut child = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "keyword::drain::tests::drain_crash_child",
            "--exact",
            "--ignored",
            "--nocapture",
            "--test-threads=1",
            "-q",
        ])
        .env(CRASH_DIR, &dir)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let mut lines = std::io::BufReader::new(child.stdout.take().unwrap()).lines();
    loop {
        let line = lines.next().expect("the child ended early").unwrap();
        if line.starts_with("@@S ") {
            break;
        }
    }
    child.kill().unwrap();
    child.wait().unwrap();
    let kv = crate::open_records_as(&dir, false, false, crate::FORMAT_VERSIONS).unwrap();
    let left = pending_count(&*kv.snapshot().unwrap()).unwrap();
    drop(kv);
    assert!(left > FOLD_AT, "the killed drain finished ({left} pending)");
    let store = Store::open_dir(&dir, options(true)).unwrap();
    assert!(pending(&store) <= FOLD_AT, "{}", pending(&store));
    assert_consistent(&store);
    store.write(fold_all).unwrap();
    assert!(
        postings(&store) == folded,
        "a record was lost or folded twice"
    );
    drop(store);
    let _ = std::fs::remove_dir_all(&dir);
}

/// Term (d), a measurement: the time a concurrent-writer open takes on a full single-writer
/// backlog, against the same brain with nothing pending. Run with `--ignored --nocapture`.
#[test]
#[ignore]
fn drain_open_time() {
    let dir = brain_dir("timing");
    backlog_brain(&dir);
    let copy = dir.with_extension("copy");
    let _ = std::fs::remove_dir_all(&copy);
    std::fs::create_dir_all(&copy).unwrap();
    for entry in std::fs::read_dir(&dir).unwrap() {
        let path = entry.unwrap().path();
        std::fs::copy(&path, copy.join(path.file_name().unwrap())).unwrap();
    }
    let t = std::time::Instant::now();
    let (store, drained) = with_slices_seen(|| Store::open_dir(&dir, options(true)).unwrap());
    let with_backlog = t.elapsed();
    drop(store);
    let kv = crate::open_records_as(&copy, false, false, crate::FORMAT_VERSIONS).unwrap();
    let s = Store::open_kv(kv, std::sync::Arc::new(crate::SystemEnv), options(false)).unwrap();
    s.write(fold_all).unwrap();
    drop(s);
    let t = std::time::Instant::now();
    drop(Store::open_dir(&copy, options(true)).unwrap());
    let without = t.elapsed();
    eprintln!(
        "DRAIN_OPEN_TIME backlog_open_ms={} empty_open_ms={} slices={} longest_slice_ms={}",
        with_backlog.as_millis(),
        without.as_millis(),
        drained.slices,
        drained.longest_us / 1_000
    );
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&copy);
}

/// A drain slice that meets a key another writer holds locked (a save that lost a conflict and
/// runs again with that key locked) gets a retryable conflict on its very first read. The drain
/// drops that slice and reads again once the lock is gone, so the open does not fail and the
/// backlog still drains to the threshold.
#[test]
fn a_locked_pending_count_delays_the_drain_but_does_not_fail_it() {
    let dir = brain_dir("locked");
    let _ = std::fs::create_dir_all(&dir);
    let kv = crate::open_records_as(&dir, true, true, crate::FORMAT_VERSIONS).unwrap();
    let store = indexed(
        Store::open_kv(
            kv.clone(),
            std::sync::Arc::new(crate::SystemEnv),
            options(true),
        )
        .unwrap(),
    );
    FOLD_AT_OVERRIDE.with(|c| c.set(Some(i64::MAX)));
    let mut i = 0u64;
    while pending(&store) < SW_PENDING_LIMIT - 1 {
        page(&store, &format!("notes/b{i}"), &words(i, 120));
        i += 1;
    }
    FOLD_AT_OVERRIDE.with(|c| c.set(None));
    let (held_tx, held) = std::sync::mpsc::channel::<()>();
    let locker = {
        let kv = kv.clone();
        std::thread::spawn(move || {
            let locked: std::collections::BTreeSet<Vec<u8>> =
                [crate::keys::keyword_pending_count()].into_iter().collect();
            let tx = kv.begin_write_locked(&locked).unwrap();
            held_tx.send(()).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(200));
            drop(tx);
        })
    };
    held.recv().unwrap();
    let drained = super::drain(&*kv).expect("a locked key must not fail the drain");
    locker.join().unwrap();
    eprintln!("drain: {drained:?}");
    assert!(drained.conflicts > 0, "the drain met no lock: {drained:?}");
    assert!(pending(&store) <= FOLD_AT, "{}", pending(&store));
    assert_consistent(&store);
    drop(store);
    drop(kv);
    let _ = std::fs::remove_dir_all(&dir);
}
