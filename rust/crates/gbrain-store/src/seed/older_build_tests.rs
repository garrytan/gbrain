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
/// The formats the native line opens without the seeded number (the trunk before this change).
const NATIVE_LINE_KNOWN: &[u32] = &[1, 2, 3, 4, 5, 6, 7, 8, 9, 12, 13, 14, 20];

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
            "this brain has store format 19, newer than the formats this build opens ([1, 2, 3, 4, 5, 6, 7]); nothing was changed"
        );
        assert_eq!(before, files(&dir), "a refused open changed a file");
    }
    let _ = fs::remove_dir_all(dir.parent().unwrap());
}

#[test]
fn a_build_of_the_native_line_without_19_refuses_a_seeded_store_and_changes_no_byte() {
    let dir = seeded_store_dir("refuse-native-line");
    for without_format_file in [false, true] {
        if without_format_file {
            fs::remove_file(dir.join("FORMAT")).unwrap();
        }
        let before = files(&dir);
        let error = Store::open_dir_in(&dir, OpenOptions::default(), NATIVE_LINE_KNOWN)
            .err()
            .expect("a build that does not list 19 must refuse a seeded store");
        assert_eq!(error.code, crate::error::FORMAT_UNKNOWN);
        assert!(
            error.message.starts_with("this brain has store format 19,"),
            "{}",
            error.message
        );
        assert_eq!(before, files(&dir), "a refused open changed a file");
    }
    let _ = fs::remove_dir_all(dir.parent().unwrap());
}
