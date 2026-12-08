//! How an open that keeps the format number (`OpenOptions::keep_seed_format`, the seed's resume open) classes a brain
//! directory before it writes anything: empty-fresh (set up as a new brain), healthy-current (opened), an older store
//! (`format_upgrade_refused`, in `format_tests.rs`), a store another handle holds (`store_locked`), and every other store
//! (`store_corrupt`, or `format_unknown` for a well-formed format this build does not open). A generated matrix of damaged
//! stores checks each class alone and in pairs, with and without the concurrent-writes layer, clean and as a crash left
//! it, and checks that a refused open changed no record, no commit sequence and no `FORMAT`.

use crate::format::{FORMAT_FILE, FORMAT_VERSION, RECORDS_FILE};
use crate::kv::{Kv, KvRead, KvWrite};
use crate::redb_kv::RedbKv;
use crate::{OpenOptions, Store, keys};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

/// The record table of a record file, as `redb_kv` names it. The tests edit the file through redb itself, below the
/// key-value layer, so they can write what no store write can: a key the layer keeps for itself, a commit sequence of
/// their choosing, another table.
const KV_TABLE: redb::TableDefinition<&[u8], &[u8]> = redb::TableDefinition::new("kv");
/// The commit sequence key and its encoding (`redb_kv::SEQ_KEY`, 8 bytes big-endian).
const SEQ_KEY: &[u8] = b"M\0seq";
const OTHER_BRAIN: &str = "00000000-0000-4000-8000-000000000000";

type Entries = Vec<(Vec<u8>, Vec<u8>)>;

fn fresh_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("gbrain-kept-class-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    dir.join("brain")
}

fn clean(dir: &Path) {
    let _ = fs::remove_dir_all(dir.parent().unwrap());
}

fn keep_options(concurrent_writes: bool) -> OpenOptions {
    OpenOptions {
        keep_seed_format: true,
        concurrent_writes,
        ..OpenOptions::default()
    }
}

/// Runs `edit` on the record table of the closed record file at `path` (created when missing) in one redb commit. The
/// commit sequence changes only when `edit` writes it.
fn raw_edit(path: &Path, edit: impl FnOnce(&mut redb::Table<&[u8], &[u8]>)) {
    let db = redb::Database::builder().create(path).unwrap();
    let tx = db.begin_write().unwrap();
    {
        let mut table = tx.open_table(KV_TABLE).unwrap();
        edit(&mut table);
    }
    tx.commit().unwrap();
}

/// Every entry of the record table of the record file at `path`, the commit sequence and the keys a scan never reaches
/// included, read without a write. `None` when the file is missing, is not a redb file or has no record table. A file
/// a crash left open gets redb's recovery first (pages, no entry).
fn raw_entries(path: &Path) -> Option<Entries> {
    if !path.is_file() {
        return None;
    }
    let db = match redb::Database::builder().open_read_only(path) {
        Ok(db) => db,
        Err(redb::DatabaseError::RepairAborted) => {
            drop(redb::Database::builder().open(path).ok()?);
            redb::Database::builder().open_read_only(path).ok()?
        }
        Err(_) => return None,
    };
    let tx = redb::ReadableDatabase::begin_read(&db).ok()?;
    let table = tx.open_table(KV_TABLE).ok()?;
    let mut out = Vec::new();
    for item in redb::ReadableTable::iter(&table).unwrap() {
        let (k, v) = item.unwrap();
        out.push((k.value().to_vec(), v.value().to_vec()));
    }
    Some(out)
}

/// `FORMAT` as it is on disk: its bytes, `Some(None)` for a directory in its place, `None` when it is missing.
fn format_state(dir: &Path) -> Option<Option<Vec<u8>>> {
    let path = dir.join(FORMAT_FILE);
    if path.is_dir() {
        Some(None)
    } else {
        fs::read(path).ok().map(Some)
    }
}

/// Copies the brain directory `dir` to `name` while a writable redb handle holds its record file, so the copy needs
/// redb's recovery, as a crash leaves it. `FORMAT` is copied as it is (a file, a directory or nothing).
fn crash_left_copy(dir: &Path, name: &str) -> PathBuf {
    let copy = fresh_dir(name);
    fs::create_dir_all(&copy).unwrap();
    let records = dir.join(RECORDS_FILE);
    let held = redb::Database::builder().open(&records).unwrap();
    fs::copy(&records, copy.join(RECORDS_FILE)).unwrap();
    drop(held);
    match format_state(dir) {
        Some(Some(bytes)) => fs::write(copy.join(FORMAT_FILE), bytes).unwrap(),
        Some(None) => fs::create_dir_all(copy.join(FORMAT_FILE)).unwrap(),
        None => {}
    }
    assert!(
        matches!(
            redb::Database::builder().open_read_only(copy.join(RECORDS_FILE)),
            Err(redb::DatabaseError::RepairAborted)
        ),
        "the copy must need redb's recovery"
    );
    copy
}

/// A record file that holds only the commit sequence at 0, as a store snapshot copy of an empty store leaves it
/// (`RedbSink::finish(0)`), is empty: an open that keeps the format number sets it up as a new brain. Before, the
/// read-only look counted the sequence key as a record and refused the healthy, empty store with `store_corrupt`.
#[test]
fn an_open_that_keeps_the_format_number_sets_up_a_file_holding_only_a_commit_sequence_of_zero() {
    for concurrent_writes in [false, true] {
        let dir = fresh_dir(&format!("seq-zero-{concurrent_writes}"));
        fs::create_dir_all(&dir).unwrap();
        crate::redb_kv::RedbSink::create_path(&dir.join(RECORDS_FILE))
            .unwrap()
            .finish(0)
            .unwrap();
        assert_eq!(
            raw_entries(&dir.join(RECORDS_FILE)).unwrap(),
            vec![(SEQ_KEY.to_vec(), 0u64.to_be_bytes().to_vec())]
        );
        let store = Store::open_dir(&dir, keep_options(concurrent_writes)).unwrap_or_else(|e| {
            panic!("concurrent {concurrent_writes}: {}: {}", e.code, e.message)
        });
        assert!(store.info().created);
        assert_eq!(store.info().format_version, FORMAT_VERSION);
        drop(store);
        clean(&dir);
    }
}

/// A record file on which another handle commits between the open's look and its write. With a commit that leaves no
/// record (an empty one moves the commit sequence too), the store is no longer empty: the open must read the sequence
/// inside its write, and refuse.
struct CommitsBeforeTheWrite {
    inner: Arc<dyn Kv>,
    fired: AtomicBool,
    /// Writes a stray record in one commit and deletes it in the next, instead of one empty commit: the
    /// concurrent-writes layer commits nothing for a write with no change, so its sequence moves only this way.
    put_then_delete: bool,
}

impl CommitsBeforeTheWrite {
    fn commit_once(&self) -> crate::error::Result<()> {
        if self.fired.swap(true, Ordering::SeqCst) {
            return Ok(());
        }
        if self.put_then_delete {
            let mut tx = self.inner.begin_write()?;
            tx.put(b"stray", b"1")?;
            tx.commit()?;
            let mut tx = self.inner.begin_write()?;
            tx.delete(b"stray")?;
            tx.commit()?;
        } else {
            self.inner.begin_write()?.commit()?;
        }
        Ok(())
    }
}

impl Kv for CommitsBeforeTheWrite {
    fn snapshot(&self) -> crate::error::Result<Box<dyn KvRead>> {
        self.inner.snapshot()
    }
    fn versioned_snapshot(&self) -> crate::error::Result<(Box<dyn KvRead + Send>, u64)> {
        self.inner.versioned_snapshot()
    }
    fn begin_write(&self) -> crate::error::Result<Box<dyn KvWrite>> {
        self.commit_once()?;
        self.inner.begin_write()
    }
    fn begin_write_exclusive(&self) -> crate::error::Result<Box<dyn KvWrite>> {
        self.commit_once()?;
        self.inner.begin_write_exclusive()
    }
    fn version(&self) -> crate::error::Result<u64> {
        self.inner.version()
    }
}

/// An open that keeps the format number reads the commit sequence inside the write that would set the store up: a
/// commit that another writer on the same records makes just before that write, and that leaves no record, makes the
/// store one with a commit and no format record, which is damaged (`store_corrupt`), and nothing is written. Before, the
/// open read the sequence before its write began and set the store up as a new brain.
#[test]
fn an_open_that_keeps_the_format_number_reads_the_commit_sequence_inside_its_write() {
    let dir = fresh_dir("sequence-inside-write");
    fs::create_dir_all(&dir).unwrap();
    let inner = Arc::new(RedbKv::open_path(&dir.join(RECORDS_FILE)).unwrap());
    let kv = Arc::new(CommitsBeforeTheWrite {
        inner: inner.clone(),
        fired: AtomicBool::new(false),
        put_then_delete: false,
    });
    let error = Store::open_kv(kv, Arc::new(crate::SystemEnv), keep_options(false))
        .err()
        .expect("set up a store another writer committed to as a new brain");
    assert_eq!(error.code, crate::error::STORE_CORRUPT, "{}", error.message);
    assert_eq!(
        inner.version().unwrap(),
        1,
        "only the other writer's commit"
    );
    assert!(
        inner
            .snapshot()
            .unwrap()
            .get(&keys::meta("format"))
            .unwrap()
            .is_none()
    );
    drop(inner);
    clean(&dir);
}

/// The same check with the concurrent-writes layer (`GBRAIN_RUST_CONCURRENT_WRITES=1`, `OccKv`): another writer's
/// commits just before the open's exclusive write leave no record but move the commit sequence, so the open refuses
/// with `store_corrupt` and writes nothing. The open reads the sequence inside `begin_write_exclusive`, where the
/// layer has published every commit queued before it.
#[test]
fn an_open_that_keeps_the_format_number_reads_the_commit_sequence_inside_its_concurrent_write() {
    let dir = fresh_dir("sequence-inside-concurrent-write");
    fs::create_dir_all(&dir).unwrap();
    let inner: Arc<dyn Kv> = Arc::new(
        crate::occ_kv::OccKv::new(RedbKv::open_path(&dir.join(RECORDS_FILE)).unwrap()).unwrap(),
    );
    let kv = Arc::new(CommitsBeforeTheWrite {
        inner: inner.clone(),
        fired: AtomicBool::new(false),
        put_then_delete: true,
    });
    let error = Store::open_kv(kv, Arc::new(crate::SystemEnv), keep_options(true))
        .err()
        .expect("set up a store another writer committed to as a new brain");
    assert_eq!(error.code, crate::error::STORE_CORRUPT, "{}", error.message);
    assert_eq!(
        inner.version().unwrap(),
        2,
        "only the other writer's two commits"
    );
    let snapshot = inner.snapshot().unwrap();
    assert!(snapshot.get(&keys::meta("format")).unwrap().is_none());
    assert!(snapshot.get(b"stray").unwrap().is_none());
    drop(snapshot);
    drop(inner);
    clean(&dir);
}

/// An open that keeps the format number classes the store from one read of it. When another opener sets the empty store
/// up as a brain after that read and before the writable open, the writable open finds the new brain healthy and opens
/// it; when another writer leaves a stray record there instead, it refuses with `store_corrupt` and writes nothing.
/// Before, the open read the format record and the rest of the store in two reads, and refused the healthy new brain
/// another opener set up between them.
#[test]
fn an_open_that_keeps_the_format_number_classes_the_store_from_one_read() {
    for (concurrent_writes, set_up) in [(false, true), (true, true), (false, false), (true, false)]
    {
        let case =
            format!("concurrent {concurrent_writes}, another opener sets the brain up {set_up}");
        let dir = fresh_dir(&format!("one-read-{concurrent_writes}-{set_up}"));
        fs::create_dir_all(&dir).unwrap();
        drop(RedbKv::open_path(&dir.join(RECORDS_FILE)).unwrap());
        let other = dir.clone();
        crate::AFTER_KEPT_LOOK.with(|hook| {
            *hook.borrow_mut() = Some(Box::new(move || {
                if set_up {
                    drop(Store::open_dir(&other, OpenOptions::default()).unwrap());
                } else {
                    raw_edit(&other.join(RECORDS_FILE), |t| {
                        t.insert(keys::meta("test/stray").as_slice(), b"kept".as_slice())
                            .unwrap();
                    });
                }
            }));
        });
        let opened = Store::open_dir(&dir, keep_options(concurrent_writes));
        crate::AFTER_KEPT_LOOK
            .with(|hook| assert!(hook.borrow().is_none(), "{case}: the seam ran"));
        if set_up {
            let store = opened.unwrap_or_else(|e| panic!("{case}: {}: {}", e.code, e.message));
            assert!(!store.info().created, "{case}");
        } else {
            let error = opened.err().unwrap_or_else(|| panic!("{case}: opened"));
            assert_eq!(
                error.code,
                crate::error::STORE_CORRUPT,
                "{case}: {}",
                error.message
            );
            assert_eq!(
                raw_entries(&dir.join(RECORDS_FILE)).unwrap(),
                vec![(keys::meta("test/stray"), b"kept".to_vec())],
                "{case}"
            );
            assert!(!dir.join(FORMAT_FILE).exists(), "{case}");
        }
        clean(&dir);
    }
}

/// A store another handle holds is `store_locked` to an open that keeps the format number, empty or not, and the open
/// changes no entry.
#[test]
fn an_open_that_keeps_the_format_number_refuses_a_held_store_as_locked() {
    for (concurrent_writes, empty) in [(false, false), (true, false), (false, true), (true, true)] {
        let case = format!("concurrent {concurrent_writes}, empty {empty}");
        let dir = fresh_dir(&format!("locked-{concurrent_writes}-{empty}"));
        if empty {
            fs::create_dir_all(&dir).unwrap();
            drop(RedbKv::open_path(&dir.join(RECORDS_FILE)).unwrap());
        } else {
            drop(Store::open_dir(&dir, OpenOptions::default()).unwrap());
        }
        let before = raw_entries(&dir.join(RECORDS_FILE));
        let format_before = format_state(&dir);
        let held = RedbKv::open_existing_path(&dir.join(RECORDS_FILE)).unwrap();
        let error = Store::open_dir(&dir, keep_options(concurrent_writes))
            .err()
            .unwrap_or_else(|| panic!("{case}: opened a held store"));
        assert_eq!(
            error.code,
            crate::error::STORE_LOCKED,
            "{case}: {}",
            error.message
        );
        drop(held);
        assert_eq!(raw_entries(&dir.join(RECORDS_FILE)), before, "{case}");
        assert_eq!(format_state(&dir), format_before, "{case}");
        clean(&dir);
    }
}

/// A writer holds the record file when the open's first read-only look runs, then stops without closing it, as a crash
/// does, before the look tries again. The file then needs redb's recovery and is not damaged: the open recovers it and
/// opens the healthy store. Before, the second try mapped redb's `RepairAborted` to `store_corrupt`.
#[test]
fn an_open_that_keeps_the_format_number_recovers_a_store_whose_writer_crashed_between_two_looks() {
    for concurrent_writes in [false, true] {
        let case = format!("concurrent {concurrent_writes}");
        let healthy = fresh_dir(&format!("retry-healthy-{concurrent_writes}"));
        drop(Store::open_dir(&healthy, OpenOptions::default()).unwrap());
        let crashed = crash_left_copy(&healthy, &format!("retry-crashed-{concurrent_writes}"));
        let dir = fresh_dir(&format!("retry-{concurrent_writes}"));
        fs::create_dir_all(&dir).unwrap();
        fs::copy(healthy.join(FORMAT_FILE), dir.join(FORMAT_FILE)).unwrap();
        fs::copy(healthy.join(RECORDS_FILE), dir.join(RECORDS_FILE)).unwrap();
        let held = redb::Database::builder()
            .open(dir.join(RECORDS_FILE))
            .unwrap();
        let (from, to) = (crashed.join(RECORDS_FILE), dir.join(RECORDS_FILE));
        crate::redb_kv::BEFORE_LOOK_RETRY.with(|hook| {
            *hook.borrow_mut() = Some(Box::new(move || {
                drop(held);
                fs::rename(&from, &to).unwrap();
            }));
        });
        let opened = Store::open_dir(&dir, keep_options(concurrent_writes));
        let ran = crate::redb_kv::BEFORE_LOOK_RETRY.with(|hook| hook.borrow_mut().take().is_none());
        assert!(ran, "{case}: the first look did not see the writer's lock");
        let store = opened.unwrap_or_else(|e| panic!("{case}: refused {}: {}", e.code, e.message));
        assert!(!store.info().created, "{case}");
        drop(store);
        for d in [&healthy, &crashed, &dir] {
            clean(d);
        }
    }
}

/// The open's look finds the record file crash-left and runs redb's recovery; then another writer opens the recovered
/// file and crashes again before the look reads it. The look reads the file through the handle that recovered it, so the
/// second crash does not reach it: the open opens the healthy store (its writable open recovers the file again). Before,
/// the look closed the recovered file and opened it once more, met redb's `RepairAborted`, and refused with
/// `store_corrupt`.
#[test]
fn an_open_that_keeps_the_format_number_reads_a_recovered_store_through_the_handle_that_recovered_it()
 {
    for concurrent_writes in [false, true] {
        let case = format!("concurrent {concurrent_writes}");
        let healthy = fresh_dir(&format!("recovered-healthy-{concurrent_writes}"));
        drop(Store::open_dir(&healthy, OpenOptions::default()).unwrap());
        let dir = crash_left_copy(&healthy, &format!("recovered-{concurrent_writes}"));
        let again = crash_left_copy(&healthy, &format!("recovered-again-{concurrent_writes}"));
        let (from, to) = (again.join(RECORDS_FILE), dir.join(RECORDS_FILE));
        crate::redb_kv::AFTER_LOOK_RECOVERY.with(|hook| {
            *hook.borrow_mut() = Some(Box::new(move || fs::rename(&from, &to).unwrap()));
        });
        let opened = Store::open_dir(&dir, keep_options(concurrent_writes));
        let ran =
            crate::redb_kv::AFTER_LOOK_RECOVERY.with(|hook| hook.borrow_mut().take().is_none());
        assert!(ran, "{case}: the look did not run redb's recovery");
        let store = opened.unwrap_or_else(|e| panic!("{case}: refused {}: {}", e.code, e.message));
        assert!(!store.info().created, "{case}");
        drop(store);
        for d in [&healthy, &dir, &again] {
            clean(d);
        }
    }
}

/// Where a restore puts another store in the place of the record file during an open that keeps the format number.
#[derive(Clone, Copy, Debug)]
enum SwapAt {
    /// After the look ran redb's recovery on a file a crash left, before it reads it.
    AfterRecovery,
    /// After a read-only look classed the store, before the writable open.
    AfterReadOnlyLook,
    /// After the look's read-only open met redb's `RepairAborted`, before the recovery opens the file.
    BeforeRecovery,
}

/// A clean, closed store whose format record and `FORMAT` say format `version` (an older build's, or a newer one this
/// build does not open), in a new directory.
fn store_at_format(name: &str, version: u32) -> PathBuf {
    let dir = fresh_dir(name);
    drop(Store::open_dir(&dir, OpenOptions::default()).unwrap());
    let kv = RedbKv::open_existing_path(&dir.join(RECORDS_FILE)).unwrap();
    let mut tx = kv.begin_write().unwrap();
    let mut stored: serde_json::Value =
        serde_json::from_slice(&tx.get(&keys::meta("format")).unwrap().unwrap()).unwrap();
    stored["format_version"] = version.into();
    tx.put(&keys::meta("format"), &serde_json::to_vec(&stored).unwrap())
        .unwrap();
    tx.commit().unwrap();
    drop(kv);
    let mut json: serde_json::Value =
        serde_json::from_slice(&fs::read(dir.join(FORMAT_FILE)).unwrap()).unwrap();
    json["format_version"] = version.into();
    fs::write(
        dir.join(FORMAT_FILE),
        serde_json::to_vec_pretty(&json).unwrap(),
    )
    .unwrap();
    dir
}

/// A restore puts a clean older store (format 20) in the place of the brain while an open that keeps the format number
/// runs: after the look's recovery, after a read-only look, or between the look's `RepairAborted` and its recovery. The
/// open refuses the older store with `format_upgrade_refused` and never opens it for writing: its record file and its
/// `FORMAT` keep every byte. Before, the writable open (or the recovery) opened the record file again by its path,
/// reached the restored file, and closed it for writing (redb's allocator pages) before the refusal. Unix only: off Unix
/// the open does not tell one file from another (`redb_kv::FileId`).
#[cfg(unix)]
#[test]
fn an_open_that_keeps_the_format_number_never_opens_a_store_a_restore_puts_in_place_for_writing() {
    let mut failures = Vec::new();
    for swap in [
        SwapAt::AfterRecovery,
        SwapAt::AfterReadOnlyLook,
        SwapAt::BeforeRecovery,
    ] {
        for concurrent_writes in [false, true] {
            let case = format!("{swap:?}, concurrent {concurrent_writes}");
            let name = format!("swap-{swap:?}-{concurrent_writes}");
            let healthy = fresh_dir(&format!("{name}-healthy"));
            drop(Store::open_dir(&healthy, OpenOptions::default()).unwrap());
            let dir = match swap {
                SwapAt::AfterReadOnlyLook => healthy.clone(),
                SwapAt::AfterRecovery | SwapAt::BeforeRecovery => {
                    crash_left_copy(&healthy, &format!("{name}-crashed"))
                }
            };
            let older = store_at_format(&format!("{name}-older"), 20);
            let records_want = fs::read(older.join(RECORDS_FILE)).unwrap();
            let format_want = fs::read(older.join(FORMAT_FILE)).unwrap();
            let (from, to) = (older.clone(), dir.clone());
            let restore: Box<dyn FnOnce()> = Box::new(move || {
                fs::rename(from.join(FORMAT_FILE), to.join(FORMAT_FILE)).unwrap();
                fs::rename(from.join(RECORDS_FILE), to.join(RECORDS_FILE)).unwrap();
            });
            match swap {
                SwapAt::AfterRecovery => crate::redb_kv::AFTER_LOOK_RECOVERY
                    .with(|hook| *hook.borrow_mut() = Some(restore)),
                SwapAt::AfterReadOnlyLook => {
                    crate::AFTER_KEPT_LOOK.with(|hook| *hook.borrow_mut() = Some(restore))
                }
                SwapAt::BeforeRecovery => crate::redb_kv::BEFORE_LOOK_RECOVERY
                    .with(|hook| *hook.borrow_mut() = Some(restore)),
            }
            let opened = Store::open_dir(&dir, keep_options(concurrent_writes));
            let ran = match swap {
                SwapAt::AfterRecovery => crate::redb_kv::AFTER_LOOK_RECOVERY
                    .with(|hook| hook.borrow_mut().take().is_none()),
                SwapAt::AfterReadOnlyLook => {
                    crate::AFTER_KEPT_LOOK.with(|hook| hook.borrow_mut().take().is_none())
                }
                SwapAt::BeforeRecovery => crate::redb_kv::BEFORE_LOOK_RECOVERY
                    .with(|hook| hook.borrow_mut().take().is_none()),
            };
            let mut wrong = Vec::new();
            if !ran {
                wrong.push("the restore did not run".to_string());
            }
            match opened {
                Ok(_) => wrong.push("opened the older store".to_string()),
                Err(e) if e.code != crate::error::FORMAT_UPGRADE_REFUSED => {
                    wrong.push(format!("refused {}: {}", e.code, e.message))
                }
                Err(_) => {}
            }
            if fs::read(dir.join(RECORDS_FILE)).unwrap() != records_want {
                wrong.push("the restored record file's bytes changed".to_string());
            }
            if fs::read(dir.join(FORMAT_FILE)).unwrap() != format_want {
                wrong.push("the restored FORMAT changed".to_string());
            }
            if !wrong.is_empty() {
                failures.push(format!("{case}: {}", wrong.join("; ")));
            }
            for d in [&healthy, &dir, &older] {
                clean(d);
            }
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

/// A restore puts a newer store (a format this build does not open) in the place of a crash-left brain after the look's
/// read-only open met redb's `RepairAborted` and before its recovery; the newer store was also left by a crash. The open
/// reads `FORMAT` again before it looks at the new file, so it refuses the newer store with `format_unknown` and never
/// runs redb's recovery on it: its record file keeps every byte. Before, the look started over on the new file without
/// reading `FORMAT` again, recovered it (redb's allocator pages) and only then refused it from its format record. Unix
/// only (`redb_kv::FileId`).
#[cfg(unix)]
#[test]
fn an_open_that_keeps_the_format_number_reads_format_again_before_it_looks_at_a_store_a_restore_puts_in_place()
 {
    let mut failures = Vec::new();
    for concurrent_writes in [false, true] {
        let case = format!("concurrent {concurrent_writes}");
        let name = format!("newer-swap-{concurrent_writes}");
        let healthy = fresh_dir(&format!("{name}-healthy"));
        drop(Store::open_dir(&healthy, OpenOptions::default()).unwrap());
        let dir = crash_left_copy(&healthy, &format!("{name}-crashed"));
        let newer_clean = store_at_format(&format!("{name}-newer-clean"), 9_999);
        let newer = crash_left_copy(&newer_clean, &format!("{name}-newer"));
        let records_want = fs::read(newer.join(RECORDS_FILE)).unwrap();
        let format_want = fs::read(newer.join(FORMAT_FILE)).unwrap();
        let (from, to) = (newer.clone(), dir.clone());
        crate::redb_kv::BEFORE_LOOK_RECOVERY.with(|hook| {
            *hook.borrow_mut() = Some(Box::new(move || {
                fs::rename(from.join(FORMAT_FILE), to.join(FORMAT_FILE)).unwrap();
                fs::rename(from.join(RECORDS_FILE), to.join(RECORDS_FILE)).unwrap();
            }))
        });
        let opened = Store::open_dir(&dir, keep_options(concurrent_writes));
        let mut wrong = Vec::new();
        if crate::redb_kv::BEFORE_LOOK_RECOVERY.with(|hook| hook.borrow_mut().take().is_some()) {
            wrong.push("the restore did not run".to_string());
        }
        match opened {
            Ok(_) => wrong.push("opened the newer store".to_string()),
            Err(e) if e.code != crate::error::FORMAT_UNKNOWN => {
                wrong.push(format!("refused {}: {}", e.code, e.message))
            }
            Err(_) => {}
        }
        if fs::read(dir.join(RECORDS_FILE)).unwrap() != records_want {
            wrong.push("the newer record file's bytes changed".to_string());
        }
        if fs::read(dir.join(FORMAT_FILE)).unwrap() != format_want {
            wrong.push("the newer FORMAT changed".to_string());
        }
        if !wrong.is_empty() {
            failures.push(format!("{case}: {}", wrong.join("; ")));
        }
        for d in [&healthy, &dir, &newer_clean, &newer] {
            clean(d);
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

/// A restore empties the record file in place (the same file, truncated) after the open checked that it holds bytes and
/// before redb opens it for writing: in the look's recovery of a crash-left file, or in the writable open of a clean one.
/// redb never sets up a new database in the emptied file: the open looks again, finds a record file with no byte beside
/// `FORMAT`, refuses it with `store_corrupt`, and the file stays empty. Before, redb's open set up a new database in it
/// first. Unix only, with the other swap tests.
#[cfg(unix)]
#[test]
fn an_open_that_keeps_the_format_number_never_sets_up_a_database_in_a_record_file_a_restore_empties()
 {
    let mut failures = Vec::new();
    for crash_left in [true, false] {
        for concurrent_writes in [false, true] {
            let case = format!("crash-left {crash_left}, concurrent {concurrent_writes}");
            let name = format!("emptied-{crash_left}-{concurrent_writes}");
            let healthy = fresh_dir(&format!("{name}-healthy"));
            drop(Store::open_dir(&healthy, OpenOptions::default()).unwrap());
            let dir = if crash_left {
                crash_left_copy(&healthy, &format!("{name}-crashed"))
            } else {
                healthy.clone()
            };
            let records = dir.join(RECORDS_FILE);
            let target = records.clone();
            crate::redb_kv::AFTER_SAME_FILE_CHECK.with(|hook| {
                *hook.borrow_mut() = Some(Box::new(move || {
                    fs::OpenOptions::new()
                        .write(true)
                        .open(&target)
                        .unwrap()
                        .set_len(0)
                        .unwrap();
                }))
            });
            let opened = Store::open_dir(&dir, keep_options(concurrent_writes));
            let mut wrong = Vec::new();
            if crate::redb_kv::AFTER_SAME_FILE_CHECK.with(|hook| hook.borrow_mut().take().is_some())
            {
                wrong.push("the restore did not run".to_string());
            }
            match opened {
                Ok(_) => wrong.push("opened the emptied store".to_string()),
                Err(e) if e.code != crate::error::STORE_CORRUPT => {
                    wrong.push(format!("refused {}: {}", e.code, e.message))
                }
                Err(_) => {}
            }
            let len = fs::metadata(&records).unwrap().len();
            if len != 0 {
                wrong.push(format!("the emptied record file holds {len} bytes"));
            }
            if !wrong.is_empty() {
                failures.push(format!("{case}: {}", wrong.join("; ")));
            }
            for d in [&healthy, &dir] {
                clean(d);
            }
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

/// A plain open does not look before it opens: none of the seams of the look of an open that keeps the format number
/// runs, and it opens the record file at its path as before.
#[test]
fn a_plain_open_checks_seed_context_without_running_kept_classification() {
    for concurrent_writes in [false, true] {
        let case = format!("concurrent {concurrent_writes}");
        let healthy = fresh_dir(&format!("plain-no-look-{concurrent_writes}"));
        drop(Store::open_dir(&healthy, OpenOptions::default()).unwrap());
        let dir = crash_left_copy(
            &healthy,
            &format!("plain-no-look-crashed-{concurrent_writes}"),
        );
        crate::redb_kv::BEFORE_LOOK_RECOVERY
            .with(|hook| *hook.borrow_mut() = Some(Box::new(|| {})));
        crate::redb_kv::AFTER_LOOK_RECOVERY.with(|hook| *hook.borrow_mut() = Some(Box::new(|| {})));
        crate::AFTER_KEPT_LOOK.with(|hook| *hook.borrow_mut() = Some(Box::new(|| {})));
        let options = OpenOptions {
            concurrent_writes,
            ..OpenOptions::default()
        };
        let store = Store::open_dir(&dir, options)
            .unwrap_or_else(|e| panic!("{case}: refused {}: {}", e.code, e.message));
        assert!(!store.info().created, "{case}");
        drop(store);
        let untouched = [
            crate::redb_kv::BEFORE_LOOK_RECOVERY.with(|hook| hook.borrow_mut().take().is_some()),
            crate::redb_kv::AFTER_LOOK_RECOVERY.with(|hook| hook.borrow_mut().take().is_some()),
            crate::AFTER_KEPT_LOOK.with(|hook| hook.borrow_mut().take().is_some()),
        ];
        assert_eq!(
            untouched,
            [false, false, true],
            "{case}: admission recovers the read-only look but never runs kept classification"
        );
        for d in [&healthy, &dir] {
            clean(d);
        }
    }
}

/// A directory in the place of `FORMAT` is `store_io` for a plain open, as before this build, and `store_corrupt` for an
/// open that keeps the format number; neither open writes. Before, the plain open reported it as `format_unknown`.
#[test]
fn a_format_directory_is_store_io_for_a_plain_open_and_store_corrupt_for_an_open_that_keeps_the_format_number()
 {
    let dir = fresh_dir("format-directory");
    drop(Store::open_dir(&dir, OpenOptions::default()).unwrap());
    fs::remove_file(dir.join(FORMAT_FILE)).unwrap();
    fs::create_dir_all(dir.join(FORMAT_FILE)).unwrap();
    let before = raw_entries(&dir.join(RECORDS_FILE));
    let bytes_before = fs::read(dir.join(RECORDS_FILE)).unwrap();
    for (options, code) in [
        (OpenOptions::default(), crate::error::STORE_IO),
        (keep_options(false), crate::error::STORE_CORRUPT),
        (keep_options(true), crate::error::STORE_CORRUPT),
    ] {
        let case = format!(
            "keep {}, concurrent {}",
            options.keep_seed_format, options.concurrent_writes
        );
        let error = Store::open_dir(&dir, options)
            .err()
            .unwrap_or_else(|| panic!("{case}: opened"));
        assert_eq!(error.code, code, "{case}: {}", error.message);
        assert_eq!(raw_entries(&dir.join(RECORDS_FILE)), before, "{case}");
        assert!(
            fs::read(dir.join(RECORDS_FILE)).unwrap() == bytes_before,
            "{case}: the record file's bytes changed"
        );
        assert!(dir.join(FORMAT_FILE).is_dir(), "{case}");
    }
    clean(&dir);
}

/// With `create_missing` false too, a `FORMAT` file with no record file is damaged: `store_corrupt`, not `store_missing`,
/// and nothing is created. Before, the missing record file was reported first.
#[test]
fn an_open_that_keeps_the_format_number_refuses_a_format_file_without_records_when_it_creates_nothing()
 {
    for concurrent_writes in [false, true] {
        let dir = fresh_dir(&format!("format-no-records-{concurrent_writes}"));
        drop(Store::open_dir(&dir, OpenOptions::default()).unwrap());
        fs::remove_file(dir.join(RECORDS_FILE)).unwrap();
        let format_before = format_state(&dir);
        let options = OpenOptions {
            create_missing: false,
            ..keep_options(concurrent_writes)
        };
        let error = Store::open_dir(&dir, options).err().expect("opened");
        assert_eq!(error.code, crate::error::STORE_CORRUPT, "{}", error.message);
        assert!(!dir.join(RECORDS_FILE).exists());
        assert_eq!(format_state(&dir), format_before);
        clean(&dir);
    }
}

// The generated matrix. A case is a base store (empty or healthy) with one or two changes to distinct parts of it, run
// with and without the concurrent-writes layer, and also as a crash left it when its record file is a redb file.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Base {
    /// A record file with an empty record table, no commit and no `FORMAT`: what an open sets up as a new brain.
    Empty,
    /// A brain a plain open of this build set up and closed: at this build's format, with a commit and `FORMAT`.
    Healthy,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Part {
    Format,
    RecordsFile,
    Tables,
    Sequence,
    FormatRecord,
    Config,
    Marks,
    Other,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Change {
    // `FORMAT`.
    FormatAbsent,
    /// `FORMAT` of a healthy brain of this build (the empty base gets one copied from another brain).
    FormatPresent,
    FormatNoBytes,
    FormatNotJson,
    FormatBadUtf8,
    FormatNoVersion,
    FormatDirectory,
    FormatOtherBrain,
    FormatNewer,
    // The record file.
    RecordsAbsent,
    RecordsNoBytes,
    RecordsGarbage,
    RecordsDirectory,
    /// A redb file with no table.
    RecordsTableless,
    // Its tables.
    AnotherTable,
    // The commit sequence.
    SequenceZero,
    SequenceFive,
    SequenceGarbage,
    // The format record.
    FormatRecordAbsent,
    /// A format record of this build (the empty base gets one with no commit).
    FormatRecordPresent,
    FormatRecordGarbage,
    FormatRecordNoVersion,
    FormatRecordNewer,
    // `config.version`.
    ConfigNotUtf8,
    // The open-time marks: the native-store marker, which an open of an existing store writes when it is missing.
    NativeMarkerAbsent,
    // Other records, written below the key-value layer with no commit.
    StrayRecord,
    /// A record at the scans' end bound, `[0xFF; 64]`.
    EndBoundRecord,
    /// A key the key-value layer keeps for itself (it starts with byte 0).
    ReservedKey,
    /// A seed record.
    SeedRecord,
}

impl Change {
    fn part(self) -> Part {
        use Change::*;
        match self {
            FormatAbsent | FormatPresent | FormatNoBytes | FormatNotJson | FormatBadUtf8
            | FormatNoVersion | FormatDirectory | FormatOtherBrain | FormatNewer => Part::Format,
            RecordsAbsent | RecordsNoBytes | RecordsGarbage | RecordsDirectory
            | RecordsTableless => Part::RecordsFile,
            AnotherTable => Part::Tables,
            SequenceZero | SequenceFive | SequenceGarbage => Part::Sequence,
            FormatRecordAbsent
            | FormatRecordPresent
            | FormatRecordGarbage
            | FormatRecordNoVersion
            | FormatRecordNewer => Part::FormatRecord,
            ConfigNotUtf8 => Part::Config,
            NativeMarkerAbsent => Part::Marks,
            StrayRecord | EndBoundRecord | ReservedKey | SeedRecord => Part::Other,
        }
    }

    /// Whether the change lives inside the record table, so it needs the record file to stay a redb file with one.
    fn in_table(self) -> bool {
        !matches!(self.part(), Part::Format | Part::RecordsFile)
    }

    fn applies_to(self, base: Base) -> bool {
        use Change::*;
        match base {
            Base::Empty => !matches!(
                self,
                FormatAbsent
                    | FormatRecordAbsent
                    | FormatRecordGarbage
                    | FormatRecordNoVersion
                    | FormatRecordNewer
                    | ConfigNotUtf8
                    | NativeMarkerAbsent
            ),
            Base::Healthy => !matches!(
                self,
                FormatPresent
                    | FormatRecordPresent
                    | SequenceFive
                    | StrayRecord
                    | EndBoundRecord
                    | ReservedKey
                    | SeedRecord
            ),
        }
    }
}

const CHANGES: &[Change] = &[
    Change::FormatAbsent,
    Change::FormatPresent,
    Change::FormatNoBytes,
    Change::FormatNotJson,
    Change::FormatBadUtf8,
    Change::FormatNoVersion,
    Change::FormatDirectory,
    Change::FormatOtherBrain,
    Change::FormatNewer,
    Change::RecordsAbsent,
    Change::RecordsNoBytes,
    Change::RecordsGarbage,
    Change::RecordsDirectory,
    Change::RecordsTableless,
    Change::AnotherTable,
    Change::SequenceZero,
    Change::SequenceFive,
    Change::SequenceGarbage,
    Change::FormatRecordAbsent,
    Change::FormatRecordPresent,
    Change::FormatRecordGarbage,
    Change::FormatRecordNoVersion,
    Change::FormatRecordNewer,
    Change::ConfigNotUtf8,
    Change::NativeMarkerAbsent,
    Change::StrayRecord,
    Change::EndBoundRecord,
    Change::ReservedKey,
    Change::SeedRecord,
];

/// What the open must do with a store: open it (`created`: as a new brain), or refuse it with one of `codes`.
#[derive(Debug, PartialEq, Eq)]
enum Expect {
    Opens { created: bool },
    Refused(Vec<&'static str>),
}

/// The class of a base store with `changes`, from the classes alone (not from the open's code): a directory with no
/// `FORMAT` and a record file that is missing, has no byte or no table, or holds at most a commit sequence of 0 is
/// empty-fresh; a store at this build's format with a commit whose `FORMAT` and records read is healthy-current; a
/// well-formed format this build does not open is `format_unknown` (or `store_corrupt` when another part is damaged too);
/// every other store is `store_corrupt`.
fn expect(base: Base, changes: &[Change]) -> Expect {
    use Change::*;
    let has = |c: Change| changes.contains(&c);
    let corrupt = || Expect::Refused(vec![crate::error::STORE_CORRUPT]);
    let unknown = || Expect::Refused(vec![crate::error::FORMAT_UNKNOWN]);
    let format_file = match base {
        Base::Empty => has(FormatPresent),
        Base::Healthy => !has(FormatAbsent),
    } || changes
        .iter()
        .any(|c| c.part() == Part::Format && !matches!(c, FormatAbsent | FormatPresent));
    if has(FormatNewer) {
        return unknown();
    }
    if [
        FormatNoBytes,
        FormatNotJson,
        FormatBadUtf8,
        FormatNoVersion,
        FormatDirectory,
    ]
    .iter()
    .any(|c| has(*c))
    {
        return corrupt();
    }
    if has(RecordsGarbage) || has(RecordsDirectory) || has(AnotherTable) {
        return corrupt();
    }
    if has(RecordsAbsent) || has(RecordsNoBytes) || has(RecordsTableless) {
        return if format_file {
            corrupt()
        } else {
            Expect::Opens { created: true }
        };
    }
    if has(SequenceGarbage) {
        return corrupt();
    }
    let format_record = match base {
        Base::Empty => has(FormatRecordPresent),
        Base::Healthy => !has(FormatRecordAbsent),
    } || has(FormatRecordGarbage)
        || has(FormatRecordNoVersion)
        || has(FormatRecordNewer);
    let committed = match base {
        Base::Empty => has(SequenceFive),
        Base::Healthy => !has(SequenceZero),
    };
    if format_record {
        if has(FormatRecordNewer) {
            return unknown();
        }
        if has(FormatRecordGarbage) || has(FormatRecordNoVersion) || !committed {
            return corrupt();
        }
        if has(FormatOtherBrain) || has(ConfigNotUtf8) {
            return corrupt();
        }
        // A format record of this build and a commit, with records that read: healthy-current, also when the store
        // holds nothing else (the empty base with a format record and a sequence).
        return Expect::Opens { created: false };
    }
    // No format record.
    let holds_entries = base == Base::Healthy
        || [StrayRecord, EndBoundRecord, ReservedKey, SeedRecord]
            .iter()
            .any(|c| has(*c));
    if format_file || committed || holds_entries {
        return corrupt();
    }
    Expect::Opens { created: true }
}

/// The record file and `FORMAT` of a healthy brain, made once and copied into each case.
struct Templates {
    healthy: PathBuf,
    other: PathBuf,
}

impl Templates {
    fn make() -> Templates {
        let healthy = fresh_dir("template-healthy");
        drop(Store::open_dir(&healthy, OpenOptions::default()).unwrap());
        let other = fresh_dir("template-other");
        drop(Store::open_dir(&other, OpenOptions::default()).unwrap());
        Templates { healthy, other }
    }
}

impl Drop for Templates {
    fn drop(&mut self) {
        clean(&self.healthy);
        clean(&self.other);
    }
}

fn format_json(dir: &Path) -> serde_json::Value {
    serde_json::from_slice(&fs::read(dir.join(FORMAT_FILE)).unwrap()).unwrap()
}

/// Builds the case store at `dir`: the base, then the changes inside the record table, then the record file, then
/// `FORMAT`.
fn build_case(dir: &Path, base: Base, changes: &[Change], templates: &Templates) {
    use Change::*;
    fs::create_dir_all(dir).unwrap();
    let records = dir.join(RECORDS_FILE);
    match base {
        Base::Empty => drop(RedbKv::open_path(&records).unwrap()),
        Base::Healthy => {
            fs::copy(templates.healthy.join(RECORDS_FILE), &records).unwrap();
            fs::copy(templates.healthy.join(FORMAT_FILE), dir.join(FORMAT_FILE)).unwrap();
        }
    }
    let format_key = keys::meta("format");
    let template_record = || -> serde_json::Value {
        let entries = raw_entries(&templates.healthy.join(RECORDS_FILE)).unwrap();
        let bytes = &entries.iter().find(|(k, _)| *k == format_key).unwrap().1;
        serde_json::from_slice(bytes).unwrap()
    };
    let in_table: Vec<Change> = changes.iter().copied().filter(|c| c.in_table()).collect();
    if !in_table.is_empty() {
        let record = template_record();
        raw_edit(&records, |t| {
            for change in &in_table {
                let mut put = |k: &[u8], v: &[u8]| {
                    t.insert(k, v).unwrap();
                };
                match change {
                    AnotherTable => {}
                    SequenceZero => put(SEQ_KEY, &0u64.to_be_bytes()),
                    SequenceFive => put(SEQ_KEY, &5u64.to_be_bytes()),
                    SequenceGarbage => put(SEQ_KEY, b"bad"),
                    FormatRecordAbsent => {
                        t.remove(format_key.as_slice()).unwrap();
                    }
                    FormatRecordPresent => put(&format_key, &serde_json::to_vec(&record).unwrap()),
                    FormatRecordGarbage => put(&format_key, b"\xff\xfe not json"),
                    FormatRecordNoVersion => {
                        let mut r = record.clone();
                        r.as_object_mut().unwrap().remove("format_version");
                        put(&format_key, &serde_json::to_vec(&r).unwrap());
                    }
                    FormatRecordNewer => {
                        let mut r = record.clone();
                        r["format_version"] = 1_000_000.into();
                        put(&format_key, &serde_json::to_vec(&r).unwrap());
                    }
                    ConfigNotUtf8 => {
                        put(&crate::config::config_key("version").unwrap(), b"\xff\xfe")
                    }
                    NativeMarkerAbsent => {
                        t.remove(crate::owner_only_marks::native_key().as_slice())
                            .unwrap();
                    }
                    StrayRecord => put(&keys::meta("test/stray"), b"kept"),
                    EndBoundRecord => put(&[0xFF; 64], b"kept"),
                    ReservedKey => put(b"\0x", b"kept"),
                    SeedRecord => put(&keys::meta(crate::seed::MANIFEST), b"{}"),
                    _ => unreachable!(),
                }
            }
        });
        if in_table.contains(&AnotherTable) {
            let db = redb::Database::builder().open(&records).unwrap();
            let tx = db.begin_write().unwrap();
            tx.open_table(redb::TableDefinition::<&[u8], &[u8]>::new("other"))
                .unwrap()
                .insert(b"k".as_slice(), b"v".as_slice())
                .unwrap();
            tx.commit().unwrap();
        }
    }
    for change in changes {
        match change {
            RecordsAbsent => fs::remove_file(&records).unwrap(),
            RecordsNoBytes => fs::write(&records, b"").unwrap(),
            RecordsGarbage => fs::write(&records, [0xA5u8; 4096]).unwrap(),
            RecordsDirectory => {
                fs::remove_file(&records).unwrap();
                fs::create_dir_all(&records).unwrap();
            }
            RecordsTableless => {
                fs::remove_file(&records).unwrap();
                drop(redb::Database::builder().create(&records).unwrap());
            }
            _ => {}
        }
    }
    let format_path = dir.join(FORMAT_FILE);
    for change in changes {
        match change {
            FormatAbsent => fs::remove_file(&format_path).unwrap(),
            FormatPresent => fs::copy(templates.other.join(FORMAT_FILE), &format_path)
                .map(|_| ())
                .unwrap(),
            FormatNoBytes => fs::write(&format_path, b"").unwrap(),
            FormatNotJson => fs::write(&format_path, b"not json").unwrap(),
            FormatBadUtf8 => fs::write(&format_path, b"\xff\xfe\xfd").unwrap(),
            FormatNoVersion => fs::write(&format_path, b"{\"brain_id\":\"x\"}").unwrap(),
            FormatDirectory => {
                let _ = fs::remove_file(&format_path);
                fs::create_dir_all(&format_path).unwrap();
            }
            FormatOtherBrain | FormatNewer => {
                let mut json = format_json(if base == Base::Healthy {
                    dir
                } else {
                    &templates.other
                });
                if *change == FormatOtherBrain {
                    json["brain_id"] = OTHER_BRAIN.into();
                } else {
                    json["format_version"] = 1_000_000.into();
                }
                fs::write(&format_path, serde_json::to_vec_pretty(&json).unwrap()).unwrap();
            }
            _ => {}
        }
    }
}

/// Every case: each change alone and every pair of changes to two distinct parts, on each base it applies to. A change
/// to the record file itself is not paired with a change inside its record table.
fn cases() -> Vec<(Base, Vec<Change>)> {
    let mut out = Vec::new();
    for base in [Base::Empty, Base::Healthy] {
        let changes: Vec<Change> = CHANGES
            .iter()
            .copied()
            .filter(|c| c.applies_to(base))
            .collect();
        for (i, a) in changes.iter().enumerate() {
            out.push((base, vec![*a]));
            for b in &changes[i + 1..] {
                let file_and_table = (a.part() == Part::RecordsFile && b.in_table())
                    || (b.part() == Part::RecordsFile && a.in_table());
                if a.part() != b.part() && !file_and_table {
                    out.push((base, vec![*a, *b]));
                }
            }
        }
    }
    out
}

/// Runs one case and returns what went wrong, if anything.
fn run_case(
    base: Base,
    changes: &[Change],
    concurrent_writes: bool,
    crash_left: bool,
    templates: &Templates,
    name: &str,
) -> Option<String> {
    let case =
        format!("{base:?} {changes:?}, concurrent {concurrent_writes}, crash-left {crash_left}");
    let built = fresh_dir(name);
    build_case(&built, base, changes, templates);
    let records = built.join(RECORDS_FILE);
    // The baseline comes from the closed store before any crash-left copy.
    let entries_before = raw_entries(&records);
    let dir = if crash_left {
        crash_left_copy(&built, &format!("{name}-copy"))
    } else {
        built.clone()
    };
    let records = dir.join(RECORDS_FILE);
    let bytes_before = fs::read(&records).ok();
    let format_before = format_state(&dir);
    let records_was_dir = records.is_dir();
    let opened = Store::open_dir(&dir, keep_options(concurrent_writes));
    let want = expect(base, changes);
    let mut problem = None;
    match (opened, &want) {
        (Ok(store), Expect::Opens { created }) => {
            if store.info().created != *created || store.info().format_version != FORMAT_VERSION {
                problem = Some(format!(
                    "{case}: opened with created {} at format {}, want created {created}",
                    store.info().created,
                    store.info().format_version
                ));
            }
        }
        (Ok(store), Expect::Refused(codes)) => {
            problem = Some(format!(
                "{case}: opened (created {}), want a refusal with {codes:?}",
                store.info().created
            ));
        }
        (Err(e), Expect::Opens { .. }) => {
            problem = Some(format!(
                "{case}: refused {}: {}, want an open",
                e.code, e.message
            ));
        }
        (Err(e), Expect::Refused(codes)) => {
            if !codes.contains(&e.code) {
                problem = Some(format!(
                    "{case}: refused {}: {}, want {codes:?}",
                    e.code, e.message
                ));
            }
            let mut changed = Vec::new();
            if !crash_left && fs::read(&records).ok() != bytes_before {
                changed.push("the record file's bytes");
            }
            if raw_entries(&records) != entries_before {
                changed.push("the records or the commit sequence");
            }
            if format_state(&dir) != format_before {
                changed.push("FORMAT");
            }
            if records.is_dir() != records_was_dir {
                changed.push("the record file's kind");
            }
            if !changed.is_empty() {
                let refusal = format!(
                    "{case}: the refusal ({}) changed {}",
                    e.code,
                    changed.join(", ")
                );
                problem = Some(problem.map_or(refusal.clone(), |p| format!("{p}; {refusal}")));
            }
        }
    }
    clean(&dir);
    if crash_left {
        clean(&built);
    }
    problem
}

/// The generated damaged-store matrix: every base store with each change alone and every pair of changes to distinct
/// parts (`FORMAT`, the record file, its tables, the commit sequence, the format record, `config.version`, the open-time
/// marks and other records, including a key at the scans' end bound and a key the key-value layer keeps for itself),
/// with and without the concurrent-writes layer, clean and as a crash left it. Each case gets the class `expect` names;
/// every refusal leaves the records, the commit sequence and `FORMAT` as they were, and the bytes of a clean record file
/// too (redb's recovery of a crash-left file rewrites pages, not entries).
#[test]
fn an_open_that_keeps_the_format_number_classes_every_damaged_store_in_the_matrix() {
    let templates = Templates::make();
    let mut problems = Vec::new();
    let mut ran = 0;
    for (n, (base, changes)) in cases().iter().enumerate() {
        let redb_file = !changes.iter().any(|c| {
            matches!(
                c,
                Change::RecordsAbsent
                    | Change::RecordsNoBytes
                    | Change::RecordsGarbage
                    | Change::RecordsDirectory
            )
        });
        for concurrent_writes in [false, true] {
            for crash_left in [false, true] {
                if crash_left && !redb_file {
                    continue;
                }
                ran += 1;
                let name = format!("matrix-{n}-{concurrent_writes}-{crash_left}");
                if let Some(problem) = run_case(
                    *base,
                    changes,
                    concurrent_writes,
                    crash_left,
                    &templates,
                    &name,
                ) {
                    problems.push(problem);
                }
            }
        }
    }
    assert!(ran > 500, "the matrix ran only {ran} cases");
    assert!(
        problems.is_empty(),
        "{} of {ran} cases failed:\n{}",
        problems.len(),
        problems.join("\n")
    );
}

/// A redb file at `path` that holds one table a record file never has, and no record table.
fn foreign_file(path: &Path) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let db = redb::Database::builder().create(path).unwrap();
    let tx = db.begin_write().unwrap();
    {
        let mut table = tx
            .open_table(redb::TableDefinition::<&str, &str>::new("other"))
            .unwrap();
        table.insert("key", "value").unwrap();
    }
    tx.commit().unwrap();
}

/// A clean redb file at `path` with no table at all.
fn tableless_file(path: &Path) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    drop(redb::Database::builder().create(path).unwrap());
}

/// Where the restore in the fresh-store test starts from.
#[derive(Clone, Copy, Debug)]
enum FreshStart {
    /// No record file.
    Missing,
    /// A record file with no byte.
    NoBytes,
}

/// An open that keeps the format number looks at a brain directory with no record file, or one with no byte, and classes
/// it fresh. A restore then puts a redb file that holds another table in place, before the writable open. The open
/// refuses that file and never writes to it: no record table, no format record, no `FORMAT`. Before, the writable open
/// opened the path with no check, created the record table in the restored file and set it up as a new brain.
#[cfg(unix)]
#[test]
fn an_open_that_keeps_the_format_number_never_writes_a_file_a_restore_puts_in_place_of_a_fresh_store()
 {
    let mut failures = Vec::new();
    for start in [FreshStart::Missing, FreshStart::NoBytes] {
        for concurrent_writes in [false, true] {
            let case = format!("{start:?}, concurrent {concurrent_writes}");
            let name = format!("fresh-swap-{start:?}-{concurrent_writes}");
            let dir = fresh_dir(&name);
            fs::create_dir_all(&dir).unwrap();
            if let FreshStart::NoBytes = start {
                fs::File::create(dir.join(RECORDS_FILE)).unwrap();
            }
            let source = fresh_dir(&format!("{name}-source"));
            foreign_file(&source.join(RECORDS_FILE));
            let want = fs::read(source.join(RECORDS_FILE)).unwrap();
            let (from, to) = (source.join(RECORDS_FILE), dir.join(RECORDS_FILE));
            crate::AFTER_KEPT_LOOK.with(|hook| {
                *hook.borrow_mut() = Some(Box::new(move || fs::rename(from, to).unwrap()))
            });
            let opened = Store::open_dir(&dir, keep_options(concurrent_writes));
            let mut wrong = Vec::new();
            if crate::AFTER_KEPT_LOOK.with(|hook| hook.borrow_mut().take().is_some()) {
                wrong.push("the restore did not run".to_string());
            }
            if opened.is_ok() {
                wrong.push("opened the restored file".to_string());
            }
            drop(opened);
            if fs::read(dir.join(RECORDS_FILE)).unwrap() != want {
                wrong.push("the restored file's bytes changed".to_string());
            }
            if dir.join(FORMAT_FILE).exists() {
                wrong.push("a FORMAT was written".to_string());
            }
            if !wrong.is_empty() {
                failures.push(format!("{case}: {}", wrong.join("; ")));
            }
            for d in [&dir, &source] {
                clean(d);
            }
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

/// A restore writes a clean redb file with no table over a healthy store's record file in place (the same file, so the
/// same inode) after the look classed the store and before the writable open. The open refuses it and the file keeps
/// every byte the restore wrote. Before, the writable open checked only which file the path named, accepted the
/// overwritten file and created the record table in it before `store_corrupt`.
#[cfg(unix)]
#[test]
fn an_open_that_keeps_the_format_number_never_writes_a_record_file_a_restore_overwrites_in_place() {
    let mut failures = Vec::new();
    for concurrent_writes in [false, true] {
        let case = format!("concurrent {concurrent_writes}");
        let name = format!("in-place-{concurrent_writes}");
        let dir = fresh_dir(&name);
        drop(Store::open_dir(&dir, OpenOptions::default()).unwrap());
        let source = fresh_dir(&format!("{name}-source"));
        tableless_file(&source.join(RECORDS_FILE));
        let want = fs::read(source.join(RECORDS_FILE)).unwrap();
        let (bytes, to) = (want.clone(), dir.join(RECORDS_FILE));
        crate::AFTER_KEPT_LOOK.with(|hook| {
            *hook.borrow_mut() = Some(Box::new(move || {
                use std::io::Write;
                let mut file = fs::OpenOptions::new()
                    .write(true)
                    .truncate(true)
                    .open(&to)
                    .unwrap();
                file.write_all(&bytes).unwrap();
            }))
        });
        let opened = Store::open_dir(&dir, keep_options(concurrent_writes));
        let mut wrong = Vec::new();
        if crate::AFTER_KEPT_LOOK.with(|hook| hook.borrow_mut().take().is_some()) {
            wrong.push("the restore did not run".to_string());
        }
        if opened.is_ok() {
            wrong.push("opened the overwritten file".to_string());
        }
        drop(opened);
        if fs::read(dir.join(RECORDS_FILE)).unwrap() != want {
            wrong.push("the overwritten file's bytes changed".to_string());
        }
        if !wrong.is_empty() {
            failures.push(format!("{case}: {}", wrong.join("; ")));
        }
        for d in [&dir, &source] {
            clean(d);
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

/// A restore renames an older store (format 20) into the place of a healthy brain after the writable open of an open
/// that keeps the format number checked which file the path names and before redb takes the file's lock. The open
/// refuses the older store with `format_upgrade_refused`, its files keep every byte, and the open does not open the
/// file that was moved away. Before, the check ran before the lock, so the open went on with the moved-away file.
#[cfg(unix)]
#[test]
fn an_open_that_keeps_the_format_number_checks_the_file_after_it_takes_the_lock() {
    let mut failures = Vec::new();
    for concurrent_writes in [false, true] {
        let case = format!("concurrent {concurrent_writes}");
        let name = format!("after-lock-{concurrent_writes}");
        let dir = fresh_dir(&name);
        drop(Store::open_dir(&dir, OpenOptions::default()).unwrap());
        let older = store_at_format(&format!("{name}-older"), 20);
        let records_want = fs::read(older.join(RECORDS_FILE)).unwrap();
        let format_want = fs::read(older.join(FORMAT_FILE)).unwrap();
        let (from, to) = (older.clone(), dir.clone());
        crate::redb_kv::AFTER_SAME_FILE_CHECK.with(|hook| {
            *hook.borrow_mut() = Some(Box::new(move || {
                fs::rename(from.join(FORMAT_FILE), to.join(FORMAT_FILE)).unwrap();
                fs::rename(from.join(RECORDS_FILE), to.join(RECORDS_FILE)).unwrap();
            }))
        });
        let opened = Store::open_dir(&dir, keep_options(concurrent_writes));
        let mut wrong = Vec::new();
        if crate::redb_kv::AFTER_SAME_FILE_CHECK.with(|hook| hook.borrow_mut().take().is_some()) {
            wrong.push("the restore did not run".to_string());
        }
        match &opened {
            Ok(_) => wrong.push("opened the file that was moved away".to_string()),
            Err(e) if e.code != crate::error::FORMAT_UPGRADE_REFUSED => {
                wrong.push(format!("refused {}: {}", e.code, e.message))
            }
            Err(_) => {}
        }
        drop(opened);
        if fs::read(dir.join(RECORDS_FILE)).unwrap() != records_want {
            wrong.push("the restored record file's bytes changed".to_string());
        }
        if fs::read(dir.join(FORMAT_FILE)).unwrap() != format_want {
            wrong.push("the restored FORMAT changed".to_string());
        }
        if !wrong.is_empty() {
            failures.push(format!("{case}: {}", wrong.join("; ")));
        }
        for d in [&dir, &older] {
            clean(d);
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

/// The seed check (`Store::stored_seed_id_at`) meets a record file a crash left open, and a restore renames a newer
/// store (a format this build does not open) into place before redb's recovery runs. The check refuses and the newer
/// store keeps every byte. Before, the recovery opened the path again by name with no check and ran on the newer file.
#[cfg(unix)]
#[test]
fn the_seed_check_never_recovers_a_file_a_restore_puts_in_place() {
    let healthy = fresh_dir("seed-check-swap-healthy");
    drop(Store::open_dir(&healthy, OpenOptions::default()).unwrap());
    let dir = crash_left_copy(&healthy, "seed-check-swap-crashed");
    let newer_clean = store_at_format("seed-check-swap-newer-clean", 9_999);
    let newer = crash_left_copy(&newer_clean, "seed-check-swap-newer");
    let records_want = fs::read(newer.join(RECORDS_FILE)).unwrap();
    let format_want = fs::read(newer.join(FORMAT_FILE)).unwrap();
    let (from, to) = (newer.clone(), dir.clone());
    crate::redb_kv::BEFORE_LOOK_RECOVERY.with(|hook| {
        *hook.borrow_mut() = Some(Box::new(move || {
            fs::rename(from.join(FORMAT_FILE), to.join(FORMAT_FILE)).unwrap();
            fs::rename(from.join(RECORDS_FILE), to.join(RECORDS_FILE)).unwrap();
        }))
    });
    let read = Store::stored_seed_id_at(&dir);
    let mut wrong = Vec::new();
    if crate::redb_kv::BEFORE_LOOK_RECOVERY.with(|hook| hook.borrow_mut().take().is_some()) {
        wrong.push("the restore did not run".to_string());
    }
    if let Ok(id) = &read {
        wrong.push(format!("read the newer store: {id:?}"));
    }
    if fs::read(dir.join(RECORDS_FILE)).unwrap() != records_want {
        wrong.push("the newer record file's bytes changed".to_string());
    }
    if fs::read(dir.join(FORMAT_FILE)).unwrap() != format_want {
        wrong.push("the newer FORMAT changed".to_string());
    }
    for d in [&healthy, &dir, &newer_clean, &newer] {
        clean(d);
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

#[test]
fn an_open_that_keeps_the_format_number_and_creates_nothing_never_sets_up_an_empty_record_file() {
    for concurrent_writes in [false, true] {
        let dir = fresh_dir(&format!("kept-no-create-empty-{concurrent_writes}"));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join(RECORDS_FILE), b"").unwrap();
        let options = OpenOptions {
            create_missing: false,
            ..keep_options(concurrent_writes)
        };
        let refused = Store::open_dir(&dir, options);
        assert!(
            refused.is_err(),
            "concurrent {concurrent_writes}: opened an empty record file with create_missing false"
        );
        assert_eq!(
            fs::metadata(dir.join(RECORDS_FILE)).unwrap().len(),
            0,
            "concurrent {concurrent_writes}: the empty record file was written"
        );
        assert!(
            !dir.join(FORMAT_FILE).exists(),
            "concurrent {concurrent_writes}: a FORMAT was written"
        );
        clean(&dir);
    }
}

/// A restore copies a clean newer store (a format this build does not open) over a crash-left record file in place,
/// so the file keeps its inode, and puts the newer `FORMAT` in place, after the read-only open met redb's
/// `RepairAborted` and before its recovery. The kept-format open and the seed check both refuse, and the newer store
/// keeps every byte. Before, the recovery checked only that the inode was the same and the file had bytes, so it opened
/// the copied file for writing and closed it (redb's allocator pages) before the refusal. Unix only
/// (`redb_kv::FileId`).
#[cfg(unix)]
#[test]
fn recovery_never_opens_a_store_a_restore_copies_over_the_record_file_for_writing() {
    let mut failures = Vec::new();
    for case in [
        "kept open, concurrent false",
        "kept open, concurrent true",
        "seed check",
    ] {
        let name = format!("copy-over-{}", case.replace([' ', ','], "-"));
        let healthy = fresh_dir(&format!("{name}-healthy"));
        drop(Store::open_dir(&healthy, OpenOptions::default()).unwrap());
        let dir = crash_left_copy(&healthy, &format!("{name}-crashed"));
        let newer = store_at_format(&format!("{name}-newer"), 9_999);
        let records_want = fs::read(newer.join(RECORDS_FILE)).unwrap();
        let format_want = fs::read(newer.join(FORMAT_FILE)).unwrap();
        let (from, to, bytes) = (newer.clone(), dir.clone(), records_want.clone());
        crate::redb_kv::BEFORE_LOOK_RECOVERY.with(|hook| {
            *hook.borrow_mut() = Some(Box::new(move || {
                fs::rename(from.join(FORMAT_FILE), to.join(FORMAT_FILE)).unwrap();
                fs::write(to.join(RECORDS_FILE), &bytes).unwrap();
            }))
        });
        let refused = match case {
            "seed check" => Store::stored_seed_id_at(&dir).err().map(|e| e.code),
            _ => Store::open_dir(&dir, keep_options(case.ends_with("true")))
                .err()
                .map(|e| e.code),
        };
        let mut wrong = Vec::new();
        if crate::redb_kv::BEFORE_LOOK_RECOVERY.with(|hook| hook.borrow_mut().take().is_some()) {
            wrong.push("the restore did not run".to_string());
        }
        if refused.is_none() {
            wrong.push("read or opened the newer store".to_string());
        }
        if fs::read(dir.join(RECORDS_FILE)).unwrap() != records_want {
            wrong.push("the newer record file's bytes changed".to_string());
        }
        if fs::read(dir.join(FORMAT_FILE)).unwrap() != format_want {
            wrong.push("the newer FORMAT changed".to_string());
        }
        if !wrong.is_empty() {
            failures.push(format!("{case} ({refused:?}): {}", wrong.join("; ")));
        }
        for d in [&healthy, &dir, &newer] {
            clean(d);
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

/// A `FORMAT` a restore puts in place after the open read none keeps every byte: the open returns `store_locked`.
#[test]
fn an_open_never_overwrites_a_format_file_that_appears_after_it_read_none() {
    let other = fresh_dir("format-appears-other");
    drop(Store::open_dir(&other, OpenOptions::default()).unwrap());
    let restored = fs::read(other.join(FORMAT_FILE)).unwrap();
    for (kept, concurrent_writes) in [(false, false), (false, true), (true, false), (true, true)] {
        let case = format!("kept {kept}, concurrent {concurrent_writes}");
        let dir = fresh_dir(&format!("format-appears-{kept}-{concurrent_writes}"));
        let options = if kept {
            keep_options(concurrent_writes)
        } else {
            OpenOptions {
                concurrent_writes,
                ..OpenOptions::default()
            }
        };
        let (target, bytes) = (dir.join(FORMAT_FILE), restored.clone());
        crate::BEFORE_FORMAT_WRITE.with(|hook| {
            *hook.borrow_mut() = Some(Box::new(move || fs::write(target, bytes).unwrap()))
        });
        let refused = Store::open_dir(&dir, options).err();
        assert_eq!(
            refused.map(|e| e.code),
            Some(crate::error::STORE_LOCKED),
            "{case}"
        );
        assert_eq!(
            fs::read(dir.join(FORMAT_FILE)).unwrap(),
            restored,
            "{case}: FORMAT changed"
        );
        clean(&dir);
    }
    clean(&other);
}

/// A `FORMAT.tmp` left as a second name of `FORMAT` (a crash between the publishing link and its unlink) is unlinked,
/// never written through: the live `FORMAT` keeps its bytes until the new one replaces it.
#[cfg(unix)]
#[test]
fn a_format_write_never_writes_through_a_leftover_link_to_format() {
    let dir = fresh_dir("format-leftover-link");
    drop(Store::open_dir(&dir, OpenOptions::default()).unwrap());
    let before = fs::read(dir.join(FORMAT_FILE)).unwrap();
    fs::hard_link(dir.join(FORMAT_FILE), dir.join("FORMAT.tmp")).unwrap();
    let held = fs::File::open(dir.join(FORMAT_FILE)).unwrap();
    let mut record = crate::format::read(&dir).unwrap().unwrap();
    record.brain_id = "another-brain".into();
    crate::format::write(&dir, &record).unwrap();
    let mut kept = Vec::new();
    std::io::Read::read_to_end(&mut &held, &mut kept).unwrap();
    assert_eq!(
        kept, before,
        "the old FORMAT inode was written through FORMAT.tmp"
    );
    clean(&dir);
}
