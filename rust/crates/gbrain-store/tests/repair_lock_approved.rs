//! `lockApprovedFacts` (`facts/repair_applies.rs`): the apply lock validates the fact ids (safe
//! integers, non-empty) and writes nothing — the store's write transaction already serializes
//! writers against the source, so unlike the SQL arms' `SELECT … FOR UPDATE` it holds no row lock.

mod common;

use common::{TempDir, open};
use gbrain_store::Store;
use gbrain_store::facts::repair_applies::DuplicateArgs;
use gbrain_store::facts::{FactQuery, InsertFactsArgs};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

fn de<T: DeserializeOwned>(v: Value) -> T {
    serde_json::from_value(v).unwrap()
}

fn fact(store: &Store, text: &str) -> u64 {
    let args: InsertFactsArgs = de(json!({
        "sourceId": "default",
        "rows": [{ "fact": text, "entity_slug": "people/alice-example", "visibility": "world",
            "source": "fence", "valid_from": "2026-01-01T00:00:00.000Z" }],
    }));
    store.insert_facts(&args).unwrap()["ids"][0]
        .as_u64()
        .unwrap()
}

fn lock(store: &Store, ids: Vec<f64>) -> gbrain_store::Result<()> {
    store.lock_approved_facts(&de::<DuplicateArgs>(
        json!({ "sourceId": "default", "ids": ids }),
    ))
}

#[test]
fn an_empty_or_non_integer_id_list_is_refused() {
    let dir = TempDir::new("repair-lock-approved");
    let store = open(&dir);

    let err = lock(&store, Vec::new()).unwrap_err();
    assert!(err.to_string().contains("empty"), "empty list: {err}");
    // Safe integers only: a fraction is refused (the SQL arm's bigint bind refuses it too; a non-finite
    // id cannot even cross the JSON boundary — serde_json serializes it as null).
    for bad in [0.5, 1.5] {
        let err = lock(&store, vec![bad]).unwrap_err();
        assert!(
            err.to_string().contains("bigint") || err.to_string().contains("integer"),
            "{bad}: {err}"
        );
    }
    // An id below 1 names no row, as `id = ANY([-1])` matches nothing on the SQL arms: accepted, locks nothing.
    lock(&store, vec![-1.0]).unwrap();
}

#[test]
fn a_valid_lock_writes_nothing_and_the_facts_keep_their_state() {
    let dir = TempDir::new("repair-lock-approved-write");
    let store = open(&dir);
    let kept = fact(&store, "Alice lives in Paris");
    let other = fact(&store, "Alice lives in Lyon");

    lock(&store, vec![kept as f64, other as f64]).unwrap();
    // Repeat the lock: idempotent, and no row lock lingers.
    lock(&store, vec![kept as f64]).unwrap();

    // The facts are untouched: the lock expires nothing and clears no row number.
    let rows = store
        .list_facts_by_entity(&de::<FactQuery>(json!({
            "sourceId": "default", "entitySlug": "people/alice-example",
            "activeOnly": true, "limit": 10,
        })))
        .unwrap();
    assert_eq!(rows.len(), 2, "both facts stay active after the lock");
}
