//! Store format 15 adds the core edit notices: a brain at format 14 (the top format before it) or at format 8 opens,
//! keeps every record it held, is stamped 15 and has an empty notice family that then takes notices; a build that
//! stops at format 14 refuses a format-15 brain with `format_unknown` and changes no byte.

use super::*;
use crate::kv::Kv;
use crate::pages::{PageInput, PutPageOptions};
use crate::{OpenOptions, StoredFormat, SystemEnv};
use std::sync::Arc;

fn env() -> Arc<dyn crate::env::Env> {
    Arc::new(SystemEnv)
}

/// Every record of a store, key and value, without the format record (the upgrade rewrites only that).
fn records(kv: &dyn Kv) -> Vec<(Vec<u8>, Vec<u8>)> {
    let format_key = keys::meta("format");
    let mut out = Vec::new();
    kv.snapshot()
        .unwrap()
        .scan(&[], &[0xFF; 64], false, &mut |k, v| {
            if k != format_key.as_slice() {
                out.push((k.to_vec(), v.to_vec()));
            }
            true
        })
        .unwrap();
    out
}

/// Every record under the notice tag.
fn notice_records(kv: &dyn Kv) -> usize {
    let mut n = 0;
    scan_prefix(
        &*kv.snapshot().unwrap(),
        &[keys::CORE_EDIT_NOTICE],
        false,
        &mut |_, _| {
            n += 1;
            true
        },
    )
    .unwrap();
    n
}

fn stored_version(kv: &dyn Kv) -> u32 {
    let stored: StoredFormat = get_json(&*kv.snapshot().unwrap(), &keys::meta("format"))
        .unwrap()
        .unwrap();
    stored.format_version
}

/// A brain as a format-`version` build left it: two pages (with their chunks and keyed entries), no notice, the
/// format record at `version`.
fn brain_at(version: u32) -> Arc<dyn Kv> {
    let kv = crate::test_support::mem_kv();
    let store = Store::open_kv(kv.clone(), env(), OpenOptions::default()).unwrap();
    for (slug, body) in [
        ("core/identity", "Alice works at Acme on the widget launch."),
        ("notes/plan", "The launch plan, second draft."),
    ] {
        let input: PageInput =
            serde_json::from_value(json!({"type": "note", "title": slug, "compiled_truth": body}))
                .unwrap();
        let options: PutPageOptions = serde_json::from_value(json!({})).unwrap();
        store.put_page(slug, &input, &options).unwrap();
    }
    store
        .write(|tx| {
            let mut stored: StoredFormat = get_json(&*tx, &keys::meta("format"))?.unwrap();
            stored.format_version = version;
            put_json(tx, &keys::meta("format"), &stored)
        })
        .unwrap();
    drop(store);
    assert_eq!(notice_records(&*kv), 0);
    kv
}

fn notice(slug: &str) -> CoreEditNoticeInput {
    serde_json::from_value(json!({
        "sourceId": "default", "slug": slug, "revision": "r1", "actor": "remote:agent",
    }))
    .unwrap()
}

#[test]
fn format_15_is_this_build_s_format_and_the_one_that_added_the_notices() {
    assert_eq!(ADDED_AT_FORMAT, crate::FORMAT_VERSION);
    assert!(crate::FORMAT_VERSIONS.contains(&ADDED_AT_FORMAT));
    // The format below it is 14, the top format before the notices.
    let below = crate::FORMAT_VERSIONS
        .iter()
        .copied()
        .filter(|v| *v < ADDED_AT_FORMAT)
        .max();
    assert_eq!(below, Some(14));
}

#[test]
fn a_format_14_or_format_8_brain_upgrades_to_15_keeps_every_record_and_starts_with_no_notice() {
    for base in [14, 8] {
        let kv = brain_at(base);
        let before = records(&*kv);
        let store = Store::open_kv(kv.clone(), env(), OpenOptions::default()).unwrap();
        assert_eq!(store.info().format_version, ADDED_AT_FORMAT, "from {base}");
        assert_eq!(stored_version(&*kv), ADDED_AT_FORMAT, "from {base}");
        assert!(
            records(&*kv) == before,
            "the upgrade from format {base} changed a record other than the format record"
        );
        assert_eq!(notice_records(&*kv), 0, "from {base}");
        assert!(
            store
                .list_pending_core_edit_notices(None)
                .unwrap()
                .is_empty()
        );
        // The family is usable: a notice is filed, listed and acknowledged.
        let id = store
            .insert_core_edit_notice(&notice("core/identity"))
            .unwrap();
        let pending = store.list_pending_core_edit_notices(None).unwrap();
        assert_eq!(pending.len(), 1, "from {base}");
        assert_eq!(pending[0]["slug"], "core/identity");
        assert!(notice_records(&*kv) > 0);
        assert_eq!(
            store
                .ack_core_edit_notices("default", "core/identity", Some(id as i64))
                .unwrap(),
            1,
            "from {base}"
        );
        assert!(
            store
                .list_pending_core_edit_notices(None)
                .unwrap()
                .is_empty(),
            "from {base}"
        );
        drop(store);
        // A second open finds the brain at 15 and changes nothing.
        let after = records(&*kv);
        drop(Store::open_kv(kv.clone(), env(), OpenOptions::default()).unwrap());
        assert!(
            records(&*kv) == after,
            "from {base}: a reopen changed a record"
        );
        assert_eq!(stored_version(&*kv), ADDED_AT_FORMAT);
    }
}

#[test]
fn a_build_that_stops_at_format_14_refuses_a_format_15_brain_and_changes_no_byte() {
    let kv = brain_at(14);
    let store = Store::open_kv(kv.clone(), env(), OpenOptions::default()).unwrap();
    store
        .insert_core_edit_notice(&notice("core/identity"))
        .unwrap();
    drop(store);
    let before = records(&*kv);
    let older: Vec<u32> = crate::FORMAT_VERSIONS
        .iter()
        .copied()
        .filter(|v| *v <= 14)
        .collect();
    let err = Store::open_kv_in(kv.clone(), env(), OpenOptions::default(), &older)
        .err()
        .expect("a format-14 build must refuse a format-15 brain");
    assert_eq!(err.code, crate::error::FORMAT_UNKNOWN, "{}", err.message);
    assert_eq!(
        err.message,
        format!(
            "this brain has store format {ADDED_AT_FORMAT}, newer than the formats this build opens ({older:?}); nothing was changed"
        )
    );
    assert!(records(&*kv) == before, "the refused open changed a record");
    assert_eq!(stored_version(&*kv), ADDED_AT_FORMAT);
}
