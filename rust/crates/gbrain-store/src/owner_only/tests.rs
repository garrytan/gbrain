//! The refusal of a function-form read on a shadow copy whose seed did not copy the owner-only marks of rows
//! (`shadow_reseed_required`), and the reads that must keep answering.

use crate::Store;
use crate::error::SHADOW_RESEED_REQUIRED;
use crate::keys;
use crate::keyword::KeywordOptions;
use crate::owner_only_marks::MIRROR_MARKER;
use serde_json::{Value, json};

const SEED: &str = "seed-1";

fn seeded_store() -> Store {
    let s = crate::test_support::store();
    assert!(s.seed_owner_only_held(SEED).unwrap());
    let input: crate::pages::PageInput = serde_json::from_value(json!({
        "type": "note", "title": "notes/heron", "compiled_truth": "heron wading", "timeline": "",
    }))
    .unwrap();
    s.put_page("notes/heron", &input, &Default::default())
        .unwrap();
    let facts: crate::facts::InsertFactsArgs = serde_json::from_value(json!({
        "sourceId": "default",
        "rows": [{
            "fact": "heron wading", "entity_slug": "notes/heron", "visibility": "world",
            "source": "fence", "valid_from": "2026-01-01T00:00:00.000Z",
        }],
    }))
    .unwrap();
    s.insert_facts(&facts).unwrap();
    s
}

/// Sets the mirror marker: `None` removes it, as a seed of the oldest code left it.
fn set_marker(s: &Store, value: Option<&[u8]>) {
    let key = keys::meta(MIRROR_MARKER);
    s.write(|tx| match value {
        Some(v) => tx.put(&key, v),
        None => tx.delete(&key),
    })
    .unwrap();
}

fn policy(form: &str) -> Value {
    json!({ "honorAliases": true, "entityPrivacy": true, "ownerOnly": form })
}

fn search(s: &Store, form: &str) -> crate::Result<Vec<Value>> {
    let options: KeywordOptions =
        serde_json::from_value(json!({ "excludePrivate": policy(form) })).unwrap();
    s.search_keyword_arm("heron", "heron", &options)
}

fn facts(s: &Store, form: &str) -> crate::Result<Vec<Value>> {
    let query: crate::facts::FactQuery = serde_json::from_value(json!({
        "sourceId": "default", "entitySlug": "notes/heron", "activeOnly": true, "limit": 10,
        "excludePrivate": policy(form),
    }))
    .unwrap();
    s.list_facts_by_entity(&query)
}

#[test]
fn a_current_seed_answers_a_non_owner_search_and_fact_read() {
    let s = seeded_store();
    assert_eq!(search(&s, "fn").unwrap().len(), 1);
    assert_eq!(facts(&s, "fn").unwrap().len(), 1);
}

#[test]
fn a_seed_with_no_mirror_marker_refuses_a_non_owner_search_and_says_so() {
    let s = seeded_store();
    set_marker(&s, None);
    let err = search(&s, "fn").unwrap_err();
    assert_eq!(err.code, SHADOW_RESEED_REQUIRED);
    for part in [
        "marker is absent",
        "needs 2",
        "page",
        "Nothing was read or changed",
        "rust/docs/store/seed.md#shadow_reseed_required",
        "follow the documented shadow reseed steps",
    ] {
        assert!(err.message.contains(part), "{part}: {}", err.message);
    }
}

#[test]
fn a_seed_of_the_first_mirror_version_refuses_and_names_its_marker() {
    let s = seeded_store();
    set_marker(&s, Some(b"1"));
    let err = search(&s, "fn").unwrap_err();
    assert_eq!(err.code, SHADOW_RESEED_REQUIRED);
    assert!(err.message.contains("marker is \"1\""), "{}", err.message);
    assert!(err.message.contains("needs 2"), "{}", err.message);
    let err = facts(&s, "fn").unwrap_err();
    assert_eq!(err.code, SHADOW_RESEED_REQUIRED);
    assert!(err.message.contains("a fact"), "{}", err.message);
}

/// Only the function form guesses at rows it cannot name: the owner (off) still reads, and the closed form still hides
/// everything while the guard is on (an unmirrored store counts as held).
#[test]
fn an_old_seed_still_answers_the_owner_and_stays_closed_for_the_closed_form() {
    let s = seeded_store();
    set_marker(&s, Some(b"1"));
    assert_eq!(search(&s, "off").unwrap().len(), 1);
    assert_eq!(facts(&s, "off").unwrap().len(), 1);
    assert!(search(&s, "closed").unwrap().is_empty());
    assert!(facts(&s, "closed").unwrap().is_empty());
}

/// A store no seed made has no manifest, so it has no marker either and nothing refuses.
#[test]
fn a_native_store_has_no_marker_and_refuses_nothing() {
    let s = crate::test_support::store();
    let input: crate::pages::PageInput = serde_json::from_value(json!({
        "type": "note", "title": "notes/heron", "compiled_truth": "heron wading", "timeline": "",
    }))
    .unwrap();
    s.put_page("notes/heron", &input, &Default::default())
        .unwrap();
    assert_eq!(search(&s, "fn").unwrap().len(), 1);
}
