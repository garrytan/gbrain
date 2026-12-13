//! Damage-only cases (issue 11110 item 5): a brain directory damaged in a way no build writes is refused with a clear
//! error, and the refusal writes nothing. Each case is a brain this build made, damaged by hand while it is closed.
//! The record file with two commit sequences is tested in `redb_kv.rs`, beside the helper that writes the old key.
//! Item 2's last case is here too: a `FORMAT` file beside a record file that holds no format record.

use crate::format::{FORMAT_FILE, RECORDS_FILE};
use crate::kv::Kv;
use crate::{OpenOptions, Store, StoredFormat, get_json, keys, put_json};
use std::fs;
use std::path::{Path, PathBuf};

fn fresh_dir(name: &str) -> PathBuf {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../target/test-tmp")
        .join(format!("damage-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    dir.join("brain")
}

fn clean(dir: &Path) {
    let _ = fs::remove_dir_all(dir.parent().unwrap());
}

/// A closed brain with one record, its format record and `FORMAT` at `version`.
fn brain_at(name: &str, version: u32) -> PathBuf {
    let dir = fresh_dir(name);
    let store = Store::open_dir(&dir, OpenOptions::default()).unwrap();
    store
        .write(|tx| {
            tx.put(&keys::meta("test/damage"), b"kept")?;
            let mut stored: StoredFormat = get_json(&*tx, &keys::meta("format"))?.unwrap();
            stored.format_version = version;
            put_json(tx, &keys::meta("format"), &stored)
        })
        .unwrap();
    drop(store);
    let mut record = crate::format::read(&dir).unwrap().unwrap();
    record.format_version = version;
    crate::format::write(&dir, &record).unwrap();
    dir
}

/// Every record of the closed store, key and value. A writable redb open changes housekeeping bytes in the file, so a
/// refused open is judged by its records, not the file's bytes.
fn records(dir: &Path) -> Vec<(Vec<u8>, Vec<u8>)> {
    let kv = crate::redb_kv::RedbReadOnlyKv::open_path(&dir.join(RECORDS_FILE)).unwrap();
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

fn record_number(dir: &Path) -> u32 {
    let bytes = crate::redb_kv::peek(&dir.join(RECORDS_FILE), &keys::meta("format"))
        .expect("a format record");
    serde_json::from_slice::<StoredFormat>(&bytes)
        .unwrap()
        .format_version
}

/// Item 5b: a `FORMAT` record that names `brain_id` twice is refused, not read with the last one winning. The first
/// names another brain and the last this one, so a reader that keeps the last finds nothing wrong. A plain open
/// refuses it as `format_unknown` (its code for a `FORMAT` it cannot read) and an open that keeps the format number as
/// `store_corrupt`; neither writes a record or `FORMAT`.
#[test]
fn a_format_file_that_names_its_brain_id_twice_is_refused() {
    let dir = brain_at("duplicate-brain-id", crate::format::FORMAT_VERSION);
    let text = fs::read_to_string(dir.join(FORMAT_FILE)).unwrap();
    let real = crate::format::read(&dir).unwrap().unwrap().brain_id;
    let damaged = text.replacen(
        &format!("\"brain_id\": \"{real}\""),
        &format!(
            "\"brain_id\": \"00000000-0000-4000-8000-000000000abc\",\n  \"brain_id\": \"{real}\""
        ),
        1,
    );
    assert_ne!(damaged, text, "the fixture's FORMAT names its brain id");
    fs::write(dir.join(FORMAT_FILE), &damaged).unwrap();
    let before = records(&dir);
    let err = crate::format::read(&dir)
        .err()
        .expect("a FORMAT with two brain ids must not read");
    assert_eq!(err.code, crate::error::FORMAT_UNKNOWN, "{}", err.message);
    assert!(err.message.contains("brain_id"), "{}", err.message);
    let err = Store::open_dir(&dir, OpenOptions::default())
        .err()
        .expect("a plain open must refuse a FORMAT with two brain ids");
    assert_eq!(err.code, crate::error::FORMAT_UNKNOWN, "{}", err.message);
    let kept = OpenOptions {
        keep_seed_format: true,
        ..OpenOptions::default()
    };
    let err = Store::open_dir(&dir, kept)
        .err()
        .expect("an open that keeps the format number must refuse a FORMAT with two brain ids");
    assert_eq!(err.code, crate::error::STORE_CORRUPT, "{}", err.message);
    assert!(records(&dir) == before, "a refused open changed records");
    assert_eq!(fs::read_to_string(dir.join(FORMAT_FILE)).unwrap(), damaged);
    clean(&dir);
}

/// Item 5d: a `FORMAT` that is a symbolic link to a missing file is not read as "no `FORMAT`". Read that way, the open
/// upgrades or creates the records and only then finds it cannot publish `FORMAT` (the link is in the way), and
/// reports `store_locked`, which callers retry. The open refuses with `store_corrupt` naming the link, before it
/// creates or writes a record: a brain at format 20 keeps its records at 20, and a directory with only the link gets
/// no record file.
#[cfg(unix)]
#[test]
fn a_format_symlink_to_a_missing_file_is_refused_before_any_write() {
    let dir = brain_at("dangling-format", 20);
    fs::remove_file(dir.join(FORMAT_FILE)).unwrap();
    std::os::unix::fs::symlink(dir.join("FORMAT.gone"), dir.join(FORMAT_FILE)).unwrap();
    let before = records(&dir);
    let err = Store::open_dir(&dir, OpenOptions::default())
        .err()
        .expect("a dangling FORMAT link must be refused");
    assert_eq!(err.code, crate::error::STORE_CORRUPT, "{}", err.message);
    assert!(err.message.contains("FORMAT.gone"), "{}", err.message);
    assert_eq!(
        record_number(&dir),
        20,
        "the refused open upgraded the records"
    );
    assert!(records(&dir) == before, "the refused open changed records");
    assert!(
        fs::symlink_metadata(dir.join(FORMAT_FILE))
            .unwrap()
            .file_type()
            .is_symlink()
    );
    clean(&dir);

    let dir = fresh_dir("dangling-format-only");
    fs::create_dir_all(&dir).unwrap();
    std::os::unix::fs::symlink(dir.join("FORMAT.gone"), dir.join(FORMAT_FILE)).unwrap();
    let err = Store::open_dir(&dir, OpenOptions::default())
        .err()
        .expect("a dangling FORMAT link must be refused");
    assert_eq!(err.code, crate::error::STORE_CORRUPT, "{}", err.message);
    assert!(
        !dir.join(RECORDS_FILE).exists(),
        "the refused open created a record file"
    );
    clean(&dir);
}

/// Item 2, last case: a store gets its format record before `FORMAT` is written, so a `FORMAT` file beside a record file
/// that holds no format record (some records but not that one, an empty file, or no file) is a damaged store or a
/// partial restore. A plain open refuses it with `store_corrupt` before it opens the record file for writing: it does
/// not set the records up as a new brain, the record file and `FORMAT` keep every byte, and no record file is created.
#[test]
fn a_format_file_beside_records_with_no_format_record_is_refused_before_any_write() {
    let dir = brain_at("format-without-record", crate::format::FORMAT_VERSION);
    let store = Store::open_dir(&dir, OpenOptions::default()).unwrap();
    store.write(|tx| tx.delete(&keys::meta("format"))).unwrap();
    drop(store);
    assert!(
        crate::redb_kv::peek(&dir.join(RECORDS_FILE), &keys::meta("format")).is_none(),
        "the fixture's records hold no format record"
    );
    let empty = fresh_dir("format-with-empty-records");
    fs::create_dir_all(&empty).unwrap();
    fs::copy(dir.join(FORMAT_FILE), empty.join(FORMAT_FILE)).unwrap();
    fs::write(empty.join(RECORDS_FILE), b"").unwrap();
    let missing = fresh_dir("format-without-records");
    fs::create_dir_all(&missing).unwrap();
    fs::copy(dir.join(FORMAT_FILE), missing.join(FORMAT_FILE)).unwrap();
    for (case, dir) in [
        ("no format record", &dir),
        ("empty record file", &empty),
        ("no record file", &missing),
    ] {
        let record_file = fs::read(dir.join(RECORDS_FILE)).ok();
        let format_file = fs::read(dir.join(FORMAT_FILE)).unwrap();
        let err = Store::open_dir(dir, OpenOptions::default())
            .err()
            .unwrap_or_else(|| {
                panic!("{case}: a FORMAT beside records with no format record must be refused")
            });
        assert_eq!(
            err.code,
            crate::error::STORE_CORRUPT,
            "{case}: {}",
            err.message
        );
        assert!(
            fs::read(dir.join(RECORDS_FILE)).ok() == record_file,
            "{case}: the refused open changed or created the record file"
        );
        assert_eq!(
            fs::read(dir.join(FORMAT_FILE)).unwrap(),
            format_file,
            "{case}: the refused open changed FORMAT"
        );
        assert!(
            err.message.contains("no format record"),
            "{case}: {}",
            err.message
        );
    }
    for dir in [&dir, &empty, &missing] {
        clean(dir);
    }
}
