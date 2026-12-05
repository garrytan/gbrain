//! The optional stored field `PromotionRecord::holder_unproven` is harmless:
//!
//! - a record without the mark is stored as the very bytes the build before the field wrote (golden bytes taken from
//!   345113728f's own code, not worked out by hand);
//! - the mark shows in no read-out of the promotion family: every read the addon binds returns the same value for a
//!   marked record as for the same record unmarked, and marking writes no key but the record's own;
//! - a build before the field reads a marked record (a mirror of its struct, which has no `deny_unknown_fields`).
//!
//! The follower's own use of the mark is tested in `seed/follow/tests/promotions.rs`.

use super::*;
use crate::concept_rebuild::StatedKindLists;
use crate::env::Env;
use crate::guest_marks::GuestMarkInsert;
use crate::pages::{PageInput, PutPageOptions};
use crate::sources::SourceInput;
use serde::{Deserialize, Serialize};
use std::sync::Arc;

/// The clock of every store here, so two stores that take the same steps hold the same bytes.
const NOW_US: i64 = 1_767_409_445_123_456;
const REQUEST: &str = "00000000-0000-4000-8000-000000000002";

struct Fixed;

impl Env for Fixed {
    fn now_micros(&self) -> i64 {
        NOW_US
    }
    fn new_uuid(&self) -> String {
        "00000000-0000-4000-8000-0000000000aa".to_owned()
    }
}

/// What 345113728f (the reviewed head, before the field) wrote for the record `record(false, true)`, from a temporary
/// test run in a detached worktree of that commit (`serde_json::to_vec` of its `PromotionRecord`).
const OLD_FULL: &str = r#"{"id":7,"promoted_by_kind":"cli","promoted_by_id":"local","promoted_at_us":1767409445123456,"request_id":"00000000-0000-4000-8000-000000000002"}"#;
/// The same for a record whose `request_id` is `None`.
const OLD_NO_REQUEST: &str = r#"{"id":7,"promoted_by_kind":"cli","promoted_by_id":"local","promoted_at_us":1767409445123456}"#;
/// What this build writes for the record `record(true, true)`: the old bytes and one more key at the end.
const MARKED_FULL: &str = r#"{"id":7,"promoted_by_kind":"cli","promoted_by_id":"local","promoted_at_us":1767409445123456,"request_id":"00000000-0000-4000-8000-000000000002","holder_unproven":true}"#;

fn record(marked: bool, request: bool) -> PromotionRecord {
    PromotionRecord {
        id: 7,
        promoted_by_kind: "cli".into(),
        promoted_by_id: "local".into(),
        promoted_at_us: NOW_US,
        request_id: request.then(|| REQUEST.to_owned()),
        holder_unproven: marked,
    }
}

fn text(bytes: &[u8]) -> &str {
    std::str::from_utf8(bytes).unwrap()
}

fn put(store: &Store, source: &str, slug: &str) -> u64 {
    let input: PageInput =
        serde_json::from_value(json!({"type": "note", "title": slug, "compiled_truth": "body"}))
            .unwrap();
    let opts: PutPageOptions = serde_json::from_value(json!({ "sourceId": source })).unwrap();
    store.put_page(slug, &input, &opts).unwrap();
    store.read_page_id_in_source(slug, source).unwrap().unwrap()
}

fn link(page: u64, slug: &str, by: &str, request: Option<&str>) -> GuestPromotionLink {
    serde_json::from_value(json!({
        "guestPageId": page, "targetSource": "default", "targetSlug": slug,
        "byKind": "cli", "byId": by, "requestId": request,
    }))
    .unwrap()
}

fn raw(store: &Store, key: &[u8]) -> Vec<u8> {
    store.read().unwrap().get(key).unwrap().unwrap()
}

/// Every key and value of the store.
fn everything(store: &Store) -> Vec<(Vec<u8>, Vec<u8>)> {
    let read = store.read().unwrap();
    let mut out = Vec::new();
    read.scan(&[1], &crate::snapshot::KEY_END, false, &mut |k, v| {
        out.push((k.to_vec(), v.to_vec()));
        true
    })
    .unwrap();
    out
}

/// What the follower does to a record: names no row as its holder.
fn mark_unproven(store: &Store, page: u64, slug: &str) {
    store
        .write(|tx| {
            let id = stored_promotion(&*tx, page, "default", slug)?.unwrap().id;
            assert!(remove_promotion_at(
                tx,
                id,
                page,
                "default",
                slug,
                Holder::Unproven
            )?);
            Ok(())
        })
        .unwrap();
}

/// A guest note in `guests` that has a mark and is promoted to `default/notes/a` (a page there) and to
/// `default/notes/gone` (no page there). With `marked`, both records are marked as the follower marks them.
fn scenario(marked: bool) -> (Store, u64) {
    let store = crate::test_support::store_on(Arc::new(Fixed));
    store
        .upsert_source(&SourceInput {
            id: "guests".into(),
            ..Default::default()
        })
        .unwrap();
    let note = put(&store, "guests", "notes/a");
    put(&store, "default", "notes/a");
    store
        .upsert_guest_source("guests", &["w".into()], "external_untrusted")
        .unwrap();
    let guest_mark: GuestMarkInsert = serde_json::from_value(json!({
        "sourceId": "guests", "slug": "notes/a", "audienceMember": "a", "groupSlug": "g",
        "senderLabel": "s", "writerKind": "oauth_client", "writerId": "broker-a", "requestId": "r",
    }))
    .unwrap();
    store.insert_guest_mark(&guest_mark).unwrap();
    store
        .link_guest_promotion(&link(note, "notes/a", "one", Some(REQUEST)))
        .unwrap();
    store
        .link_guest_promotion(&link(note, "notes/gone", "one", None))
        .unwrap();
    if marked {
        mark_unproven(&store, note, "notes/a");
        mark_unproven(&store, note, "notes/gone");
    }
    (store, note)
}

/// Every read of the promotion family the addon binds (`gbrain-napi` `families/guest_marks.rs` and
/// `families/concept_rebuild.rs`), as the value the addon resolves: `Brain::run` is `serde_json::to_value` of what the
/// store method returns and nothing else.
fn read_outs(store: &Store, note: u64) -> Vec<(&'static str, Value)> {
    let query: GuestRefPagesQuery = serde_json::from_value(json!({
        "ids": [note], "keys": [{"source_id": "default", "slug": "notes/a"}],
    }))
    .unwrap();
    let id = i64::try_from(note).unwrap();
    let lists = StatedKindLists::default();
    vec![
        (
            "readGuestPromotionKept (target page there)",
            as_value(
                &store
                    .read_guest_promotion_kept(note, "default", "notes/a")
                    .unwrap(),
            ),
        ),
        (
            "readGuestPromotionKept (no target page)",
            as_value(
                &store
                    .read_guest_promotion_kept(note, "default", "notes/gone")
                    .unwrap(),
            ),
        ),
        (
            "readGuestDeleteCheck",
            as_value(&store.read_guest_delete_check("guests", "notes/a").unwrap()),
        ),
        (
            "readGuestMarks",
            as_value(&store.read_guest_marks(&[note]).unwrap()),
        ),
        (
            "readGuestRefPages",
            as_value(&store.read_guest_ref_pages(&query).unwrap()),
        ),
        (
            "readConceptStatedKinds",
            as_value(
                &store
                    .read_concept_stated_kinds(id, "guests", "notes/a", &lists)
                    .unwrap(),
            ),
        ),
        (
            "page_promoted (guest stamp, delete check, marks, concept rebuild)",
            as_value(&page_promoted(&*store.read().unwrap(), note).unwrap()),
        ),
    ]
}

fn as_value<T: Serialize>(value: &T) -> Value {
    serde_json::to_value(value).unwrap()
}

fn assert_same_read_outs(marked: &Store, plain: &Store, note: u64) {
    let (marked, plain) = (read_outs(marked, note), read_outs(plain, note));
    assert_eq!(marked.len(), plain.len());
    for ((name, m), (_, p)) in marked.iter().zip(&plain) {
        assert_eq!(m, p, "{name}: the marked record changes the value");
        assert_eq!(
            serde_json::to_vec(m).unwrap(),
            serde_json::to_vec(p).unwrap(),
            "{name}: the marked record changes the bytes"
        );
        assert!(
            !serde_json::to_string(m)
                .unwrap()
                .contains("holder_unproven"),
            "{name}: the mark is in the read-out"
        );
    }
}

// ---- (a) golden bytes ------------------------------------------------------------------------------------------

#[test]
fn a_record_without_the_mark_serializes_to_the_bytes_the_build_before_the_mark_wrote() {
    assert_eq!(
        text(&serde_json::to_vec(&record(false, true)).unwrap()),
        OLD_FULL
    );
    assert_eq!(
        text(&serde_json::to_vec(&record(false, false)).unwrap()),
        OLD_NO_REQUEST
    );
}

#[test]
fn a_link_stores_the_bytes_the_build_before_the_mark_wrote_for_a_record_with_and_without_a_request_id()
 {
    // The whole stored path: `link_guest_promotion` -> `put_json` -> the key-value write. The first link of a page
    // and target takes the next id from the counter, so both records here are the ones 345113728f's run printed.
    let store = crate::test_support::store_on(Arc::new(Fixed));
    let a = put(&store, "default", "notes/a");
    let b = put(&store, "default", "notes/b");
    store
        .link_guest_promotion(&link(a, "notes/a", "local", Some(REQUEST)))
        .unwrap();
    store
        .link_guest_promotion(&link(b, "notes/b", "local", None))
        .unwrap();
    let with_request = raw(&store, &promotion_key(a, "default", "notes/a"));
    let without_request = raw(&store, &promotion_key(b, "default", "notes/b"));
    assert_eq!(
        text(&with_request),
        r#"{"id":1,"promoted_by_kind":"cli","promoted_by_id":"local","promoted_at_us":1767409445123456,"request_id":"00000000-0000-4000-8000-000000000002"}"#
    );
    assert_eq!(
        text(&without_request),
        r#"{"id":2,"promoted_by_kind":"cli","promoted_by_id":"local","promoted_at_us":1767409445123456}"#
    );
    // Neither holds the key at all.
    assert!(!text(&with_request).contains("holder_unproven"));
    assert!(!text(&without_request).contains("holder_unproven"));
}

#[test]
fn a_marked_record_is_the_old_bytes_and_one_more_key_and_clearing_the_mark_gives_the_old_bytes_back()
 {
    assert_eq!(
        text(&serde_json::to_vec(&record(true, true)).unwrap()),
        MARKED_FULL
    );
    assert_eq!(
        MARKED_FULL,
        format!(
            "{},\"holder_unproven\":true}}",
            OLD_FULL.trim_end_matches('}')
        )
    );
    // The follower's mark and the follower's clearing of it, through the stored path.
    let store = crate::test_support::store_on(Arc::new(Fixed));
    let page = put(&store, "default", "notes/a");
    store
        .link_guest_promotion(&link(page, "notes/a", "local", Some(REQUEST)))
        .unwrap();
    let key = promotion_key(page, "default", "notes/a");
    let before = raw(&store, &key);
    mark_unproven(&store, page, "notes/a");
    let marked = raw(&store, &key);
    assert_eq!(
        text(&marked),
        format!(
            "{},\"holder_unproven\":true}}",
            text(&before).trim_end_matches('}')
        )
    );
    let id = stored_promotion(&*store.read().unwrap(), page, "default", "notes/a")
        .unwrap()
        .unwrap()
        .id;
    store
        .write(|tx| remove_promotion_at(tx, id, page, "default", "notes/a", Holder::Row(id)))
        .unwrap();
    assert_eq!(
        raw(&store, &key),
        before,
        "a cleared mark leaves the old bytes"
    );
}

// ---- (b) the field is in no read-out -----------------------------------------------------------------------------

#[test]
fn the_mark_is_in_no_read_out_of_the_promotion_family() {
    let (marked, note) = scenario(true);
    let (plain, plain_note) = scenario(false);
    assert_eq!(note, plain_note);
    // The mark is really there in one store and in the other it is not.
    for slug in ["notes/a", "notes/gone"] {
        let key = promotion_key(note, "default", slug);
        assert!(text(&raw(&marked, &key)).ends_with(",\"holder_unproven\":true}"));
        assert!(!text(&raw(&plain, &key)).contains("holder_unproven"));
    }
    assert_same_read_outs(&marked, &plain, note);
    // The answers are the ones a kept promotion gives (the check is not comparing two empty answers).
    let outs = read_outs(&marked, note);
    assert_eq!(outs[0].1, json!(true));
    assert_eq!(outs[1].1, json!(false));
    assert_eq!(
        outs[2].1,
        json!({"hidden": false, "guest": true, "kept": true, "writer": "oauth_client:broker-a"})
    );
    assert_eq!(outs[3].1[0]["promoted"], json!(true));
    assert!(
        outs[5].1["kinds"]
            .as_array()
            .unwrap()
            .contains(&json!("guest_promotions"))
    );
    // A relink writes a marked record again (it stays marked) and a plain one again, and still no read-out differs.
    for store in [&marked, &plain] {
        store
            .link_guest_promotion(&link(note, "notes/a", "two", None))
            .unwrap();
    }
    assert!(
        text(&raw(&marked, &promotion_key(note, "default", "notes/a"))).contains("holder_unproven")
    );
    assert_same_read_outs(&marked, &plain, note);
}

#[test]
fn marking_a_record_changes_no_key_and_no_value_but_that_records() {
    let (marked, note) = scenario(true);
    let (plain, _) = scenario(false);
    let (marked, plain) = (everything(&marked), everything(&plain));
    let keys = |all: &[(Vec<u8>, Vec<u8>)]| all.iter().map(|(k, _)| k.clone()).collect::<Vec<_>>();
    assert_eq!(keys(&marked), keys(&plain), "no key is added or dropped");
    let changed: Vec<Vec<u8>> = marked
        .iter()
        .zip(&plain)
        .filter(|(m, p)| m.1 != p.1)
        .map(|(m, _)| m.0.clone())
        .collect();
    assert_eq!(
        changed,
        vec![
            promotion_key(note, "default", "notes/a"),
            promotion_key(note, "default", "notes/gone")
        ],
        "only the two marked records differ"
    );
}

// ---- (c) a build before the field reads a marked record ---------------------------------------------------------

/// A copy of `PromotionRecord` as 345113728f defines it (guest_promotions.rs there), attributes included: the derive
/// is `Debug, Clone, PartialEq, Serialize, Deserialize`, there is no `deny_unknown_fields` on the struct or any
/// field, and `request_id` is `#[serde(default, skip_serializing_if = "Option::is_none")]`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct RecordOfTheBuildBeforeTheMark {
    id: u64,
    promoted_by_kind: String,
    promoted_by_id: String,
    promoted_at_us: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    request_id: Option<String>,
}

fn old(request: bool) -> RecordOfTheBuildBeforeTheMark {
    RecordOfTheBuildBeforeTheMark {
        id: 7,
        promoted_by_kind: "cli".into(),
        promoted_by_id: "local".into(),
        promoted_at_us: NOW_US,
        request_id: request.then(|| REQUEST.to_owned()),
    }
}

#[test]
fn the_mirror_of_the_old_struct_writes_the_old_golden_bytes() {
    // The mirror is the old struct: it must produce the bytes 345113728f's code printed.
    assert_eq!(text(&serde_json::to_vec(&old(true)).unwrap()), OLD_FULL);
    assert_eq!(
        text(&serde_json::to_vec(&old(false)).unwrap()),
        OLD_NO_REQUEST
    );
}

#[test]
fn a_build_before_the_mark_reads_a_marked_record_with_every_other_field_intact() {
    // The bytes this build stores for a marked record, by the follower's own write.
    let store = crate::test_support::store_on(Arc::new(Fixed));
    let a = put(&store, "default", "notes/a");
    let b = put(&store, "default", "notes/b");
    store
        .link_guest_promotion(&link(a, "notes/a", "local", Some(REQUEST)))
        .unwrap();
    store
        .link_guest_promotion(&link(b, "notes/b", "local", None))
        .unwrap();
    mark_unproven(&store, a, "notes/a");
    mark_unproven(&store, b, "notes/b");
    for (page, slug, request) in [(a, "notes/a", true), (b, "notes/b", false)] {
        let bytes = raw(&store, &promotion_key(page, "default", slug));
        assert!(text(&bytes).ends_with(",\"holder_unproven\":true}"));
        let read: RecordOfTheBuildBeforeTheMark = serde_json::from_slice(&bytes).unwrap();
        let expected = RecordOfTheBuildBeforeTheMark {
            id: 1 + u64::from(page != a),
            ..old(request)
        };
        assert_eq!(read, expected);
        // `get_json`, the way the old build's readers decode a record.
        let via_get = crate::get_json::<RecordOfTheBuildBeforeTheMark>(
            &*store.read().unwrap(),
            &promotion_key(page, "default", slug),
        )
        .unwrap()
        .unwrap();
        assert_eq!(via_get, expected);
    }
    // The frozen bytes of a marked record, too.
    let frozen: RecordOfTheBuildBeforeTheMark = serde_json::from_str(MARKED_FULL).unwrap();
    assert_eq!(frozen, old(true));
}

/// 345113728f's `remove_promotion(tx, id)`, which the old follower calls to remove a promotion by its row id: a scan of
/// the whole family that decodes every record with its own struct. Copied with the mirror in place of the struct.
fn old_remove_promotion(tx: &mut dyn KvWrite, id: u64) -> Result<bool> {
    let mut found = None;
    let mut failure = None;
    scan_prefix(
        &*tx,
        &keys::GUEST_PROMOTION,
        false,
        &mut |key, value| match serde_json::from_slice::<RecordOfTheBuildBeforeTheMark>(value) {
            Ok(row) if row.id == id => {
                found = Some(key.to_vec());
                false
            }
            Ok(_) => true,
            Err(e) => {
                failure = Some(StoreError::from(e));
                false
            }
        },
    )?;
    if let Some(e) = failure {
        return Err(e);
    }
    let Some(key) = found else {
        return Ok(false);
    };
    tx.delete(&key)?;
    Ok(true)
}

#[test]
fn the_old_followers_scan_of_the_family_reads_past_and_removes_a_marked_record() {
    let store = crate::test_support::store_on(Arc::new(Fixed));
    let a = put(&store, "default", "notes/a");
    let b = put(&store, "default", "notes/b");
    store
        .link_guest_promotion(&link(a, "notes/a", "local", Some(REQUEST)))
        .unwrap();
    store
        .link_guest_promotion(&link(b, "notes/b", "local", None))
        .unwrap();
    mark_unproven(&store, a, "notes/a");
    assert!(
        !store.write(|tx| old_remove_promotion(tx, 99)).unwrap(),
        "the scan decodes every record, the marked one included, and finds no row 99"
    );
    assert!(store.write(|tx| old_remove_promotion(tx, 1)).unwrap());
    let left = stored_promotions(&*store.read().unwrap()).unwrap();
    assert_eq!(
        left.len(),
        1,
        "the marked record (row 1) went, the other stayed"
    );
    assert_eq!(left[0].1.id, 2);
}
