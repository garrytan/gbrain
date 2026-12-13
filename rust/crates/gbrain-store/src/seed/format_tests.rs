//! The seeded-store format number (`format::SEEDED_FORMAT_VERSION`) against every path that reads or compares a store
//! format: a native store stays at `FORMAT_VERSION`, a seed writes the seeded number, this build opens both, a store at
//! historical seeded 19/26/27 requires validated context and mode checks, and unknown numbers refuse.
//! Ordinary writable opens promote validated old seeds to 28; unseeded native stores stay on the native line.

use super::*;
use crate::format::{FORMAT_FILE, FORMAT_VERSION, FORMAT_VERSIONS, SEEDED_FORMAT_VERSION};
use crate::kv::Kv;
use crate::{OpenOptions, StoredFormat};
use std::fs;
use std::path::{Path, PathBuf};

fn fresh_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "gbrain-seeded-format-{name}-{}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&dir);
    dir
}

fn open(dir: &Path) -> Store {
    Store::open_dir(dir, OpenOptions::default()).unwrap()
}

fn config_row(key: &str, value: &str) -> SeedRow {
    [("key", key), ("value", value)]
        .iter()
        .map(|(k, v)| ((*k).to_owned(), Some((*v).to_owned())))
        .collect()
}

fn configure_native(store: &Store, seed_id: &str) {
    store
        .configure_seed_fingerprint_context(seed_id, "native-v1")
        .unwrap();
}

/// A closed shadow store with one imported row.
fn seeded_dir(name: &str) -> PathBuf {
    let dir = fresh_dir(name).join("brain");
    let store = open(&dir);
    configure_native(&store, "seed-1");
    store
        .import_relation("seed-1", "config", vec![config_row("k", "v")])
        .unwrap();
    dir
}

/// The format number in `FORMAT` and in the record file's format record.
fn numbers(dir: &Path) -> (u32, u32) {
    let file = crate::format::read(dir).unwrap().unwrap().format_version;
    (file, record_number(dir))
}

fn open_read_only(dir: &Path) -> Store {
    Store::open_dir_read_only(dir).unwrap()
}

fn stored_format(store: &Store) -> StoredFormat {
    get_json(&*store.read().unwrap(), &keys::meta("format"))
        .unwrap()
        .unwrap()
}

fn set_manifest_context(dir: &Path, context: Option<&str>) {
    let kv = crate::redb_kv::RedbKv::open_path(&dir.join(crate::format::RECORDS_FILE)).unwrap();
    let mut tx = kv.begin_write().unwrap();
    let mut manifest: SeedManifest = get_json(&*tx, &keys::meta(MANIFEST)).unwrap().unwrap();
    manifest.fingerprint_context = context.map(str::to_owned);
    put_json(&mut *tx, &keys::meta(MANIFEST), &manifest).unwrap();
    tx.commit().unwrap();
}

#[test]
fn a_seeded_store_without_a_valid_context_refuses_every_open_without_changing_bytes() {
    for (label, context) in [("missing", None), ("unknown", Some("future-v9"))] {
        for version in [26, SEEDED_FORMAT_VERSION] {
            let dir = seeded_dir(&format!("{label}-context-{version}"));
            set_manifest_context(&dir, context);
            if version != SEEDED_FORMAT_VERSION {
                set_record_raw(&dir, version);
            }
            let files = || -> Vec<_> {
                [crate::format::RECORDS_FILE, FORMAT_FILE]
                    .iter()
                    .map(|name| fs::read(dir.join(name)).unwrap())
                    .collect()
            };
            for kind in ["normal", "read-only", "keep"] {
                let before = files();
                let opened = match kind {
                    "normal" => Store::open_dir(&dir, OpenOptions::default()),
                    "read-only" => Store::open_dir_read_only(&dir),
                    "keep" => Store::open_dir(
                        &dir,
                        OpenOptions {
                            keep_seed_format: true,
                            ..OpenOptions::default()
                        },
                    ),
                    _ => unreachable!(),
                };
                let error = opened.err().expect("invalid seed context must refuse");
                assert_eq!(error.code, crate::error::SHADOW_RESEED_REQUIRED);
                assert_eq!(
                    files(),
                    before,
                    "{label}/{version}/{kind}: refused open changed bytes"
                );
            }
            clean(&dir);
        }
    }
}

/// Writes `version` in `FORMAT` and in the format record of a closed store, as an older build or another branch left it.
fn set_record(dir: &Path, version: u32) {
    {
        let store = open(dir);
        store
            .write(|tx| {
                let mut stored: StoredFormat = get_json(&*tx, &keys::meta("format"))?.unwrap();
                stored.format_version = version;
                put_json(tx, &keys::meta("format"), &stored)
            })
            .unwrap();
    }
    let mut record = fs::read_to_string(dir.join(FORMAT_FILE)).unwrap();
    let mut json: serde_json::Value = serde_json::from_str(&record).unwrap();
    json["format_version"] = version.into();
    record = serde_json::to_string_pretty(&json).unwrap();
    fs::write(dir.join(FORMAT_FILE), record).unwrap();
}

/// Writes `version` into the record and `FORMAT` without opening the store through this build (which would move a
/// seeded store at once): the store is closed, so the record file is edited through the key-value layer.
fn set_record_raw(dir: &Path, version: u32) {
    let kv = crate::redb_kv::RedbKv::open_path(&dir.join(crate::format::RECORDS_FILE)).unwrap();
    let mut tx = kv.begin_write().unwrap();
    let mut stored: StoredFormat = get_json(&*tx, &keys::meta("format")).unwrap().unwrap();
    stored.format_version = version;
    put_json(&mut *tx, &keys::meta("format"), &stored).unwrap();
    tx.commit().unwrap();
    drop(kv);
    let mut json: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(dir.join(FORMAT_FILE)).unwrap()).unwrap();
    json["format_version"] = version.into();
    fs::write(
        dir.join(FORMAT_FILE),
        serde_json::to_string_pretty(&json).unwrap(),
    )
    .unwrap();
}

fn clean(dir: &Path) {
    let _ = fs::remove_dir_all(dir.parent().unwrap());
}

#[test]
fn the_numbers_are_pinned() {
    assert_eq!(
        FORMAT_VERSION, 25,
        "the native line, which this change does not move"
    );
    assert_eq!(
        SEEDED_FORMAT_VERSION, 28,
        "the number reserved for seeded stores"
    );
    assert_eq!(
        FORMAT_VERSIONS,
        &[
            1, 2, 3, 4, 5, 6, 7, 8, 9, 12, 13, 14, 19, 20, 25, 26, 27, 28
        ]
    );
    assert!(crate::format::is_seeded(26));
    assert!(crate::format::is_seeded(28));
    assert!(
        crate::format::is_seeded(19),
        "the number the previous build wrote for a seeded store"
    );
    assert_eq!(crate::format::records_format(19), 20);
    assert!(crate::format::needs_upgrade(19));
    assert!(!crate::format::needs_upgrade(26));
    assert!(!crate::format::needs_upgrade(28));
    for &native in FORMAT_VERSIONS
        .iter()
        .filter(|&&v| v != 19 && v != 26 && v != 27 && v != 28)
    {
        assert!(!crate::format::is_seeded(native));
        assert!(crate::format::needs_native_upgrade(native) == (native < FORMAT_VERSION));
    }
    assert!(
        !crate::format::needs_native_upgrade(19)
            && !crate::format::needs_native_upgrade(26)
            && !crate::format::needs_native_upgrade(28),
        "a seeded store is not a native store to upgrade"
    );
}

#[test]
fn a_native_store_is_made_and_stays_at_the_native_number() {
    let dir = fresh_dir("native").join("brain");
    let store = open(&dir);
    assert_eq!(store.info().format_version, FORMAT_VERSION);
    store
        .write(|tx| tx.put(&keys::meta("test/native"), b"kept"))
        .unwrap();
    drop(store);
    assert_eq!(numbers(&dir), (FORMAT_VERSION, FORMAT_VERSION));
    let again = open(&dir);
    assert_eq!(again.info().format_version, FORMAT_VERSION);
    assert!(!again.info().created);
    drop(again);
    assert_eq!(numbers(&dir), (FORMAT_VERSION, FORMAT_VERSION));
    clean(&dir);
}

#[test]
fn a_seed_writes_the_seeded_number_in_the_record_in_format_and_in_the_open_handle() {
    let dir = fresh_dir("seed").join("brain");
    let store = open(&dir);
    assert_eq!(
        store.info().format_version,
        FORMAT_VERSION,
        "a new store is native until a seed claims it"
    );
    configure_native(&store, "seed-1");
    let first = store
        .import_relation("seed-1", "config", vec![config_row("k", "v")])
        .unwrap();
    assert_eq!(first.imported, 1);
    assert_eq!(store.info().format_version, SEEDED_FORMAT_VERSION);
    assert_eq!(stored_format(&store).format_version, SEEDED_FORMAT_VERSION);
    assert_eq!(
        crate::format::read(&dir).unwrap().unwrap().format_version,
        SEEDED_FORMAT_VERSION
    );
    // A retried batch and a later batch keep the number.
    let retry = store
        .import_relation("seed-1", "config", vec![config_row("k", "v")])
        .unwrap();
    assert_eq!(retry.skipped, 1);
    store
        .import_relation("seed-1", "config", vec![config_row("k2", "v2")])
        .unwrap();
    assert_eq!(store.info().format_version, SEEDED_FORMAT_VERSION);
    drop(store);
    // This build opens it as it is: not upgraded, not rewritten to the native number, not refused, not changed.
    let before = fs::read(dir.join(FORMAT_FILE)).unwrap();
    let again = open(&dir);
    assert_eq!(again.info().format_version, SEEDED_FORMAT_VERSION);
    assert!(!again.info().created);
    assert_eq!(again.stored_seed_id().unwrap().as_deref(), Some("seed-1"));
    drop(again);
    assert_eq!(fs::read(dir.join(FORMAT_FILE)).unwrap(), before);
    assert_eq!(
        numbers(&dir),
        (SEEDED_FORMAT_VERSION, SEEDED_FORMAT_VERSION)
    );
    // A read-only open, the way a status read or a drill opens it, reads it too.
    let read_only = open_read_only(&dir);
    assert_eq!(read_only.info().format_version, SEEDED_FORMAT_VERSION);
    clean(&dir);
}

#[test]
fn the_owner_only_hold_record_alone_also_moves_a_store_to_the_seeded_number() {
    let dir = fresh_dir("hold").join("brain");
    let store = open(&dir);
    configure_native(&store, "seed-1");
    assert!(store.seed_owner_only_held("seed-1").unwrap());
    assert_eq!(store.info().format_version, SEEDED_FORMAT_VERSION);
    drop(store);
    assert_eq!(
        numbers(&dir),
        (SEEDED_FORMAT_VERSION, SEEDED_FORMAT_VERSION)
    );
    clean(&dir);
}

#[test]
fn a_reseed_into_a_new_store_is_written_at_the_seeded_number_too() {
    for round in 0..2 {
        let dir = fresh_dir(&format!("reseed-{round}")).join("brain");
        let store = open(&dir);
        configure_native(&store, &format!("seed-{round}"));
        store
            .import_relation(
                &format!("seed-{round}"),
                "config",
                vec![config_row("k", "v")],
            )
            .unwrap();
        drop(store);
        assert_eq!(
            numbers(&dir),
            (SEEDED_FORMAT_VERSION, SEEDED_FORMAT_VERSION),
            "seed {round}"
        );
        clean(&dir);
    }
}

#[test]
fn a_follow_and_a_digest_pass_on_a_seeded_store_keep_the_number() {
    let dir = fresh_dir("follow").join("brain");
    let store = open(&dir);
    configure_native(&store, "seed-1");
    let digest = |n: usize| DigestInput {
        sort: format!("{n:016x}"),
        digest: format!("{n:064x}"),
    };
    store
        .import_relation_with_digests("seed-1", "config", vec![config_row("k", "v")], &[digest(1)])
        .unwrap();
    let key = KeyInput {
        sort: format!("{:016x}", 2),
        key: [("key".to_owned(), "k2".to_owned())].into_iter().collect(),
    };
    store
        .replace_relation_rows(
            "seed-1",
            "config",
            1,
            &[key],
            &[config_row("k2", "v2")],
            &[digest(2)],
        )
        .unwrap();
    store
        .replace_interval(
            "seed-1",
            "config",
            2,
            None,
            None,
            &[config_row("k", "v")],
            &[digest(1)],
        )
        .unwrap();
    assert_eq!(store.info().format_version, SEEDED_FORMAT_VERSION);
    drop(store);
    assert_eq!(
        numbers(&dir),
        (SEEDED_FORMAT_VERSION, SEEDED_FORMAT_VERSION)
    );
    clean(&dir);
}

#[test]
fn a_store_at_a_number_this_build_does_not_know_is_refused_and_changes_no_byte() {
    for unknown in [10, 11, 15, 16, 17, 18, 21, 100] {
        let dir = fresh_dir(&format!("unknown-{unknown}")).join("brain");
        drop(open(&dir));
        set_record(&dir, unknown);
        for without_format_file in [false, true] {
            if without_format_file {
                fs::remove_file(dir.join(FORMAT_FILE)).unwrap();
            }
            let before: Vec<_> = ["records.redb", FORMAT_FILE]
                .iter()
                .map(|f| fs::read(dir.join(f)).ok())
                .collect();
            let error = Store::open_dir(&dir, OpenOptions::default())
                .err()
                .unwrap_or_else(|| panic!("format {unknown} must be refused"));
            assert_eq!(error.code, crate::error::FORMAT_UNKNOWN, "format {unknown}");
            assert!(
                error.message.contains(&format!("store format {unknown},")),
                "{}",
                error.message
            );
            assert!(
                error
                    .message
                    .contains("[1, 2, 3, 4, 5, 6, 7, 8, 9, 12, 13, 14, 19, 20, 25, 26, 27, 28]"),
                "{}",
                error.message
            );
            assert!(error.message.ends_with("nothing was changed"));
            let after: Vec<_> = ["records.redb", FORMAT_FILE]
                .iter()
                .map(|f| fs::read(dir.join(f)).ok())
                .collect();
            assert_eq!(
                before, after,
                "format {unknown}: a refused open changed a file"
            );
            // The read-only open refuses it as well.
            if !without_format_file {
                let error = Store::open_dir_read_only(&dir).err().expect("read-only");
                assert_eq!(error.code, crate::error::FORMAT_UNKNOWN, "format {unknown}");
            }
        }
        clean(&dir);
    }
}

#[test]
fn a_number_between_the_native_line_and_the_seeded_number_reads_as_newer_not_older() {
    let error = crate::format::check_version(18).unwrap_err();
    assert!(error.message.contains("newer than"), "{}", error.message);
    let error = crate::format::check_version(0).unwrap_err();
    assert!(error.message.contains("older than"), "{}", error.message);
    assert!(crate::format::check_version(19).is_ok());
    assert!(crate::format::check_version(7).is_ok());
}

#[test]
fn an_older_native_store_upgrades_to_the_native_number_not_the_seeded_one() {
    for older in FORMAT_VERSIONS
        .iter()
        .copied()
        .filter(|&v| v < FORMAT_VERSION && !crate::format::is_seeded(v))
    {
        let dir = fresh_dir(&format!("older-{older}")).join("brain");
        drop(open(&dir));
        set_record(&dir, older);
        let store = open(&dir);
        assert_eq!(
            store.info().format_version,
            FORMAT_VERSION,
            "format {older}"
        );
        drop(store);
        assert_eq!(
            numbers(&dir),
            (FORMAT_VERSION, FORMAT_VERSION),
            "format {older}"
        );
        clean(&dir);
    }
}

#[test]
fn a_native_store_at_the_current_number_is_not_rewritten_by_the_open() {
    let dir = fresh_dir("native-open").join("brain");
    drop(open(&dir));
    let before = fs::read(dir.join(FORMAT_FILE)).unwrap();
    for _ in 0..2 {
        drop(open(&dir));
        drop(open_read_only(&dir));
    }
    assert_eq!(fs::read(dir.join(FORMAT_FILE)).unwrap(), before);
    assert_eq!(numbers(&dir), (FORMAT_VERSION, FORMAT_VERSION));
    clean(&dir);
}

#[test]
fn a_store_the_previous_build_seeded_at_format_7_moves_to_the_seeded_number_when_this_build_opens_it()
 {
    let dir = seeded_dir("previous");
    let kept = {
        let store = open(&dir);
        store
            .import_relation("seed-1", "config", vec![config_row("k3", "v3")])
            .unwrap();
        // Its mark marker is this build's: the seed copied the owner-only marks.
        store
            .read()
            .unwrap()
            .get(&keys::meta(crate::owner_only_marks::MIRROR_MARKER))
            .unwrap()
    };
    assert_eq!(kept.as_deref(), Some(&b"2"[..]));
    // What the previous build wrote: the same records at the native number, with a seed record.
    set_record_raw(&dir, 7);
    assert_eq!(numbers(&dir), (7, 7));
    // The seed id is read as the store is, at its older native format, and nothing is written; a read-only open
    // refuses the store, which a plain open would upgrade first.
    let before = (
        fs::read(dir.join(FORMAT_FILE)).unwrap(),
        fs::read(dir.join(crate::format::RECORDS_FILE)).unwrap(),
    );
    assert_eq!(
        Store::stored_seed_id_at(&dir).unwrap().as_deref(),
        Some("seed-1")
    );
    assert!(Store::open_dir_read_only(&dir).is_err());
    assert_eq!(
        before,
        (
            fs::read(dir.join(FORMAT_FILE)).unwrap(),
            fs::read(dir.join(crate::format::RECORDS_FILE)).unwrap()
        ),
        "a read-only open changed a file"
    );
    // The writable open publishes FORMAT first, then commits the seeded format record; it keeps every record.
    let store = open(&dir);
    assert_eq!(store.info().format_version, SEEDED_FORMAT_VERSION);
    assert!(!store.info().created);
    assert_eq!(store.stored_seed_id().unwrap().as_deref(), Some("seed-1"));
    let config = store
        .read()
        .unwrap()
        .get(&keys::text(keys::CONFIG, &["k3"]))
        .unwrap();
    assert_eq!(config.as_deref(), Some(&b"v3"[..]));
    drop(store);
    assert_eq!(
        numbers(&dir),
        (SEEDED_FORMAT_VERSION, SEEDED_FORMAT_VERSION)
    );
    // A build before the row marks refuses it from now on.
    let error = Store::open_dir_in(&dir, OpenOptions::default(), &[1, 2, 3, 4, 5, 6, 7])
        .err()
        .expect("refused");
    assert_eq!(error.code, crate::error::FORMAT_UNKNOWN);
    clean(&dir);
}

/// (MF-2) A shadow store the build before format 25 seeded carries the seeded number 19. This build opens it, builds
/// the segment-text index in the upgrade's one transaction and moves it to the seeded number 28, with its owner-only
/// marks, its seed record and its rows intact. From then on the build that knows 19 but not 28 refuses it and changes
/// no byte: it would write pages without keeping the new index up to date.
#[test]
fn a_store_the_previous_build_seeded_at_19_moves_to_27_with_its_marks_and_the_previous_build_refuses_it()
 {
    let dir = seeded_dir("previous-19");
    let marker = |store: &Store| {
        store
            .read()
            .unwrap()
            .get(&keys::meta(crate::owner_only_marks::MIRROR_MARKER))
            .unwrap()
    };
    let kept = {
        let store = open(&dir);
        assert!(store.seed_owner_only_held("seed-1").unwrap());
        store
            .import_relation("seed-1", "config", vec![config_row("k3", "v3")])
            .unwrap();
        marker(&store)
    };
    assert_eq!(kept.as_deref(), Some(&b"2"[..]));
    set_record_raw(&dir, 19);
    assert_eq!(numbers(&dir), (19, 19));
    // Every record but the format record and the derived index entries, which the upgrade rewrites.
    let records = || {
        let kv = crate::redb_kv::RedbKv::open_path(&dir.join(crate::format::RECORDS_FILE)).unwrap();
        let mut out = Vec::new();
        kv.snapshot()
            .unwrap()
            .scan(&[], &[0xFF; 64], false, &mut |k, v| {
                if k != keys::meta("format").as_slice() && !k.starts_with(&keys::KEYED_INDEX) {
                    out.push((k.to_vec(), v.to_vec()));
                }
                true
            })
            .unwrap();
        out
    };
    let at_19 = records();
    let store = open(&dir);
    assert_eq!(store.info().format_version, SEEDED_FORMAT_VERSION);
    assert_eq!(SEEDED_FORMAT_VERSION, 28);
    assert_eq!(marker(&store), kept, "the owner-only mark marker");
    assert!(
        crate::owner_only_marks::any_marked(&*store.read().unwrap()).unwrap(),
        "the owner-only hold"
    );
    assert_eq!(store.stored_seed_id().unwrap().as_deref(), Some("seed-1"));
    let read = store.read().unwrap();
    assert_eq!(
        read.get(&keys::text(keys::CONFIG, &["k3"]))
            .unwrap()
            .as_deref(),
        Some(&b"v3"[..])
    );
    assert_eq!(
        crate::keyed_index::stored_entries(&*read).unwrap(),
        crate::keyed_index::expected_entries(&*read).unwrap()
    );
    drop(read);
    drop(store);
    assert!(
        records() == at_19,
        "the upgrade changed a record other than the format and the index"
    );
    assert_eq!(
        numbers(&dir),
        (SEEDED_FORMAT_VERSION, SEEDED_FORMAT_VERSION)
    );
    let files = || -> Vec<_> {
        ["records.redb", FORMAT_FILE]
            .iter()
            .map(|f| fs::read(dir.join(f)).ok())
            .collect()
    };
    let before = files();
    let error = Store::open_dir_in(
        &dir,
        OpenOptions::default(),
        &[1, 2, 3, 4, 5, 6, 7, 8, 9, 12, 13, 14, 19, 20],
    )
    .err()
    .expect("the build that knows 19 but not 28 must refuse the store");
    assert_eq!(error.code, crate::error::FORMAT_UNKNOWN);
    assert!(
        error.message.contains("store format 28,"),
        "{}",
        error.message
    );
    assert_eq!(before, files(), "a refused open changed a file");
    clean(&dir);
}

#[test]
fn a_store_without_a_seed_record_is_never_moved_to_the_seeded_number() {
    let dir = fresh_dir("no-seed").join("brain");
    let store = open(&dir);
    store
        .write(|tx| tx.put(&keys::meta("test/native"), b"kept"))
        .unwrap();
    drop(store);
    for _ in 0..2 {
        assert_eq!(open(&dir).info().format_version, FORMAT_VERSION);
    }
    assert_eq!(numbers(&dir), (FORMAT_VERSION, FORMAT_VERSION));
    clean(&dir);
}

/// A failed precommit FORMAT barrier prevents the seed claim from committing. After the obstacle is removed,
/// the same-handle retry publishes the barrier, commits records and leaves the closed store verified.
fn format_write_failure_then_retry(name: &str, call: impl Fn(&Store) -> Result<()>) {
    let dir = fresh_dir(name).join("brain");
    let store = open(&dir);
    fs::create_dir(dir.join("FORMAT.tmp")).unwrap();
    let error = configure_native_result(&store, "seed-1")
        .expect_err("the FORMAT write fails the context claim");
    assert_eq!(error.code, crate::error::STORE_IO, "{}", error.message);
    assert_eq!(
        crate::format::read(&dir).unwrap().unwrap().format_version,
        FORMAT_VERSION,
        "FORMAT was not written"
    );
    fs::remove_dir(dir.join("FORMAT.tmp")).unwrap();
    configure_native(&store, "seed-1");
    call(&store).unwrap();
    assert_eq!(
        crate::format::read(&dir).unwrap().unwrap().format_version,
        SEEDED_FORMAT_VERSION,
        "the retry on the same handle writes FORMAT"
    );
    assert_eq!(store.info().format_version, SEEDED_FORMAT_VERSION);
    drop(store);
    assert_eq!(
        numbers(&dir),
        (SEEDED_FORMAT_VERSION, SEEDED_FORMAT_VERSION)
    );
    let report = crate::verify::verify_store_dir(&dir, None).unwrap();
    assert_eq!(report.mismatches, Vec::<String>::new());
    assert_eq!(report.verdict, crate::verify::Verdict::Ok);
    clean(&dir);
}

fn configure_native_result(store: &Store, seed_id: &str) -> Result<()> {
    store.configure_seed_fingerprint_context(seed_id, "native-v1")
}

#[test]
fn a_failed_format_write_after_an_import_is_repaired_by_the_retry_on_the_same_handle() {
    format_write_failure_then_retry("format-write-fails-import", |store| {
        store
            .import_relation("seed-1", "config", vec![config_row("k", "v")])
            .map(|_| ())
    });
}

#[test]
fn a_failed_format_write_after_the_hold_record_is_repaired_by_the_retry_on_the_same_handle() {
    format_write_failure_then_retry("format-write-fails-hold", |store| {
        store.seed_owner_only_held("seed-1").map(|_| ())
    });
}

/// Many seed calls publish the seeded number at once after a failed barrier write.
/// The failed call keeps no context, and each concurrent retry must succeed.
#[test]
fn concurrent_publications_of_the_seeded_number_all_succeed() {
    const THREADS: usize = 8;
    for round in 0..60 {
        let dir = fresh_dir(&format!("concurrent-publish-{round}")).join("brain");
        let store = open(&dir);
        fs::create_dir(dir.join("FORMAT.tmp")).unwrap();
        configure_native_result(&store, "seed-1")
            .expect_err("the FORMAT write fails the context claim");
        fs::remove_dir(dir.join("FORMAT.tmp")).unwrap();
        assert_eq!(store.info().format_version, FORMAT_VERSION);
        let barrier = std::sync::Barrier::new(THREADS);
        let results: Vec<Result<()>> = std::thread::scope(|scope| {
            let workers: Vec<_> = (0..THREADS)
                .map(|_| {
                    scope.spawn(|| {
                        barrier.wait();
                        configure_native_result(&store, "seed-1")
                    })
                })
                .collect();
            workers.into_iter().map(|w| w.join().unwrap()).collect()
        });
        for result in results {
            result.unwrap_or_else(|e| panic!("round {round}: {}: {}", e.code, e.message));
        }
        assert_eq!(
            crate::format::read(&dir).unwrap().unwrap().format_version,
            SEEDED_FORMAT_VERSION
        );
        assert_eq!(store.info().format_version, SEEDED_FORMAT_VERSION);
        drop(store);
        assert_eq!(
            numbers(&dir),
            (SEEDED_FORMAT_VERSION, SEEDED_FORMAT_VERSION)
        );
        clean(&dir);
    }
}

/// Concurrent imports into one seeded store, as the addon runs them: all succeed and the store ends at the seeded number.
#[test]
fn concurrent_imports_into_a_new_store_all_succeed() {
    const THREADS: usize = 8;
    for round in 0..60 {
        let dir = fresh_dir(&format!("concurrent-import-{round}")).join("brain");
        let store = open(&dir);
        let barrier = std::sync::Barrier::new(THREADS);
        let results: Vec<Result<()>> = std::thread::scope(|scope| {
            let workers: Vec<_> = (0..THREADS)
                .map(|n| {
                    let (store, barrier) = (&store, &barrier);
                    scope.spawn(move || {
                        barrier.wait();
                        configure_native(store, "seed-1");
                        store
                            .import_relation(
                                "seed-1",
                                "config",
                                vec![config_row(&format!("k{n}"), "v")],
                            )
                            .map(|_| ())
                    })
                })
                .collect();
            workers.into_iter().map(|w| w.join().unwrap()).collect()
        });
        for result in results {
            result.unwrap_or_else(|e| panic!("round {round}: {}: {}", e.code, e.message));
        }
        assert_eq!(store.info().format_version, SEEDED_FORMAT_VERSION);
        drop(store);
        assert_eq!(
            numbers(&dir),
            (SEEDED_FORMAT_VERSION, SEEDED_FORMAT_VERSION)
        );
        clean(&dir);
    }
}

/// `FORMAT` missing from an open store (deleted behind its back): a seed call that commits cannot publish the number,
/// so it fails with `STORE_IO` and the handle stays at the native number rather than reporting a number the directory does not hold.
/// The next open rebuilds `FORMAT` from the committed record.
#[test]
fn a_missing_format_file_fails_the_seed_call_and_leaves_the_handle_at_the_native_number() {
    let dir = fresh_dir("format-missing").join("brain");
    let store = open(&dir);
    fs::remove_file(dir.join(FORMAT_FILE)).unwrap();
    let error =
        configure_native_result(&store, "seed-1").expect_err("a missing FORMAT is not published");
    assert_eq!(error.code, crate::error::STORE_IO, "{}", error.message);
    assert_eq!(store.info().format_version, FORMAT_VERSION);
    assert!(!dir.join(FORMAT_FILE).exists());
    drop(store);
    let store = open(&dir);
    assert!(dir.join(FORMAT_FILE).exists());
    assert!(store.stored_seed_id().unwrap().is_none());
    configure_native(&store, "seed-1");
    store
        .import_relation("seed-1", "config", vec![config_row("k", "v")])
        .unwrap();
    assert_eq!(store.info().format_version, SEEDED_FORMAT_VERSION);
    drop(store);
    assert_eq!(
        numbers(&dir),
        (SEEDED_FORMAT_VERSION, SEEDED_FORMAT_VERSION)
    );
    clean(&dir);
}

/// A closed store a seed of the previous build left part way: a seed record at the native number.
fn partial_dir(name: &str) -> PathBuf {
    let dir = seeded_dir(name);
    set_record_raw(&dir, FORMAT_VERSION);
    assert_eq!(numbers(&dir), (FORMAT_VERSION, FORMAT_VERSION));
    dir
}

fn open_to_resume(dir: &Path) -> Store {
    let options = OpenOptions {
        keep_seed_format: true,
        ..OpenOptions::default()
    };
    Store::open_dir(dir, options).unwrap()
}

#[test]
fn a_partial_seed_store_opened_to_resume_it_stays_at_the_native_number() {
    let dir = partial_dir("resume-open");
    let store = open_to_resume(&dir);
    assert_eq!(store.info().format_version, FORMAT_VERSION);
    assert_eq!(store.stored_seed_id().unwrap().as_deref(), Some("seed-1"));
    drop(store);
    assert_eq!(numbers(&dir), (FORMAT_VERSION, FORMAT_VERSION));
    // The build that started the seed knows only the native line: it opens the store (the older list stands in for it;
    // the options keep this build's own open from moving the store first).
    let keep = OpenOptions {
        keep_seed_format: true,
        ..OpenOptions::default()
    };
    let native_line: Vec<u32> = FORMAT_VERSIONS
        .iter()
        .copied()
        .filter(|&v| v != SEEDED_FORMAT_VERSION)
        .collect();
    drop(Store::open_dir_in(&dir, keep, &native_line).unwrap());
    drop(open_to_resume(&dir));
    assert_eq!(numbers(&dir), (FORMAT_VERSION, FORMAT_VERSION));
    // Any other writable open of it, as a follower's or a status check's, moves it.
    assert_eq!(open(&dir).info().format_version, SEEDED_FORMAT_VERSION);
    assert_eq!(
        numbers(&dir),
        (SEEDED_FORMAT_VERSION, SEEDED_FORMAT_VERSION)
    );
    clean(&dir);
}

#[test]
fn the_first_write_of_the_resumed_seed_moves_the_store_to_the_seeded_number() {
    let digest = |n: usize| DigestInput {
        sort: format!("{n:016x}"),
        digest: format!("{n:064x}"),
    };
    type Call = Box<dyn Fn(&Store)>;
    let calls: Vec<(&str, Call)> = vec![
        (
            "import",
            Box::new(|s| {
                configure_native(s, "seed-1");
                s.import_relation("seed-1", "config", vec![config_row("k2", "v2")])
                    .unwrap();
            }),
        ),
        (
            "hold",
            Box::new(|s| {
                s.seed_owner_only_held("seed-1").unwrap();
            }),
        ),
        (
            "interval",
            Box::new(move |s| {
                s.replace_interval(
                    "seed-1",
                    "config",
                    1,
                    None,
                    None,
                    &[config_row("k", "v")],
                    &[digest(1)],
                )
                .unwrap();
            }),
        ),
        (
            "rows",
            Box::new(move |s| {
                let key = KeyInput {
                    sort: format!("{:016x}", 2),
                    key: [("key".to_owned(), "k2".to_owned())].into_iter().collect(),
                };
                s.replace_relation_rows(
                    "seed-1",
                    "config",
                    1,
                    &[key],
                    &[config_row("k2", "v2")],
                    &[digest(2)],
                )
                .unwrap();
            }),
        ),
    ];
    for (name, call) in calls {
        let dir = partial_dir(&format!("resume-write-{name}"));
        let store = open_to_resume(&dir);
        call(&store);
        assert_eq!(store.info().format_version, SEEDED_FORMAT_VERSION, "{name}");
        drop(store);
        assert_eq!(
            numbers(&dir),
            (SEEDED_FORMAT_VERSION, SEEDED_FORMAT_VERSION),
            "{name}"
        );
        clean(&dir);
    }
}

/// A seed call writes the seeded number in the transaction's view. Commit first publishes the format-28 barrier,
/// then commits records, then updates the open handle from committed state.
#[test]
fn a_seed_call_in_a_transaction_publishes_the_seeded_number_when_the_transaction_commits() {
    let dir = fresh_dir("tx-commit").join("brain");
    let store = open(&dir);
    assert_eq!(store.info().format_version, FORMAT_VERSION);
    let bound = store.begin_transaction(false).unwrap();
    configure_native(&bound, "seed-1");
    bound
        .import_relation("seed-1", "config", vec![config_row("k", "v")])
        .unwrap();
    assert_eq!(
        store.info().format_version,
        FORMAT_VERSION,
        "nothing is committed yet"
    );
    bound.commit_transaction().unwrap();
    assert_eq!(
        store.info().format_version,
        SEEDED_FORMAT_VERSION,
        "the handle follows the commit"
    );
    assert_eq!(
        crate::format::read(&dir).unwrap().unwrap().format_version,
        SEEDED_FORMAT_VERSION,
        "FORMAT follows the commit"
    );
    drop(bound);
    drop(store);
    assert_eq!(
        numbers(&dir),
        (SEEDED_FORMAT_VERSION, SEEDED_FORMAT_VERSION)
    );
    let report = crate::verify::verify_store_dir(&dir, None).unwrap();
    assert_eq!(report.mismatches, Vec::<String>::new());
    assert_eq!(report.verdict, crate::verify::Verdict::Ok);
    clean(&dir);
}

#[test]
fn a_seed_call_in_a_transaction_that_rolls_back_leaves_the_native_number() {
    let dir = fresh_dir("tx-rollback").join("brain");
    let store = open(&dir);
    let bound = store.begin_transaction(false).unwrap();
    configure_native(&bound, "seed-1");
    bound
        .import_relation("seed-1", "config", vec![config_row("k", "v")])
        .unwrap();
    bound.rollback_transaction().unwrap();
    drop(bound);
    assert_eq!(store.info().format_version, FORMAT_VERSION);
    drop(store);
    assert_eq!(numbers(&dir), (FORMAT_VERSION, FORMAT_VERSION));
    clean(&dir);
}

/// Exercise an explicitly lagging sidecar, as an older store or injected fixture can leave it. Normal seeding
/// publishes the format-28 barrier before committing records; the sidecar is read separately from the pin.
/// The copy takes the number from
/// the pinned records, so its `FORMAT`, its records and its manifest agree and it verifies.
#[test]
fn a_snapshot_taken_while_format_lags_the_records_carries_the_pinned_number() {
    let dir = seeded_dir("snapshot-format-lag");
    let store = open(&dir);
    let mut lagging = crate::format::read(&dir).unwrap().unwrap();
    assert_eq!(lagging.format_version, SEEDED_FORMAT_VERSION);
    lagging.format_version = FORMAT_VERSION;
    crate::format::write(&dir, &lagging).unwrap();
    let target = dir.parent().unwrap().join("copy");
    let manifest = store
        .snapshot_to(&target, &crate::snapshot::SnapshotOp::new())
        .unwrap();
    assert_eq!(manifest.engine_format_version, SEEDED_FORMAT_VERSION);
    assert_eq!(
        crate::format::read(&target)
            .unwrap()
            .unwrap()
            .format_version,
        SEEDED_FORMAT_VERSION,
        "the copy's FORMAT follows its records"
    );
    let report = crate::verify::verify_store_dir(&target, None).unwrap();
    assert_eq!(report.mismatches, Vec::<String>::new());
    assert_eq!(report.verdict, crate::verify::Verdict::Ok);
    drop(store);
    clean(&dir);
}

/// A key-value store that stops at the first commit, as a crash right after it would: the commit lands, and every later
/// write transaction fails before it starts.
struct CrashAfterFirstCommit {
    inner: crate::redb_kv::RedbKv,
    committed: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

struct CommitThenCrash {
    inner: Box<dyn crate::kv::KvWrite>,
    committed: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

impl crate::kv::KvRead for CommitThenCrash {
    fn get(&self, key: &[u8]) -> Result<Option<Vec<u8>>> {
        self.inner.get(key)
    }
    fn scan(
        &self,
        start: &[u8],
        end: &[u8],
        reverse: bool,
        f: &mut dyn FnMut(&[u8], &[u8]) -> bool,
    ) -> Result<()> {
        self.inner.scan(start, end, reverse, f)
    }
}

impl crate::kv::KvWrite for CommitThenCrash {
    fn put(&mut self, key: &[u8], value: &[u8]) -> Result<()> {
        self.inner.put(key, value)
    }
    fn delete(&mut self, key: &[u8]) -> Result<()> {
        self.inner.delete(key)
    }
    fn commit(self: Box<Self>) -> Result<u64> {
        let version = self.inner.commit()?;
        self.committed
            .store(true, std::sync::atomic::Ordering::SeqCst);
        Ok(version)
    }
}

impl crate::kv::Kv for CrashAfterFirstCommit {
    fn snapshot(&self) -> Result<Box<dyn crate::kv::KvRead>> {
        self.inner.snapshot()
    }
    fn versioned_snapshot(&self) -> Result<(Box<dyn crate::kv::KvRead + Send>, u64)> {
        self.inner.versioned_snapshot()
    }
    fn begin_write(&self) -> Result<Box<dyn crate::kv::KvWrite>> {
        self.begin_write_exclusive()
    }
    fn begin_write_exclusive(&self) -> Result<Box<dyn crate::kv::KvWrite>> {
        if self.committed.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(crate::StoreError::new(
                crate::error::STORE_IO,
                "the process stopped after its first commit",
            ));
        }
        Ok(Box::new(CommitThenCrash {
            inner: self.inner.begin_write_exclusive()?,
            committed: self.committed.clone(),
        }))
    }
    fn version(&self) -> Result<u64> {
        self.inner.version()
    }
}

/// The format number in the record file, read without opening it.
fn record_number(dir: &Path) -> u32 {
    let bytes = crate::redb_kv::peek(
        &dir.join(crate::format::RECORDS_FILE),
        &keys::meta("format"),
    )
    .expect("a format record");
    serde_json::from_slice::<StoredFormat>(&bytes)
        .unwrap()
        .format_version
}

/// A store an earlier build seeded at an older native format is upgraded along the native line and moved to the seeded
/// number. A crash after the first commit of that open must not leave the store at the native number with its seed
/// record: a build of the native line would open it and read it without its row marks. The move is part of the
/// upgrade's transaction, so the first commit already holds the seeded number; a reopen finds it and the native line refuses it.
#[test]
fn a_crash_after_the_native_upgrade_commits_never_leaves_a_seeded_store_at_the_native_number() {
    for keep_seed_format in [false, true] {
        let dir = seeded_dir(if keep_seed_format {
            "crash-order-keep"
        } else {
            "crash-order"
        });
        set_record_raw(&dir, 7);
        assert_eq!(numbers(&dir), (7, 7));
        let kv = std::sync::Arc::new(CrashAfterFirstCommit {
            inner: crate::redb_kv::RedbKv::open_existing_path(
                &dir.join(crate::format::RECORDS_FILE),
            )
            .unwrap(),
            committed: Default::default(),
        });
        let options = OpenOptions {
            keep_seed_format,
            ..OpenOptions::default()
        };
        let opened = Store::open_kv_in(
            kv,
            std::sync::Arc::new(crate::SystemEnv),
            options,
            FORMAT_VERSIONS,
        );
        if keep_seed_format {
            // An open that keeps the number never upgrades: it refuses before the first commit.
            assert_eq!(
                opened.err().map(|e| e.code),
                Some(crate::error::FORMAT_UPGRADE_REFUSED)
            );
            assert_eq!(record_number(&dir), 7);
            clean(&dir);
            continue;
        }
        drop(opened);
        let after_crash = record_number(&dir);
        assert_ne!(
            after_crash, FORMAT_VERSION,
            "the crash left a seeded store at the native number (keep_seed_format {keep_seed_format})"
        );
        assert_eq!(
            after_crash, SEEDED_FORMAT_VERSION,
            "keep_seed_format {keep_seed_format}"
        );
        // A build of the native line refuses the store, whichever number `FORMAT` still says.
        let error = Store::open_dir_in(
            &dir,
            OpenOptions::default(),
            &[1, 2, 3, 4, 5, 6, 7, 8, 9, 12, 13, 14, 20],
        )
        .err()
        .expect("a build of the native line must refuse the store");
        assert_eq!(error.code, crate::error::FORMAT_UNKNOWN);
        // This build's reopen finishes the move: records and FORMAT at the seeded number, the seed record kept.
        let store = open(&dir);
        assert_eq!(store.info().format_version, SEEDED_FORMAT_VERSION);
        assert_eq!(store.stored_seed_id().unwrap().as_deref(), Some("seed-1"));
        drop(store);
        assert_eq!(
            numbers(&dir),
            (SEEDED_FORMAT_VERSION, SEEDED_FORMAT_VERSION)
        );
        clean(&dir);
    }
}

/// A copy of the closed store in `dir`, taken while a writable handle has the record file open: a record file left as a
/// crash leaves it (not closed cleanly), which a read-only open refuses until a writable open repairs it.
fn unclean_copy(dir: &Path, name: &str) -> PathBuf {
    let copy = fresh_dir(name).join("brain");
    fs::create_dir_all(&copy).unwrap();
    let records = dir.join(crate::format::RECORDS_FILE);
    let held = crate::redb_kv::RedbKv::open_existing_path(&records).unwrap();
    fs::copy(&records, copy.join(crate::format::RECORDS_FILE)).unwrap();
    drop(held);
    fs::copy(dir.join(FORMAT_FILE), copy.join(FORMAT_FILE)).unwrap();
    assert_eq!(
        crate::redb_kv::RedbReadOnlyKv::open_path(&copy.join(crate::format::RECORDS_FILE))
            .err()
            .map(|e| e.code),
        Some(crate::error::STORE_IO),
        "the copy must need redb's recovery"
    );
    copy
}

/// A store an older build wrote, opened to resume a seed (`keep_seed_format`), is refused with `format_upgrade_refused`
/// and stays at its format, with or without `FORMAT`, with or without the concurrent-writes layer (whose open upgraded a
/// store before the store looked at the options) and when the crash left its record file open. The usual open then
/// upgrades it. Before the refusal, this open upgraded the store to this build's format, which the older build refuses.
#[test]
fn an_open_that_keeps_the_format_number_refuses_a_store_an_older_build_wrote() {
    for (version, with_format, concurrent_writes, unclean) in [
        (20, true, false, false),
        (20, false, false, false),
        (20, true, true, false),
        (20, false, true, false),
        (20, false, true, true),
        (20, false, false, true),
        (19, true, false, false),
        (19, false, true, false),
        (19, true, true, true),
        (19, false, false, true),
    ] {
        let name = format!("keep-refuses-{version}-{with_format}-{concurrent_writes}-{unclean}");
        let closed = seeded_dir(&name);
        set_record_raw(&closed, version);
        let dir = if unclean {
            unclean_copy(&closed, &format!("{name}-copy"))
        } else {
            closed.clone()
        };
        if !with_format {
            fs::remove_file(dir.join(FORMAT_FILE)).unwrap();
        }
        let records = fs::read(dir.join(crate::format::RECORDS_FILE)).unwrap();
        let options = OpenOptions {
            keep_seed_format: true,
            concurrent_writes,
            ..OpenOptions::default()
        };
        let case = format!(
            "format {version}, FORMAT {with_format}, concurrent {concurrent_writes}, unclean {unclean}"
        );
        let error = Store::open_dir(&dir, options).err().unwrap_or_else(|| {
            panic!("an open that keeps the number opened an older store ({case})")
        });
        assert_eq!(
            error.code,
            crate::error::FORMAT_UPGRADE_REFUSED,
            "{case}: {}",
            error.message
        );
        assert_eq!(record_number(&dir), version, "{case}");
        if !unclean {
            // redb's recovery of an unclean file rewrites its own pages; a clean file keeps every byte.
            assert!(
                fs::read(dir.join(crate::format::RECORDS_FILE)).unwrap() == records,
                "{case}"
            );
        }
        assert_eq!(dir.join(FORMAT_FILE).exists(), with_format, "{case}");
        if with_format {
            assert_eq!(
                crate::format::read(&dir).unwrap().unwrap().format_version,
                version,
                "{case}"
            );
        }
        // The usual open upgrades it and moves it to the seeded number.
        assert_eq!(
            open(&dir).info().format_version,
            SEEDED_FORMAT_VERSION,
            "{case}"
        );
        clean(&dir);
        clean(&closed);
    }
}

/// The admission asks which seed a store holds before any open that could move its format (`stored_seed_id_at`). A
/// record file a crash left open used to fail that read, and the admission then asked through a writable open, which
/// upgraded the store of another seed before it was refused. The read now repairs the file with redb's own recovery and
/// answers, and the store stays at its format.
#[test]
fn the_seed_id_of_a_store_a_crash_left_open_is_read_without_moving_its_format() {
    let closed = seeded_dir("unclean-seed-id");
    set_record_raw(&closed, 20);
    let dir = unclean_copy(&closed, "unclean-seed-id-copy");
    assert_eq!(
        Store::stored_seed_id_at(&dir).unwrap().as_deref(),
        Some("seed-1")
    );
    assert_eq!(numbers(&dir), (20, 20));
    // A second read needs no repair.
    assert_eq!(
        Store::stored_seed_id_at(&dir).unwrap().as_deref(),
        Some("seed-1")
    );
    clean(&dir);
    clean(&closed);
}

fn keep_options(concurrent_writes: bool) -> OpenOptions {
    OpenOptions {
        keep_seed_format: true,
        concurrent_writes,
        ..OpenOptions::default()
    }
}

/// Sets the number in `FORMAT` only, as a crash between the record commit and the `FORMAT` write leaves it.
fn set_format_file(dir: &Path, version: u32) {
    let mut json: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(dir.join(FORMAT_FILE)).unwrap()).unwrap();
    json["format_version"] = version.into();
    fs::write(
        dir.join(FORMAT_FILE),
        serde_json::to_string_pretty(&json).unwrap(),
    )
    .unwrap();
}

/// An open that keeps the format number judges the format the records are at, not `FORMAT`, which can lag them: a store
/// whose records are at this build's seeded number opens, also when `FORMAT` still names the older number and the crash
/// left the record file needing redb's recovery. Before, a record file that could not be read without a write was judged
/// by the stale `FORMAT` and refused for good as a store an older build wrote.
#[test]
fn an_open_that_keeps_the_format_number_judges_the_records_not_a_format_file_that_lags_them() {
    for (stale, concurrent_writes, unclean) in [
        (19, false, false),
        (19, false, true),
        (19, true, true),
        (20, false, true),
        (20, true, true),
    ] {
        let case = format!("FORMAT {stale}, concurrent {concurrent_writes}, unclean {unclean}");
        let name = format!("keep-stale-{stale}-{concurrent_writes}-{unclean}");
        let closed = seeded_dir(&name);
        assert_eq!(record_number(&closed), SEEDED_FORMAT_VERSION, "{case}");
        set_format_file(&closed, stale);
        let dir = if unclean {
            unclean_copy(&closed, &format!("{name}-copy"))
        } else {
            closed.clone()
        };
        let store = Store::open_dir(&dir, keep_options(concurrent_writes))
            .unwrap_or_else(|e| panic!("{case}: {} {}", e.code, e.message));
        assert_eq!(store.info().format_version, SEEDED_FORMAT_VERSION, "{case}");
        drop(store);
        // `FORMAT` follows the records again.
        assert_eq!(
            numbers(&dir),
            (SEEDED_FORMAT_VERSION, SEEDED_FORMAT_VERSION),
            "{case}"
        );
        clean(&dir);
        clean(&closed);
    }
}

/// A store of an older build that another handle holds is `store_locked` to an open that keeps the format number, and to
/// the admission's seed-id read, never `format_upgrade_refused` read from `FORMAT`: the shadow child asks a locked store
/// again, and refuses one an older build wrote for good. Once the handle lets go, the store, still at its format, is
/// refused as one an older build wrote.
#[test]
fn a_store_another_handle_holds_is_locked_to_an_open_that_keeps_the_format_number() {
    for (version, with_format, concurrent_writes) in [
        (19, true, false),
        (19, true, true),
        (20, true, false),
        (19, false, false),
    ] {
        let case =
            format!("format {version}, FORMAT {with_format}, concurrent {concurrent_writes}");
        let dir = seeded_dir(&format!(
            "keep-held-{version}-{with_format}-{concurrent_writes}"
        ));
        set_record_raw(&dir, version);
        if !with_format {
            fs::remove_file(dir.join(FORMAT_FILE)).unwrap();
        }
        let records = dir.join(crate::format::RECORDS_FILE);
        let held = crate::redb_kv::RedbKv::open_existing_path(&records).unwrap();
        let error = Store::open_dir(&dir, keep_options(concurrent_writes))
            .err()
            .unwrap_or_else(|| panic!("{case}: a held store opened"));
        assert_eq!(
            error.code,
            crate::error::STORE_LOCKED,
            "{case}: {}",
            error.message
        );
        let probe = Store::stored_seed_id_at(&dir)
            .err()
            .unwrap_or_else(|| panic!("{case}: a held store was read"));
        assert_eq!(
            probe.code,
            crate::error::STORE_LOCKED,
            "{case}: {}",
            probe.message
        );
        drop(held);
        assert_eq!(record_number(&dir), version, "{case}");
        let error = Store::open_dir(&dir, keep_options(concurrent_writes))
            .err()
            .unwrap_or_else(|| panic!("{case}: an older store opened"));
        assert_eq!(error.code, crate::error::FORMAT_UPGRADE_REFUSED, "{case}");
        assert_eq!(record_number(&dir), version, "{case}");
        clean(&dir);
    }
}

/// A record at a number of another line (21 to 24: neither the native line nor a seeded number) is `format_unknown`
/// to an open that keeps the format number, as to every other open, not a store an older build wrote: "known" is
/// checked before "would upgrade". The store keeps every byte.
#[test]
fn an_open_that_keeps_the_format_number_reports_a_record_of_another_line_as_unknown() {
    for (version, concurrent_writes) in [(21, false), (24, true)] {
        let case = format!("record {version}, concurrent {concurrent_writes}");
        let dir = seeded_dir(&format!("keep-unknown-{version}-{concurrent_writes}"));
        set_record_raw(&dir, version);
        set_format_file(&dir, 20);
        let before = fs::read(dir.join(crate::format::RECORDS_FILE)).unwrap();
        let error = Store::open_dir(&dir, keep_options(concurrent_writes))
            .err()
            .unwrap_or_else(|| panic!("{case}: opened"));
        assert_eq!(
            error.code,
            crate::error::FORMAT_UNKNOWN,
            "{case}: {}",
            error.message
        );
        assert!(
            fs::read(dir.join(crate::format::RECORDS_FILE)).unwrap() == before,
            "{case}"
        );
        clean(&dir);
    }
}

/// Every record of a store, key and value.
type Records = Vec<(Vec<u8>, Vec<u8>)>;

/// The commit sequence and every record of the store at `dir`, read through a writable open that commits nothing
/// (redb's recovery of a file a crash left open rewrites pages, not records). The commit sequence moves on every commit,
/// an empty one too, so an unchanged pair says nothing was committed.
fn every_record(dir: &Path) -> (u64, Records) {
    let kv =
        crate::redb_kv::RedbKv::open_existing_path(&dir.join(crate::format::RECORDS_FILE)).unwrap();
    let mut out = Vec::new();
    kv.snapshot()
        .unwrap()
        .scan(&[], &[0xFF; 64], false, &mut |k, v| {
            out.push((k.to_vec(), v.to_vec()));
            true
        })
        .unwrap();
    (kv.version().unwrap(), out)
}

/// Runs `edit` in one committed write on the closed record file at `dir` (created when missing), as a damaged file or
/// another build leaves it, without opening the store through this build.
fn edit_closed(dir: &Path, edit: impl FnOnce(&mut dyn crate::kv::KvWrite)) {
    let kv = crate::redb_kv::RedbKv::open_path(&dir.join(crate::format::RECORDS_FILE)).unwrap();
    let mut tx = kv.begin_write().unwrap();
    edit(&mut *tx);
    tx.commit().unwrap();
}

/// A closed store at `dir` that holds a seed record but lost its format record, as a damaged file leaves it.
fn drop_format_record(dir: &Path, case: &str) {
    edit_closed(dir, |tx| {
        assert!(
            tx.get(&keys::meta(crate::seed::MANIFEST))
                .unwrap()
                .is_some(),
            "{case}"
        );
        tx.delete(&keys::meta("format")).unwrap();
    });
}

/// A store that holds a seed record but lost its format record is damaged. An open that keeps the format number refuses
/// it with `store_corrupt` before it would set it up as a new brain: no brain id, source or config is written, with or
/// without the concurrent-writes layer, and also when the crash left the record file open (the read-only look fails, so
/// the writable open judges it). Before, the writable open committed a new brain into the damaged store.
#[test]
fn an_open_that_keeps_the_format_number_refuses_a_seeded_store_without_a_format_record() {
    for (concurrent_writes, unclean) in [(false, false), (true, false), (false, true), (true, true)]
    {
        let case = format!("concurrent {concurrent_writes}, unclean {unclean}");
        let closed = seeded_dir(&format!("keep-no-record-{concurrent_writes}-{unclean}"));
        drop_format_record(&closed, &case);
        let before = every_record(&closed);
        let dir = if unclean {
            unclean_copy(
                &closed,
                &format!("keep-no-record-{concurrent_writes}-{unclean}-copy"),
            )
        } else {
            closed.clone()
        };
        let bytes = fs::read(dir.join(crate::format::RECORDS_FILE)).unwrap();
        let error = Store::open_dir(&dir, keep_options(concurrent_writes))
            .err()
            .unwrap_or_else(|| panic!("{case}: opened a seeded store without a format record"));
        assert_eq!(
            error.code,
            crate::error::STORE_CORRUPT,
            "{case}: {}",
            error.message
        );
        if !unclean {
            assert!(
                fs::read(dir.join(crate::format::RECORDS_FILE)).unwrap() == bytes,
                "{case}"
            );
        }
        // Nothing was committed, and no record was added or changed: no format record (brain id), no source, no config.
        assert!(every_record(&dir) == before, "{case}");
        clean(&dir);
        if unclean {
            clean(&closed);
        }
    }
}

/// The seed check the shadow admission runs before its usual open (`Store::stored_seed_id_at`) refuses a store that holds
/// a seed record but lost its format record with `store_corrupt`, and commits nothing, also when a crash left the record
/// file open. Before, it answered with the seed id, so the admission went on to the usual open, which set the damaged
/// store up as a new brain.
#[test]
fn the_seed_check_refuses_a_seeded_store_without_a_format_record() {
    for unclean in [false, true] {
        let case = format!("unclean {unclean}");
        let closed = seeded_dir(&format!("seed-check-no-record-{unclean}"));
        drop_format_record(&closed, &case);
        let before = every_record(&closed);
        let dir = if unclean {
            unclean_copy(&closed, &format!("seed-check-no-record-{unclean}-copy"))
        } else {
            closed.clone()
        };
        let error = Store::stored_seed_id_at(&dir).err().unwrap_or_else(|| {
            panic!("{case}: answered for a seeded store without a format record")
        });
        assert_eq!(
            error.code,
            crate::error::STORE_CORRUPT,
            "{case}: {}",
            error.message
        );
        assert!(every_record(&dir) == before, "{case}");
        clean(&dir);
        if unclean {
            clean(&closed);
        }
    }
}

/// `test/fixtures/shadow-seed-without-format-record` is what its README says: a store with the seed record of `seed-1`
/// and no format record, so the seed check refuses it as damaged.
#[test]
fn the_fixture_without_a_format_record_is_a_seeded_store_the_seed_check_refuses() {
    let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../test/fixtures/shadow-seed-without-format-record");
    let dir = fresh_dir("fixture-no-format-record").join("brain");
    fs::create_dir_all(&dir).unwrap();
    for name in [crate::format::RECORDS_FILE, FORMAT_FILE] {
        fs::copy(fixture.join(name), dir.join(name)).unwrap();
    }
    let (_, records) = every_record(&dir);
    let value = |key: &[u8]| {
        records
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.clone())
    };
    assert!(value(&keys::meta("format")).is_none());
    let manifest: SeedManifest =
        serde_json::from_slice(&value(&keys::meta(crate::seed::MANIFEST)).unwrap()).unwrap();
    assert_eq!(manifest.seed_id, "seed-1");
    assert_eq!(
        Store::stored_seed_id_at(&dir).err().map(|e| e.code),
        Some(crate::error::STORE_CORRUPT)
    );
    clean(&dir);
}

/// An older store no seed owns (format 20, no seed record) is refused by an open that keeps the format number, like a
/// seeded one: `format_upgrade_refused`, nothing committed, no record and no `FORMAT` changed, with or without `FORMAT`,
/// with or without the concurrent-writes layer, and when a crash left the record file open. An older build's seed writes
/// its progress before it claims the store, so such a store can be one a stopped seed left.
#[test]
fn an_open_that_keeps_the_format_number_refuses_an_older_store_no_seed_owns() {
    for (with_format, concurrent_writes, unclean) in [
        (true, false, false),
        (false, false, false),
        (true, true, false),
        (false, true, false),
        (true, false, true),
        (true, true, true),
    ] {
        let case =
            format!("FORMAT {with_format}, concurrent {concurrent_writes}, unclean {unclean}");
        let name = format!("keep-unowned-{with_format}-{concurrent_writes}-{unclean}");
        let closed = fresh_dir(&name).join("brain");
        drop(open(&closed));
        set_record_raw(&closed, 20);
        // Read from the clean store before the copy: a read of the unclean copy would run redb's recovery on it first.
        let before = every_record(&closed);
        let dir = if unclean {
            unclean_copy(&closed, &format!("{name}-copy"))
        } else {
            closed.clone()
        };
        if !with_format {
            fs::remove_file(dir.join(FORMAT_FILE)).unwrap();
        }
        assert!(
            !before
                .1
                .iter()
                .any(|(k, _)| k == &keys::meta(crate::seed::MANIFEST)),
            "{case}"
        );
        let format_before = fs::read(dir.join(FORMAT_FILE)).ok();
        let error = Store::open_dir(&dir, keep_options(concurrent_writes))
            .err()
            .unwrap_or_else(|| panic!("{case}: upgraded an older store no seed owns"));
        assert_eq!(
            error.code,
            crate::error::FORMAT_UPGRADE_REFUSED,
            "{case}: {}",
            error.message
        );
        assert!(every_record(&dir) == before, "{case}");
        assert_eq!(
            fs::read(dir.join(FORMAT_FILE)).ok(),
            format_before,
            "{case}"
        );
        assert_eq!(record_number(&dir), 20, "{case}");
        clean(&dir);
        if unclean {
            clean(&closed);
        }
    }
}

/// A damaged store with no format record, made in the closed directory `dir`.
#[derive(Clone, Copy, Debug)]
enum NoFormatRecord {
    /// `FORMAT` names a brain, and the record file holds nothing.
    FormatFileEmptyRecords,
    /// No `FORMAT`, and the record file holds one stray record and no format record.
    StrayRecordNoFormatFile,
    /// No `FORMAT`, and the record file holds no record but has a commit (every record was deleted).
    CommitNoRecordNoFormatFile,
}

fn make_no_format_record(dir: &Path, damage: NoFormatRecord) {
    fs::create_dir_all(dir).unwrap();
    match damage {
        NoFormatRecord::FormatFileEmptyRecords => {
            drop(open(dir));
            fs::remove_file(dir.join(crate::format::RECORDS_FILE)).unwrap();
            drop(
                crate::redb_kv::RedbKv::open_path(&dir.join(crate::format::RECORDS_FILE)).unwrap(),
            );
        }
        NoFormatRecord::StrayRecordNoFormatFile => {
            edit_closed(dir, |tx| {
                tx.put(&keys::meta("test/stray"), b"kept").unwrap()
            });
        }
        NoFormatRecord::CommitNoRecordNoFormatFile => {
            edit_closed(dir, |tx| {
                tx.put(&keys::meta("test/stray"), b"gone").unwrap()
            });
            edit_closed(dir, |tx| tx.delete(&keys::meta("test/stray")).unwrap());
        }
    }
}

/// An open that keeps the format number sets a store up as a new brain only when it is empty: no `FORMAT` file and
/// records that hold nothing. A store with no format record but a `FORMAT` file, a stray record or a commit is damaged:
/// `store_corrupt`, and the records and the commit sequence stay as they were, with or without the concurrent-writes
/// layer, and when a crash left the record file open (the read-only look fails, so the writable open judges it).
/// Before, the open set such a store up as a new brain and then refused it (a `FORMAT` file) or kept it (a stray record).
fn refuses_a_store_without_a_format_record_that_is_not_empty(damage: NoFormatRecord) {
    {
        for (concurrent_writes, unclean) in
            [(false, false), (true, false), (false, true), (true, true)]
        {
            let case = format!("{damage:?}, concurrent {concurrent_writes}, unclean {unclean}");
            let name = format!("keep-not-empty-{damage:?}-{concurrent_writes}-{unclean}");
            let closed = fresh_dir(&name).join("brain");
            make_no_format_record(&closed, damage);
            let format_before = fs::read(closed.join(FORMAT_FILE)).ok();
            let before = every_record(&closed);
            assert!(
                !before.1.iter().any(|(k, _)| k == &keys::meta("format")),
                "{case}"
            );
            let dir = if unclean {
                // `unclean_copy` copies `FORMAT` too; a case without one has it removed from the copy.
                fs::write(closed.join(FORMAT_FILE), b"{}").ok();
                let copy = unclean_copy(&closed, &format!("{name}-copy"));
                match &format_before {
                    Some(bytes) => {
                        fs::write(closed.join(FORMAT_FILE), bytes).unwrap();
                        fs::write(copy.join(FORMAT_FILE), bytes).unwrap();
                    }
                    None => {
                        fs::remove_file(closed.join(FORMAT_FILE)).unwrap();
                        fs::remove_file(copy.join(FORMAT_FILE)).unwrap();
                    }
                }
                copy
            } else {
                closed.clone()
            };
            let bytes = fs::read(dir.join(crate::format::RECORDS_FILE)).unwrap();
            let error = Store::open_dir(&dir, keep_options(concurrent_writes))
                .err()
                .unwrap_or_else(|| panic!("{case}: set a damaged store up as a new brain"));
            assert_eq!(
                error.code,
                crate::error::STORE_CORRUPT,
                "{case}: {}",
                error.message
            );
            if !unclean {
                assert!(
                    fs::read(dir.join(crate::format::RECORDS_FILE)).unwrap() == bytes,
                    "{case}"
                );
            }
            assert!(every_record(&dir) == before, "{case}");
            assert_eq!(
                fs::read(dir.join(FORMAT_FILE)).ok(),
                format_before,
                "{case}"
            );
            clean(&dir);
            if unclean {
                clean(&closed);
            }
        }
    }
}

#[test]
fn an_open_that_keeps_the_format_number_refuses_a_format_file_with_empty_records() {
    refuses_a_store_without_a_format_record_that_is_not_empty(
        NoFormatRecord::FormatFileEmptyRecords,
    );
}

#[test]
fn an_open_that_keeps_the_format_number_refuses_a_stray_record_without_a_format_file() {
    refuses_a_store_without_a_format_record_that_is_not_empty(
        NoFormatRecord::StrayRecordNoFormatFile,
    );
}

#[test]
fn an_open_that_keeps_the_format_number_refuses_a_store_with_a_commit_and_no_record() {
    refuses_a_store_without_a_format_record_that_is_not_empty(
        NoFormatRecord::CommitNoRecordNoFormatFile,
    );
}

/// A `FORMAT` file with no record file is damaged too: an open that keeps the format number refuses it with
/// `store_corrupt` and creates no record file. Before, it created one and set it up as a new brain.
#[test]
fn an_open_that_keeps_the_format_number_refuses_a_format_file_without_records() {
    for concurrent_writes in [false, true] {
        let dir = fresh_dir(&format!("keep-format-no-records-{concurrent_writes}")).join("brain");
        drop(open(&dir));
        fs::remove_file(dir.join(crate::format::RECORDS_FILE)).unwrap();
        let format_before = fs::read(dir.join(FORMAT_FILE)).unwrap();
        let error = Store::open_dir(&dir, keep_options(concurrent_writes))
            .err()
            .expect("set a FORMAT file without records up as a new brain");
        assert_eq!(error.code, crate::error::STORE_CORRUPT, "{}", error.message);
        assert!(!dir.join(crate::format::RECORDS_FILE).exists());
        assert_eq!(fs::read(dir.join(FORMAT_FILE)).unwrap(), format_before);
        clean(&dir);
    }
}

/// The only store an open that keeps the format number sets up as a new brain: an empty one, with no `FORMAT` file and
/// a record file that is missing or holds nothing. A positive control: it passes on the code before the fix too, and
/// shows the refusals above do not refuse an empty store.
#[test]
fn an_open_that_keeps_the_format_number_sets_up_an_empty_store() {
    for (concurrent_writes, empty_file) in
        [(false, false), (true, false), (false, true), (true, true)]
    {
        let dir = fresh_dir(&format!("keep-empty-{concurrent_writes}-{empty_file}")).join("brain");
        if empty_file {
            fs::create_dir_all(&dir).unwrap();
            drop(
                crate::redb_kv::RedbKv::open_path(&dir.join(crate::format::RECORDS_FILE)).unwrap(),
            );
        }
        let store = Store::open_dir(&dir, keep_options(concurrent_writes)).unwrap();
        assert!(store.info().created);
        assert_eq!(store.info().format_version, FORMAT_VERSION);
        drop(store);
        assert_eq!(numbers(&dir), (FORMAT_VERSION, FORMAT_VERSION));
        clean(&dir);
    }
}

/// Removes the native-store marker of the closed store at `dir`, so the next writable open writes it again: the open-time
/// write an open that keeps the format number must not make before it refuses.
fn drop_native_marker(dir: &Path) {
    edit_closed(dir, |tx| {
        tx.delete(&crate::owner_only_marks::native_key()).unwrap()
    });
}

/// The refusals a plain open makes after its open-time writes, an open that keeps the format number makes before any:
/// a `FORMAT` that names another brain, and a keyword index of a newer layout. The records and the commit sequence stay
/// as they were. Before, the open wrote the native-store marker first.
#[test]
fn an_open_that_keeps_the_format_number_refuses_before_its_open_time_writes() {
    for (other_brain, concurrent_writes, unclean) in [
        (true, false, false),
        (true, true, false),
        (true, false, true),
        (false, false, false),
        (false, true, false),
        (false, true, true),
    ] {
        let case =
            format!("other brain {other_brain}, concurrent {concurrent_writes}, unclean {unclean}");
        let name = format!("keep-before-writes-{other_brain}-{concurrent_writes}-{unclean}");
        let closed = fresh_dir(&name).join("brain");
        drop(open(&closed));
        drop_native_marker(&closed);
        if other_brain {
            let mut json: serde_json::Value =
                serde_json::from_str(&fs::read_to_string(closed.join(FORMAT_FILE)).unwrap())
                    .unwrap();
            json["brain_id"] = "00000000-0000-4000-8000-000000000000".into();
            fs::write(
                closed.join(FORMAT_FILE),
                serde_json::to_string_pretty(&json).unwrap(),
            )
            .unwrap();
        } else {
            edit_closed(&closed, |tx| {
                let key = keys::keyword_index_state();
                let mut state: serde_json::Value =
                    serde_json::from_slice(&tx.get(&key).unwrap().unwrap()).unwrap();
                state["version"] = 1_000_000.into();
                tx.put(&key, &serde_json::to_vec(&state).unwrap()).unwrap();
            });
        }
        let before = every_record(&closed);
        let format_before = fs::read(closed.join(FORMAT_FILE)).unwrap();
        let dir = if unclean {
            unclean_copy(&closed, &format!("{name}-copy"))
        } else {
            closed.clone()
        };
        let error = Store::open_dir(&dir, keep_options(concurrent_writes))
            .err()
            .unwrap_or_else(|| panic!("{case}: opened"));
        let code = if other_brain {
            crate::error::STORE_CORRUPT
        } else {
            crate::error::FORMAT_UNKNOWN
        };
        assert_eq!(error.code, code, "{case}: {}", error.message);
        assert!(every_record(&dir) == before, "{case}");
        assert_eq!(
            fs::read(dir.join(FORMAT_FILE)).unwrap(),
            format_before,
            "{case}"
        );
        clean(&dir);
        if unclean {
            clean(&closed);
        }
    }
}

#[test]
fn the_rollback_barrier_is_published_before_any_upgrade_record_write() {
    for missing in [false, true] {
        let dir = seeded_dir(&format!("barrier-before-upgrade-{missing}"));
        set_record_raw(&dir, 27);
        if missing {
            fs::remove_file(dir.join(FORMAT_FILE)).unwrap();
        }
        crate::AFTER_SEEDED_BARRIER.with(|hook| {
            *hook.borrow_mut() = Some(Box::new(|| panic!("interrupted after barrier")))
        });
        let result = std::panic::catch_unwind(|| Store::open_dir(&dir, OpenOptions::default()));
        assert!(result.is_err());
        assert_eq!(
            crate::format::read(&dir).unwrap().unwrap().format_version,
            28
        );
        assert_eq!(record_number(&dir), 27);
        assert_eq!(open(&dir).info().format_version, 28);
        clean(&dir);
    }
}

#[test]
fn a_failed_barrier_publication_cannot_commit_seed_context() {
    for bound in [false, true] {
        let dir = fresh_dir(&format!("failed-seed-barrier-{bound}")).join("brain");
        let store = open(&dir);
        let tx = bound.then(|| store.begin_transaction(false).unwrap());
        let handle = tx.as_ref().unwrap_or(&store);
        if bound {
            configure_native(handle, "seed-1");
        }
        fs::create_dir(dir.join("FORMAT.tmp")).unwrap();
        let failed = if bound {
            handle.commit_transaction().map(|_| ())
        } else {
            handle.configure_seed_fingerprint_context("seed-1", "native-v1")
        };
        assert!(failed.is_err());
        assert_eq!(
            crate::format::read(&dir).unwrap().unwrap().format_version,
            FORMAT_VERSION
        );
        assert!(store.stored_seed_id().unwrap().is_none());
        fs::remove_dir(dir.join("FORMAT.tmp")).unwrap();
        if bound {
            handle.rollback_transaction().unwrap();
        }
        drop(tx);
        drop(store);
        assert_eq!(numbers(&dir), (FORMAT_VERSION, FORMAT_VERSION));
        clean(&dir);
    }
}

#[test]
fn an_upgrade_barrier_failure_leaves_both_old_files_untouched() {
    let dir = seeded_dir("failed-upgrade-barrier");
    set_record_raw(&dir, 27);
    let before: Vec<_> = [FORMAT_FILE, crate::format::RECORDS_FILE]
        .map(|f| fs::read(dir.join(f)).unwrap())
        .into();
    fs::create_dir(dir.join("FORMAT.tmp")).unwrap();
    assert!(Store::open_dir(&dir, OpenOptions::default()).is_err());
    let after: Vec<_> = [FORMAT_FILE, crate::format::RECORDS_FILE]
        .map(|f| fs::read(dir.join(f)).unwrap())
        .into();
    assert_eq!(before, after);
    fs::remove_dir(dir.join("FORMAT.tmp")).unwrap();
    assert_eq!(open(&dir).info().format_version, 28);
    clean(&dir);
}

/// Every record of the closed store in `dir`, key and value: what a refused open must leave as it was. (A writable redb
/// open changes housekeeping bytes in the file, so the records are compared, not the file.)
fn all_records(dir: &Path) -> Vec<(Vec<u8>, Vec<u8>)> {
    let kv =
        crate::redb_kv::RedbReadOnlyKv::open_path(&dir.join(crate::format::RECORDS_FILE)).unwrap();
    let mut out = Vec::new();
    kv.snapshot()
        .unwrap()
        .scan(&[], &[0xFF; 64], false, &mut |k, v| {
            out.push((k.to_vec(), v.to_vec()));
            true
        })
        .unwrap();
    out
}

/// Puts another brain's `FORMAT` file at `version` in `dir`: the record file stays this brain's.
fn put_other_brains_format(dir: &Path, version: u32) {
    let mut json: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(dir.join(FORMAT_FILE)).unwrap()).unwrap();
    json["format_version"] = version.into();
    json["brain_id"] = "00000000-0000-4000-8000-000000000abc".into();
    fs::write(
        dir.join(FORMAT_FILE),
        serde_json::to_string_pretty(&json).unwrap(),
    )
    .unwrap();
}

/// Issue 11110 item 2, a partial restore: a record file paired with another brain's `FORMAT` file is refused on the
/// brain id before the open writes anything. A format-19 seeded record file with another brain's `FORMAT` at 28, and a
/// format-20 native record file with another brain's `FORMAT` at 25, are both refused with `store_corrupt`, every
/// record and the `FORMAT` file as they were, and the record file still at its old format.
#[test]
fn a_record_file_with_another_brains_format_is_refused_before_any_write() {
    let seeded = seeded_dir("partial-restore-seeded");
    set_record_raw(&seeded, 19);
    let native = fresh_dir("partial-restore-native").join("brain");
    drop(open(&native));
    set_record_raw(&native, 20);
    for (dir, records_at, format_at) in [
        (&seeded, 19, SEEDED_FORMAT_VERSION),
        (&native, 20, FORMAT_VERSION),
    ] {
        put_other_brains_format(dir, format_at);
        let records = all_records(dir);
        let format_file = fs::read(dir.join(FORMAT_FILE)).unwrap();
        let err = Store::open_dir(dir, OpenOptions::default())
            .err()
            .expect("another brain's FORMAT must be refused");
        assert_eq!(
            err.code,
            crate::error::STORE_CORRUPT,
            "{records_at}: {}",
            err.message
        );
        assert!(
            err.message
                .contains("FORMAT names a different brain than the record file"),
            "{records_at}: {}",
            err.message
        );
        assert_eq!(
            record_number(dir),
            records_at,
            "the refused open upgraded the records"
        );
        assert!(
            all_records(dir) == records,
            "{records_at}: the refused open changed records"
        );
        assert_eq!(
            fs::read(dir.join(FORMAT_FILE)).unwrap(),
            format_file,
            "{records_at}: the refused open changed FORMAT"
        );
        clean(dir);
    }
}
