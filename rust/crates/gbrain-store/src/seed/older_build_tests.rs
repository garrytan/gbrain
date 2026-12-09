//! A build from before the owner-only row marks (the base release, before PR 10756) against a store this build seeded.
//! That build judges a store only by its format number on open: it refuses a number outside the formats it knows, which
//! end at 7, and ignores the `M owner_only_mirror` marker's value, so a seeded store at 7 would be opened and its marked
//! rows shown. The number of a seeded store is therefore one that build does not know (`format::SEEDED_FORMAT_VERSION`).

use crate::{OpenOptions, Store, keys};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

/// The formats the base release opens (`FORMAT_VERSIONS` there): 1 to 7.
const BASE_RELEASE_KNOWN: &[u32] = &[1, 2, 3, 4, 5, 6, 7];
/// The formats the native line opened before the seeded number existed.
const NATIVE_LINE_KNOWN: &[u32] = &[1, 2, 3, 4, 5, 6, 7, 8, 9, 12, 13, 14, 20];
/// The formats the build before format 25 opens: it knows the seeded number 19 but not 26, so it must refuse a store
/// this build seeded or moved to 28, which carries the segment-text index it would not keep up to date.
const PREVIOUS_BUILD_KNOWN: &[u32] = &[1, 2, 3, 4, 5, 6, 7, 8, 9, 12, 13, 14, 19, 20];
/// The unmerged build before the matcher knows format 27 but writes purge hashes with native text rules.
const BEFORE_MATCHER_KNOWN: &[u32] = &[1, 2, 3, 4, 5, 6, 7, 8, 9, 12, 13, 14, 19, 20, 25, 26, 27];
/// The last build before fingerprint context knows seeded format 26 but cannot enforce its new text rules.
const BEFORE_CONTEXT_KNOWN: &[u32] = &[1, 2, 3, 4, 5, 6, 7, 8, 9, 12, 13, 14, 19, 20, 25, 26];

fn fresh_dir(name: &str) -> PathBuf {
    let dir =
        std::env::temp_dir().join(format!("gbrain-older-seeded-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    dir
}

fn files(dir: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().path())
        .map(|p| (p.clone(), fs::read(&p).unwrap()))
        .collect()
}

/// A closed shadow store: a new store whose seed claimed it and whose primary held owner-only data, so a row mark would
/// matter to a reader.
fn seeded_store_dir(name: &str) -> PathBuf {
    let dir = fresh_dir(name).join("brain");
    let store = Store::open_dir(&dir, OpenOptions::default()).unwrap();
    store
        .configure_seed_fingerprint_context("seed-1", "native-v1")
        .unwrap();
    assert!(store.seed_owner_only_held("seed-1").unwrap());
    assert!(
        store
            .read()
            .unwrap()
            .get(&keys::meta(crate::seed::MANIFEST))
            .unwrap()
            .is_some()
    );
    drop(store);
    dir
}

#[test]
fn a_build_before_the_row_marks_refuses_a_seeded_store_and_changes_no_byte() {
    let dir = seeded_store_dir("refuse");
    for without_format_file in [false, true] {
        if without_format_file {
            // Without FORMAT the format record inside the store decides, still before any write.
            fs::remove_file(dir.join("FORMAT")).unwrap();
        }
        let before = files(&dir);
        let error = Store::open_dir_in(&dir, OpenOptions::default(), BASE_RELEASE_KNOWN)
            .err()
            .expect("the base release must refuse a seeded store: it ignores its row marks");
        assert_eq!(error.code, crate::error::FORMAT_UNKNOWN);
        assert_eq!(
            error.message,
            format!(
                "this brain has store format {}, newer than the formats this build opens ([1, 2, 3, 4, 5, 6, 7]); nothing was changed",
                crate::format::SEEDED_FORMAT_VERSION
            )
        );
        assert_eq!(before, files(&dir), "a refused open changed a file");
    }
    let _ = fs::remove_dir_all(dir.parent().unwrap());
}

#[test]
fn a_build_without_the_seeded_number_refuses_a_seeded_store_and_changes_no_byte() {
    let dir = seeded_store_dir("refuse-native-line");
    for known in [
        NATIVE_LINE_KNOWN,
        PREVIOUS_BUILD_KNOWN,
        BEFORE_CONTEXT_KNOWN,
        BEFORE_MATCHER_KNOWN,
    ] {
        for without_format_file in [false, true] {
            if without_format_file {
                let _ = fs::remove_file(dir.join("FORMAT"));
            }
            let before = files(&dir);
            let error = Store::open_dir_in(&dir, OpenOptions::default(), known)
                .err()
                .expect("a build that does not list the seeded number must refuse a seeded store");
            assert_eq!(error.code, crate::error::FORMAT_UNKNOWN);
            assert!(
                error.message.starts_with(&format!(
                    "this brain has store format {},",
                    crate::format::SEEDED_FORMAT_VERSION
                )),
                "{known:?}: {}",
                error.message
            );
            assert_eq!(
                before,
                files(&dir),
                "{known:?}: a refused open changed a file"
            );
        }
        // Put FORMAT back for the next build.
        drop(Store::open_dir(&dir, OpenOptions::default()).unwrap());
    }
    let _ = fs::remove_dir_all(dir.parent().unwrap());
}
