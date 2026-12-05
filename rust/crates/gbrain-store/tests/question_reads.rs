//! The pinned-question evidence read (`question_reads.rs`): which facts about an entity a refresh may quote. The cross-engine
//! cases are the TypeScript parity cases of the question reads; these cover a fact a purge marked for re-derivation.

mod common;

use common::{TempDir, open};
use gbrain_store::Store;
use gbrain_store::facts::InsertFactsArgs;
use gbrain_store::generations::needs_rederive::MarkRederiveArgs;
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

fn evidence(store: &Store) -> Vec<String> {
    let rows = store
        .list_question_evidence_facts("default", &["people/alice-example".to_owned()])
        .unwrap();
    let mut texts: Vec<String> = rows
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["fact"].as_str().unwrap().to_owned())
        .collect();
    texts.sort();
    texts
}

#[test]
fn a_fact_a_purge_marked_for_rederivation_is_not_question_evidence() {
    let dir = TempDir::new("question-evidence-rederive");
    let store = open(&dir);
    let kept = fact(&store, "kept fact");
    let hidden = fact(&store, "purged fact");
    assert_ne!(kept, hidden);
    assert_eq!(evidence(&store), ["kept fact", "purged fact"]);
    // The fact stays live (not expired, not superseded): only the mark says its inputs were purged.
    let mark: MarkRederiveArgs = de(json!({
        "table": "facts", "ids": [hidden.to_string()], "sourceId": "default",
        "reason": "purged", "hiddenNow": [],
    }));
    store.mark_needs_rederive(&mark).unwrap();
    assert_eq!(evidence(&store), ["kept fact"]);
}
