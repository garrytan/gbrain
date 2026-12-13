//! MF-2, the format 25 upgrade: a brain the previous build left at format 20 has page-body records but no
//! segment-text entries (`keyed_index::SEGMENT_NAMED`, `keyed_index::SEGMENT_RECORDED`). The open that moves it to 25
//! builds them in the upgrade's one transaction. Without them the purge's lookups find no page naming a text and the
//! sweep deletes text a page still reads.

use super::{LOOSE, PAGES, TEXTS_PER_PAGE, add_page, many_rows};
use crate::keyed_index::{
    SEGMENT_NAMED, SEGMENT_RECORDED, expected_entries, segment_text_named, segment_text_stagings,
    stored_entries,
};
use crate::kv::{Kv, KvRead};
use crate::page_body::{from_hex, to_hex};
use crate::test_support::{FaultOp, FaultyKv};
use crate::{OpenOptions, Store, StoredFormat, SystemEnv, get_json, keys, put_json};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::sync::Arc;

/// The format the build before the segment-text entries wrote.
const PREVIOUS_FORMAT: u32 = 20;

fn is_segment_entry(key: &[u8]) -> bool {
    key.len() > keys::KEYED_INDEX.len()
        && key.starts_with(&keys::KEYED_INDEX)
        && [SEGMENT_NAMED, SEGMENT_RECORDED].contains(&key[keys::KEYED_INDEX.len()])
}

fn is_format_record(key: &[u8]) -> bool {
    key == keys::meta("format").as_slice()
}

fn segment_entries(read: &dyn KvRead) -> BTreeSet<Vec<u8>> {
    stored_entries(read)
        .unwrap()
        .into_iter()
        .filter(|k| is_segment_entry(k))
        .collect()
}

fn stored_format(read: &dyn KvRead) -> u32 {
    get_json::<StoredFormat>(read, &keys::meta("format"))
        .unwrap()
        .unwrap()
        .format_version
}

/// Every record of the store, key and value.
fn dump(kv: &dyn Kv) -> Vec<(Vec<u8>, Vec<u8>)> {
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

fn reopen(kv: Arc<dyn Kv>) -> crate::Result<Store> {
    Store::open_kv(kv, Arc::new(SystemEnv), OpenOptions::default())
}

/// A brain as the previous build left it: its record store, the segment-text entries its own writes built, the loose
/// texts and every text (hex).
type PreviousBrain = (Arc<dyn Kv>, BTreeSet<Vec<u8>>, Vec<String>, Vec<String>);

/// An injected fault: the calls that fail, on the keys the function accepts.
type Fault = (&'static [FaultOp], fn(&[u8]) -> bool);

/// The fixture's brain as the previous build left it: the same records, no segment-text entry, format 20. Returns the
/// record store, the segment-text entries the brain's own writes built, the loose texts and every text (hex).
fn previous_build_brain() -> PreviousBrain {
    previous_build_brain_with(&|_| Vec::new())
}

/// [`previous_build_brain`], with the records `damage` names (from the brain's records) put in the same write that
/// moves the brain to format 20, before the segment-text entries go: a damaged key derives none.
fn previous_build_brain_with(
    damage: &dyn Fn(&dyn KvRead) -> Vec<(Vec<u8>, Vec<u8>)>,
) -> PreviousBrain {
    let (store, kv, loose, all) = many_rows(&[]);
    let built = segment_entries(&*store.read().unwrap());
    assert!(
        built.len() >= PAGES * TEXTS_PER_PAGE * 2,
        "{} entries",
        built.len()
    );
    store
        .write(|tx| {
            for (key, value) in damage(&*tx) {
                tx.put(&key, &value)?;
            }
            let mut stale = Vec::new();
            for kind in [SEGMENT_NAMED, SEGMENT_RECORDED] {
                let mut from = keys::KEYED_INDEX.to_vec();
                from.push(kind);
                let to = crate::kv::prefix_end(&from).unwrap();
                tx.scan(&from, &to, false, &mut |k, _| {
                    stale.push(k.to_vec());
                    true
                })?;
            }
            for key in stale {
                tx.delete(&key)?;
            }
            let mut stored: StoredFormat = get_json(&*tx, &keys::meta("format"))?.unwrap();
            stored.format_version = PREVIOUS_FORMAT;
            put_json(tx, &keys::meta("format"), &stored)
        })
        .unwrap();
    drop(store);
    let kv: Arc<dyn Kv> = kv;
    let snapshot = kv.snapshot().unwrap();
    assert!(segment_entries(&*snapshot).is_empty());
    assert_eq!(stored_format(&*snapshot), PREVIOUS_FORMAT);
    (kv, built, loose, all)
}

/// (1) and (5): the open moves a format-20 brain to 25 and builds exactly the segment-text entries the brain's own
/// writes built; the whole index then equals the one derived from the records. An upgrade that fails partway through
/// its segment-text entries or at its commit leaves the brain at 20 with no segment-text entry and every record byte
/// for byte, and the next open upgrades it.
#[test]
fn a_format_20_brain_upgrades_to_25_in_one_transaction_with_the_index_its_writes_build() {
    assert_eq!(crate::format::FORMAT_VERSION, 25);
    let (kv, built, _, _) = previous_build_brain();
    let before = dump(&*kv);
    let faults: [Fault; 3] = [
        (&[FaultOp::Put], is_segment_entry),
        (&[FaultOp::Put], is_format_record),
        (&[FaultOp::Commit], is_format_record),
    ];
    for (ops, fail_on) in faults {
        let faulty: Arc<dyn Kv> = Arc::new(FaultyKv {
            inner: kv.clone(),
            code: crate::error::STORE_IO,
            ops,
            fail_on,
        });
        let err = reopen(faulty).err().expect("the open must fail");
        assert_eq!(err.code, crate::error::STORE_IO, "{ops:?}: {}", err.message);
        let snapshot = kv.snapshot().unwrap();
        assert_eq!(stored_format(&*snapshot), PREVIOUS_FORMAT, "{ops:?}");
        assert!(
            segment_entries(&*snapshot).is_empty(),
            "{ops:?}: the failed upgrade left segment-text entries"
        );
        assert!(
            dump(&*kv) == before,
            "{ops:?}: the failed upgrade changed records"
        );
    }
    let store = reopen(kv.clone()).unwrap();
    assert_eq!(store.info().format_version, 25);
    let read = store.read().unwrap();
    assert_eq!(stored_format(&*read), 25);
    assert_eq!(segment_entries(&*read), built);
    assert_eq!(
        stored_entries(&*read).unwrap(),
        expected_entries(&*read).unwrap()
    );
}

/// (4), the data-loss case: after the upgrade, and again after fresh writes, a text a page still names survives the
/// claim sweep and the segment-text delete; only the texts no page names go.
#[test]
fn after_the_upgrade_a_text_a_page_still_names_survives_the_sweep_and_the_delete() {
    let (kv, _, loose, all) = previous_build_brain();
    let store = reopen(kv).unwrap();
    let named: Vec<String> = all.iter().filter(|s| !loose.contains(s)).cloned().collect();
    assert_eq!(named.len(), PAGES * TEXTS_PER_PAGE);
    // Every text holds one of the forms; only the loose texts go.
    let forms = ["text".to_string(), "claim".to_string()];
    let swept = store
        .sweep_page_texts_for_claims("default", "", &forms, i64::MAX)
        .unwrap();
    let deleted: Vec<String> = serde_json::from_value(swept["deleted"].clone()).unwrap();
    let mut want = loose.clone();
    want.sort();
    assert_eq!(
        deleted, want,
        "the sweep deleted a named text or kept a loose one"
    );
    assert_eq!(
        store.read_segment_texts("default", &named).unwrap().len(),
        named.len()
    );
    assert_eq!(
        store.delete_page_segment_texts("default", &named).unwrap(),
        0
    );
    assert_eq!(
        store.read_segment_texts("default", &named).unwrap().len(),
        named.len()
    );
    // The lookups the purge reads find every named text and its staging.
    {
        let read = store.read().unwrap();
        for sha in &named {
            let sha = from_hex(sha, "sha256").unwrap();
            assert!(segment_text_named(&*read, "default", &sha).unwrap());
            assert_eq!(
                segment_text_stagings(&*read, "default", &sha)
                    .unwrap()
                    .len(),
                1
            );
        }
    }
    // Fresh writes on the upgraded brain: a new page naming new texts, and loose texts beside them.
    let fresh: Vec<String> = (0..TEXTS_PER_PAGE)
        .map(|t| format!("fresh text {t}\n"))
        .collect();
    add_page(&store, PAGES, &fresh);
    let fresh: Vec<String> = fresh
        .iter()
        .map(|b| to_hex(&Sha256::digest(b.as_bytes())))
        .collect();
    let extra: Vec<String> = (0..LOOSE / 6)
        .map(|i| format!("extra {i} claim\n"))
        .collect();
    store
        .stage_segment_texts(
            "default",
            &extra
                .iter()
                .map(|b| super::text_input(b))
                .collect::<Vec<_>>(),
            &Default::default(),
        )
        .unwrap();
    let mut extra: Vec<String> = extra
        .iter()
        .map(|b| to_hex(&Sha256::digest(b.as_bytes())))
        .collect();
    extra.sort();
    let swept = store
        .sweep_page_texts_for_claims("default", "", &forms, i64::MAX)
        .unwrap();
    let deleted: Vec<String> = serde_json::from_value(swept["deleted"].clone()).unwrap();
    assert_eq!(deleted, extra, "the sweep after fresh writes");
    let kept: Vec<String> = named.iter().chain(&fresh).cloned().collect();
    assert_eq!(
        store.delete_page_segment_texts("default", &kept).unwrap(),
        0
    );
    assert_eq!(
        store.read_segment_texts("default", &kept).unwrap().len(),
        kept.len()
    );
    let read = store.read().unwrap();
    assert_eq!(
        stored_entries(&*read).unwrap(),
        expected_entries(&*read).unwrap()
    );
}

/// The first record under one page-body kind, key and value.
fn first_record(read: &dyn KvRead, kind: u8) -> (Vec<u8>, Vec<u8>) {
    let from = crate::page_body::kind_key(kind);
    let mut out = None;
    read.scan(
        &from,
        &crate::kv::prefix_end(&from).unwrap(),
        false,
        &mut |k, v| {
            out = Some((k.to_vec(), v.to_vec()));
            false
        },
    )
    .unwrap();
    out.expect("the fixture holds a record of this kind")
}

/// Issue 11110 item 1, damage only: a format-20 manifest row or recorded text whose key is damaged (one byte too many
/// or too few) is not skipped by the format 25 upgrade, which would leave its text out of the segment-text entries and
/// let the purge delete a text a page still reads. The open refuses with `store_corrupt`, naming the key, and the brain
/// stays at 20 with every record byte for byte and no segment-text entry.
#[test]
fn the_format_25_upgrade_refuses_a_page_body_key_with_a_damaged_length() {
    type Damage = fn(&[u8]) -> Vec<u8>;
    let longer: Damage = |key| [key, &[0x00]].concat();
    let shorter: Damage = |key| key[..key.len() - 1].to_vec();
    let cases = [
        (
            "manifest row, one byte too many",
            crate::page_body::MANIFEST,
            longer,
        ),
        (
            "manifest row, one byte too few",
            crate::page_body::MANIFEST,
            shorter,
        ),
        (
            "recorded text, one byte too many",
            crate::page_body::STAGING_TEXT,
            longer,
        ),
        (
            "recorded text, one byte too few",
            crate::page_body::STAGING_TEXT,
            shorter,
        ),
    ];
    for (case, kind, damage) in cases {
        let damaged = std::cell::RefCell::new(Vec::new());
        let (kv, _, _, _) = previous_build_brain_with(&|read| {
            let (key, value) = first_record(read, kind);
            let expected = if kind == crate::page_body::MANIFEST {
                42
            } else {
                70
            };
            assert_eq!(key.len(), expected, "{case}: the fixture's key");
            *damaged.borrow_mut() = damage(&key);
            vec![(damage(&key), value)]
        });
        let damaged = damaged.into_inner();
        let before = dump(&*kv);
        assert!(
            before.iter().any(|(k, _)| *k == damaged),
            "{case}: the damaged key is stored"
        );
        let err = reopen(kv.clone())
            .err()
            .unwrap_or_else(|| panic!("{case}: the upgrade skipped the damaged key"));
        assert_eq!(
            err.code,
            crate::error::STORE_CORRUPT,
            "{case}: {}",
            err.message
        );
        assert!(
            err.message.contains(&to_hex(&damaged)),
            "{case}: the refusal names the key: {}",
            err.message
        );
        let snapshot = kv.snapshot().unwrap();
        assert_eq!(stored_format(&*snapshot), PREVIOUS_FORMAT, "{case}");
        assert!(segment_entries(&*snapshot).is_empty(), "{case}");
        assert!(
            dump(&*kv) == before,
            "{case}: the refused upgrade changed records"
        );
    }
}

/// The brain the measurement builds and reads: `brain` inside the directory the build step made.
fn measured_brain(dir: &str) -> std::path::PathBuf {
    std::path::Path::new(dir).join("brain")
}

/// The cost of the format 25 upgrade on a large brain, run by hand in two processes (ignored in the suite):
/// `GBRAIN_MF2_MEASURE=build:<rows>:<dir>` writes a format-20 brain with `<rows>` manifest rows (each text named by
/// 10 rows, and one recorded text per text) under `<dir>`; `GBRAIN_MF2_MEASURE=upgrade:<dir>` then runs the upgrade's
/// one exclusive transaction on it and prints its time and the process's peak memory.
#[test]
#[ignore = "a measurement, run by hand"]
fn measure_the_format_25_upgrade() {
    let Ok(spec) = std::env::var("GBRAIN_MF2_MEASURE") else {
        return;
    };
    let peak_kib = || -> u64 {
        std::fs::read_to_string("/proc/self/status")
            .unwrap()
            .lines()
            .find_map(|l| l.strip_prefix("VmHWM:"))
            .and_then(|v| v.trim().trim_end_matches("kB").trim().parse().ok())
            .unwrap()
    };
    let parts: Vec<&str> = spec.split(':').collect();
    match parts.as_slice() {
        ["build", rows, dir] => {
            let rows: usize = rows.parse().unwrap();
            // The fixture overwrites manifest rows and stamps the records as format 20, so it writes only into a
            // directory it makes itself: `create_dir` fails when the path exists, in the same call that makes it, so no
            // existing brain can be opened in its place. The brain is the `brain` directory inside it.
            std::fs::create_dir(dir).unwrap_or_else(|e| {
                panic!("{dir}: the fixture builder writes only into a directory it makes ({e})")
            });
            let dir = &measured_brain(dir);
            let store = Store::open_dir(dir, OpenOptions::default()).unwrap();
            add_page(&store, 0, &["template text\n".to_string()]);
            drop(store);
            let kv =
                crate::redb_kv::RedbKv::open_existing_path(&dir.join(crate::format::RECORDS_FILE))
                    .unwrap();
            let snapshot = kv.snapshot().unwrap();
            let first = |kind: u8| {
                let from = crate::page_body::kind_key(kind);
                let mut found = None;
                snapshot
                    .scan(
                        &from,
                        &crate::kv::prefix_end(&from).unwrap(),
                        false,
                        &mut |k, v| {
                            found = Some((k.to_vec(), v.to_vec()));
                            false
                        },
                    )
                    .unwrap();
                found.unwrap()
            };
            let (manifest_key, manifest_value) = first(crate::page_body::MANIFEST);
            let (recorded_key, recorded_value) = first(crate::page_body::STAGING_TEXT);
            drop(snapshot);
            let mut row: serde_json::Value = serde_json::from_slice(&manifest_value).unwrap();
            let staging = &recorded_key[2..recorded_key.len() - 32];
            let mut tx = kv.begin_write().unwrap();
            for i in 0..rows {
                let text = (i / 10) as u64;
                let sha: [u8; 32] = Sha256::digest(text.to_be_bytes()).into();
                row["sha256"] = to_hex(&sha).into();
                let mut key = manifest_key[..2].to_vec();
                key.extend_from_slice(&(1_000 + (i / 1_000) as u64).to_be_bytes());
                key.extend_from_slice(&((i % 1_000) as u64 + 1).to_be_bytes());
                key.extend_from_slice(&manifest_key[18..]);
                tx.put(&key, &serde_json::to_vec(&row).unwrap()).unwrap();
                if i % 10 == 0 {
                    let mut key = recorded_key[..2].to_vec();
                    key.extend_from_slice(staging);
                    key.extend_from_slice(&sha);
                    tx.put(&key, &recorded_value).unwrap();
                }
                if i % 50_000 == 49_999 {
                    tx.commit().unwrap();
                    tx = kv.begin_write().unwrap();
                }
            }
            let mut stale = Vec::new();
            for kind in [SEGMENT_NAMED, SEGMENT_RECORDED] {
                let mut from = keys::KEYED_INDEX.to_vec();
                from.push(kind);
                tx.scan(
                    &from,
                    &crate::kv::prefix_end(&from).unwrap(),
                    false,
                    &mut |k, _| {
                        stale.push(k.to_vec());
                        true
                    },
                )
                .unwrap();
            }
            for key in stale {
                tx.delete(&key).unwrap();
            }
            let mut stored: StoredFormat = get_json(&*tx, &keys::meta("format")).unwrap().unwrap();
            stored.format_version = PREVIOUS_FORMAT;
            put_json(&mut *tx, &keys::meta("format"), &stored).unwrap();
            tx.commit().unwrap();
            println!("MEASURE built {rows} manifest rows at format {PREVIOUS_FORMAT}");
        }
        ["upgrade", dir] => {
            let path = measured_brain(dir).join(crate::format::RECORDS_FILE);
            let kv = crate::redb_kv::RedbKv::open_existing_path(&path).unwrap();
            let before = peak_kib();
            let started = std::time::Instant::now();
            let stored = crate::upgrade_format_to(&kv, crate::format::FORMAT_VERSION).unwrap();
            let held = started.elapsed();
            assert_eq!(stored.format_version, 25);
            let read = kv.snapshot().unwrap();
            let entries = segment_entries(&*read).len();
            println!(
                "MEASURE upgrade held the writer {:.2}s, wrote {entries} segment-text entries, peak memory {} MiB \
                 (before the upgrade {} MiB), records file {} MiB",
                held.as_secs_f64(),
                peak_kib() / 1024,
                before / 1024,
                std::fs::metadata(&path).unwrap().len() / (1024 * 1024)
            );
        }
        ["read", dir] => {
            // The baseline: one write transaction that reads every record the upgrade reads and writes nothing.
            let path = measured_brain(dir).join(crate::format::RECORDS_FILE);
            let kv = crate::redb_kv::RedbKv::open_existing_path(&path).unwrap();
            let started = std::time::Instant::now();
            let tx = kv.begin_write_exclusive().unwrap();
            let mut bytes = 0usize;
            for kind in [crate::page_body::MANIFEST, crate::page_body::STAGING_TEXT] {
                let from = crate::page_body::kind_key(kind);
                tx.scan(
                    &from,
                    &crate::kv::prefix_end(&from).unwrap(),
                    false,
                    &mut |k, v| {
                        bytes += k.len() + v.len();
                        true
                    },
                )
                .unwrap();
            }
            drop(tx);
            println!(
                "MEASURE a read of the same records took {:.2}s ({} MiB), peak memory {} MiB",
                started.elapsed().as_secs_f64(),
                bytes / (1024 * 1024),
                peak_kib() / 1024
            );
        }
        _ => panic!("GBRAIN_MF2_MEASURE={spec}"),
    }
}
