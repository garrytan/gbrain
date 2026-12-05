//! The withdrawal guard on the fence projection's updates (`facts/fence_projection.rs`): `refreshFenceFactFields` and
//! `moveGuardedFenceRows` name `expired_at` or `visibility` in their `SET` list, so the Postgres trigger
//! `facts_preserve_withdrawal` runs on every row they update, even one whose watched value stays the same: an active row
//! that a withdrawal of its claim reaches comes back expired at the withdrawal.

mod memory_env;

use gbrain_store::facts::InsertFactsArgs;
use gbrain_store::facts::remember_reads::PairFactArgs;
use memory_env::{Brain, brain};
use serde_json::{Value, json};

const WITHDRAWN: &str = "2026-03-01T10:00:00.000Z";

fn args<T: serde::de::DeserializeOwned>(v: Value) -> T {
    serde_json::from_value(v).unwrap()
}

/// An active fence fact the ledger does not reach yet, and then a withdrawal of its claim.
fn withdrawn_active_fact(name: &str) -> (Brain, u64) {
    let b = brain(name);
    let page = json!({ "type": "person", "title": "alice", "compiled_truth": "body" });
    b.put_page(
        "people/alice-example",
        &args(page),
        &args(json!({ "sourceId": "default" })),
    )
    .unwrap();
    let id = b
        .insert_facts(&args::<InsertFactsArgs>(json!({
            "rows": [{ "fact": "Alice likes tea", "entity_slug": "people/alice-example", "kind": "fact",
                "visibility": "world", "source": "fence", "source_markdown_slug": "people/alice-example", "row_num": 1 }],
            "sourceId": "default",
        })))
        .unwrap()["ids"][0]
        .as_u64()
        .unwrap();
    assert!(
        b.insert_fact_withdrawal(
            "default",
            "world",
            "Alice likes tea",
            "people/alice-example",
            Some(WITHDRAWN)
        )
        .unwrap()
    );
    (b, id)
}

fn expired_at(b: &Brain, id: u64) -> Value {
    b.read_pair_fact_row(&args::<PairFactArgs>(json!({ "id": id })))
        .unwrap()
        .unwrap()["expired_at"]
        .clone()
}

#[test]
fn moving_a_fence_row_expires_it_at_a_withdrawal_that_reaches_it_even_at_the_same_visibility() {
    let (b, id) = withdrawn_active_fact("fence-withdrawal-move");
    assert_eq!(expired_at(&b, id), Value::Null);
    let moves = json!([{ "id": id, "row_num": 1, "visibility": "world" }]).to_string();
    b.move_guarded_fence_rows(&moves).unwrap();
    assert_eq!(expired_at(&b, id), json!("2026-03-01T10:00:00.000000Z"));
}

#[test]
fn refreshing_a_fence_rows_fields_expires_it_at_a_withdrawal_that_reaches_it() {
    let (b, id) = withdrawn_active_fact("fence-withdrawal-refresh");
    assert_eq!(expired_at(&b, id), Value::Null);
    let rows = json!([{ "row_num": 1, "kind": "fact", "notability": "medium", "source": "fence",
        "confidence": 0.5, "until_cell": true }])
    .to_string();
    b.refresh_fence_fact_fields("default", "people/alice-example", &rows)
        .unwrap();
    assert_eq!(expired_at(&b, id), json!("2026-03-01T10:00:00.000000Z"));
}
