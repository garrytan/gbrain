//! A fact's `confidence` is a `REAL`: a value that narrows to zero (1e-50) is out of range on PostgreSQL (`float4in`), so
//! `updateFenceFactCells` and `insertFacts` refuse it rather than storing 0.

mod common;

use common::{TempDir, open};
use gbrain_store::error::INVALID_ARGUMENT;
use gbrain_store::facts::InsertFactsArgs;
use gbrain_store::facts::cycle::PageCoordinate;
use gbrain_store::facts::cycle_fence::FenceCellsArgs;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

fn de<T: DeserializeOwned>(v: Value) -> T {
    serde_json::from_value(v).unwrap()
}

fn row(confidence: f64) -> Value {
    json!({ "fact": "Ana lives in Lima", "source": "fence", "source_markdown_slug": "people/ana-example",
        "entity_slug": "people/ana-example", "kind": "fact", "visibility": "world", "row_num": 1,
        "confidence": confidence })
}

#[test]
fn a_confidence_that_underflows_a_real_is_refused_and_the_stored_one_stays() {
    let dir = TempDir::new("fence-confidence");
    let store = open(&dir);
    let out = store
        .insert_facts(&de::<InsertFactsArgs>(
            json!({ "rows": [row(0.5)], "sourceId": "default" }),
        ))
        .unwrap();
    let id = out["ids"][0].as_u64().unwrap();

    let cells = |confidence: f64| -> FenceCellsArgs {
        de(json!({
            "sourceId": "default", "id": id, "kind": "fact", "visibility": "world", "notability": "medium",
            "source": "fence", "confidence": confidence, "setValidUntil": false,
        }))
    };
    let stored = || {
        let page: PageCoordinate =
            de(json!({ "sourceId": "default", "slug": "people/ana-example" }));
        store.list_facts_for_page(&page).unwrap()[0]["confidence"]
            .as_f64()
            .unwrap()
    };
    let err = store.update_fence_fact_cells(&cells(1e-50)).unwrap_err();
    assert_eq!(err.code, INVALID_ARGUMENT);
    assert!(
        err.message.contains("out of range for type real"),
        "{}",
        err.message
    );
    assert_eq!(stored(), 0.5, "the refused update stored nothing");
    store.update_fence_fact_cells(&cells(0.25)).unwrap();
    assert_eq!(stored(), 0.25);

    // insertFacts refuses the same value, and writes no row.
    let err = store
        .insert_facts(&de::<InsertFactsArgs>(
            json!({ "rows": [row(1e-50)], "sourceId": "default" }),
        ))
        .unwrap_err();
    assert_eq!(err.code, INVALID_ARGUMENT);
    assert!(err.message.contains("out of range"), "{}", err.message);
}
