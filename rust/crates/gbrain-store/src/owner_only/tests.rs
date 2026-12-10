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
    s.configure_seed_fingerprint_context(SEED, "native-v1")
        .unwrap();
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

/// Adds a derived page and a derived fact, each with a recorded input that is an open row (nothing in an owner-only
/// source), and returns the derived fact's id.
fn add_derived_rows(s: &Store) -> u64 {
    let input: crate::pages::PageInput = serde_json::from_value(json!({
        "type": "note", "title": "notes/heron-digest", "compiled_truth": "heron digest", "timeline": "",
    }))
    .unwrap();
    let page = s
        .put_page("notes/heron-digest", &input, &Default::default())
        .unwrap();
    let page_id = page["id"].as_u64().unwrap();
    let args: crate::facts::InsertFactsArgs = serde_json::from_value(json!({
        "sourceId": "default",
        "rows": [{
            "fact": "heron digest", "entity_slug": "notes/heron", "visibility": "world",
            "source": "fence", "valid_from": "2026-01-02T00:00:00.000Z",
        }],
    }))
    .unwrap();
    let fact_id = s.insert_facts(&args).unwrap()["ids"][0].as_u64().unwrap();
    let record = |table: &str, id: u64, input_table: &str, input_id: &str| {
        let args: crate::generations::DerivationInputsArgs = serde_json::from_value(json!({
            "derived": { "table": table, "id": id.to_string() },
            "inputs": [{ "table": input_table, "id": input_id }],
        }))
        .unwrap();
        s.record_derivation_inputs(&args).unwrap();
    };
    record("pages", page_id, "pages", "999999");
    record("facts", fact_id, "facts", "999999");
    fact_id
}

fn titles(rows: Vec<Value>) -> Vec<String> {
    let mut out: Vec<String> = rows
        .iter()
        .map(|r| r["slug"].as_str().unwrap_or_default().to_owned())
        .collect();
    out.sort();
    out
}

fn global_mark(s: &Store) {
    let row: crate::seed::SeedRow = [("row_table", "*"), ("row_id", "unguarded")]
        .iter()
        .map(|(k, v)| ((*k).to_owned(), Some((*v).to_owned())))
        .collect();
    s.import_relation(SEED, "owner_only_marks", vec![row])
        .unwrap();
}

/// `gbrain_owner_only_lineage(table, id, 'closed')` hides every row that has a recorded input, whatever its inputs are:
/// with a global mark the strict walk is not consulted, so an open or missing ancestor does not clear it. Without the
/// global mark the walk decides, and a row derived only from open rows reads.
#[test]
fn a_global_mark_hides_every_derived_row_whatever_its_inputs() {
    let s = seeded_store();
    let derived_fact = add_derived_rows(&s);
    assert_eq!(
        titles(search(&s, "fn").unwrap()),
        ["notes/heron", "notes/heron-digest"]
    );
    assert_eq!(facts(&s, "fn").unwrap().len(), 2);

    global_mark(&s);
    assert_eq!(titles(search(&s, "fn").unwrap()), ["notes/heron"]);
    let ids: Vec<u64> = facts(&s, "fn")
        .unwrap()
        .iter()
        .map(|f| f["id"].as_u64().unwrap())
        .collect();
    assert_eq!(ids.len(), 1, "{ids:?}");
    assert_ne!(ids[0], derived_fact);
}
