//! Genuine master-format compatibility, without rewriting the archived fixture.
mod common;
use common::TempDir;
use gbrain_store::kv::Kv;
use gbrain_store::redb_kv::RedbKv;
use gbrain_store::{OpenOptions, Store, keys};
use std::fs;
use std::path::{Path, PathBuf};

fn copy_fixture(dir: &TempDir) -> PathBuf {
    let target = dir.path().join("brain");
    fs::create_dir_all(&target).unwrap();
    let fixture =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/seeded-format26-master");
    for name in ["FORMAT", "records.redb"] {
        fs::copy(fixture.join(name), target.join(name)).unwrap();
    }
    target
}
fn files(dir: &Path) -> Vec<Vec<u8>> {
    ["FORMAT", "records.redb"]
        .iter()
        .map(|name| fs::read(dir.join(name)).unwrap())
        .collect()
}
fn verified_test_copy(dir: &Path) {
    // Test seam only: a separately verified native source, never a production inference or fixture edit.
    let kv = RedbKv::open_path(&dir.join("records.redb")).unwrap();
    let mut tx = kv.begin_write().unwrap();
    let key = keys::meta("shadow_seed");
    let mut manifest: serde_json::Value =
        serde_json::from_slice(&tx.get(&key).unwrap().unwrap()).unwrap();
    manifest["fingerprint_context"] = "native-v1".into();
    tx.put(&key, &serde_json::to_vec(&manifest).unwrap())
        .unwrap();
    tx.commit().unwrap();
}
#[test]
fn master_format26_without_verified_rules_refuses_every_open_unchanged() {
    let temp = TempDir::new("master26-unknown");
    let dir = copy_fixture(&temp);
    for readonly in [true, false] {
        let before = files(&dir);
        let result = if readonly {
            Store::open_dir_read_only(&dir)
        } else {
            Store::open_dir(&dir, OpenOptions::default())
        };
        let error = result.err().expect("unknown historical rules must refuse");
        assert_eq!(error.code, "shadow_reseed_required");
        assert!(error.message.contains("Nothing was read or changed"));
        assert!(error.message.contains("gbrain engine shadow reseed --plan"));
        assert!(error.message.contains("--yes --expect <plan_hash>"));
        assert!(
            error
                .message
                .contains("rust/docs/store/seed.md#shadow_reseed_required")
        );
        assert!(error.message.contains("keep the archive unchanged"));
        assert_eq!(files(&dir), before);
    }
}
#[test]
fn verified_master_format26_reads_unchanged_then_writable_open_moves_to27() {
    let temp = TempDir::new("master26-verified");
    let dir = copy_fixture(&temp);
    verified_test_copy(&dir);
    let before = files(&dir);
    let read = Store::open_dir_read_only(&dir).unwrap();
    assert_eq!(read.info().format_version, 26);
    assert_eq!(
        read.get_config("fixture.text-rule").unwrap().as_deref(),
        Some("native-v1")
    );
    drop(read);
    assert_eq!(files(&dir), before);
    let write = Store::open_dir(
        &dir,
        OpenOptions {
            keyword_index_builder: false,
            ..OpenOptions::default()
        },
    )
    .unwrap();
    assert_eq!(write.info().format_version, 28);
    assert_eq!(
        write.get_config("fixture.text-rule").unwrap().as_deref(),
        Some("native-v1")
    );
    drop(write);
    let format: serde_json::Value =
        serde_json::from_slice(&fs::read(dir.join("FORMAT")).unwrap()).unwrap();
    assert_eq!(format["format_version"], 28);
}

#[test]
fn verified_master_format26_resume_publishes27_on_first_seed_write() {
    let temp = TempDir::new("master26-resume");
    let dir = copy_fixture(&temp);
    verified_test_copy(&dir);
    let store = Store::open_dir(
        &dir,
        OpenOptions {
            keep_seed_format: true,
            keyword_index_builder: false,
            ..OpenOptions::default()
        },
    )
    .unwrap();
    assert_eq!(store.info().format_version, 26);
    store
        .configure_seed_fingerprint_context("seed-format26-native", "native-v1")
        .unwrap();
    assert_eq!(store.info().format_version, 28);
    let format: serde_json::Value =
        serde_json::from_slice(&fs::read(dir.join("FORMAT")).unwrap()).unwrap();
    assert_eq!(format["format_version"], 28);
}

#[test]
fn a_seeded_format_without_its_seed_record_refuses_every_open() {
    let temp = TempDir::new("master26-no-seed-record");
    let dir = copy_fixture(&temp);
    {
        let kv = RedbKv::open_path(&dir.join("records.redb")).unwrap();
        let mut tx = kv.begin_write().unwrap();
        tx.delete(&keys::meta("shadow_seed")).unwrap();
        tx.commit().unwrap();
    }
    for readonly in [true, false] {
        let result = if readonly {
            Store::open_dir_read_only(&dir)
        } else {
            Store::open_dir(&dir, OpenOptions::default())
        };
        let error = result
            .err()
            .expect("a seeded format without its seed record must refuse");
        assert_eq!(error.code, "shadow_reseed_required", "{}", error.message);
    }
}

#[test]
fn the_retire_hold_opens_a_store_every_open_refuses_and_holds_it_alone() {
    let temp = TempDir::new("master26-retire-hold");
    let dir = copy_fixture(&temp);
    let refused = Store::open_dir(&dir, OpenOptions::default()).err().unwrap();
    assert_eq!(refused.code, "shadow_reseed_required");
    {
        let hold = Store::hold_to_retire(&dir).unwrap();
        assert!(hold.seed_id().is_some_and(|id| !id.is_empty()));
        assert_eq!(
            Store::hold_to_retire(&dir).err().unwrap().code,
            "store_locked"
        );
        assert_eq!(
            Store::open_dir(&dir, OpenOptions::default())
                .err()
                .unwrap()
                .code,
            "store_locked"
        );
    }
    drop(Store::hold_to_retire(&dir).unwrap());
    let missing = temp.path().join("nothing");
    std::fs::create_dir_all(&missing).unwrap();
    assert!(Store::hold_to_retire(&missing).is_err());
}

#[test]
fn the_retire_hold_refuses_a_record_file_another_brains_format_names() {
    let temp = TempDir::new("master26-retire-hold-other-brain");
    let dir = copy_fixture(&temp);
    let mut record = gbrain_store::format::read(&dir)
        .unwrap()
        .expect("the fixture has a FORMAT file");
    record.brain_id = "00000000-0000-4000-8000-000000000000".to_string();
    gbrain_store::format::write(&dir, &record).unwrap();
    // A retire-only open can rewrite redb housekeeping. Compare logical records, not file pages.
    let records = || {
        let kv = RedbKv::open_existing_path(&dir.join("records.redb")).unwrap();
        let read = kv.snapshot().unwrap();
        let mut rows = Vec::new();
        read.scan(&[], &[0xFF; 64], false, &mut |key, value| {
            rows.push((key.to_vec(), value.to_vec()));
            true
        })
        .unwrap();
        rows
    };
    let before = records();
    let before_format = fs::read(dir.join("FORMAT")).unwrap();
    let refused = Store::hold_to_retire(&dir)
        .err()
        .expect("a FORMAT of another brain must refuse the retire hold");
    assert_eq!(refused.code, "store_corrupt", "{}", refused.message);
    assert_eq!(fs::read(dir.join("FORMAT")).unwrap(), before_format);
    assert_eq!(records(), before);
}
