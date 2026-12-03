//! `linkStruckDuplicateFacts` (`facts/repair_applies.rs`): the kept fact it points an expired duplicate at must be a fact,
//! as `facts_superseded_by_fkey` holds it on Postgres.

mod common;

use common::{TempDir, open};
use gbrain_store::Store;
use gbrain_store::facts::repair_applies::DuplicateArgs;
use gbrain_store::facts::{ExpireFactArgs, InsertFactsArgs};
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

fn link(store: &Store, ids: &[u64], kept: f64) -> gbrain_store::Result<Vec<u64>> {
    store.link_struck_duplicate_facts(&de::<DuplicateArgs>(
        json!({ "sourceId": "default", "ids": ids, "keptId": kept }),
    ))
}

#[test]
fn a_kept_id_that_names_no_fact_is_refused_and_leaves_the_struck_fact_unlinked() {
    let dir = TempDir::new("facts-link-struck");
    let store = open(&dir);
    let kept = fact(&store, "Alice lives in Paris");
    let struck = fact(&store, "Alice lives in Paris.");
    store
        .expire_fact(&de::<ExpireFactArgs>(json!({ "id": struck })))
        .unwrap();

    // A negative id, and an id no fact holds, are not facts.
    for bad in [-1.0, 0.0, 9_999.0] {
        let err = link(&store, &[struck], bad).unwrap_err();
        assert!(
            err.to_string().contains("facts_superseded_by_fkey"),
            "{bad}: {err}"
        );
    }
    // Nothing was linked by the refusals: the struck fact still takes its link.
    assert_eq!(link(&store, &[struck], kept as f64).unwrap(), vec![struck]);
    // Linked now, so a second call finds nothing to do.
    assert!(link(&store, &[struck], kept as f64).unwrap().is_empty());
}
