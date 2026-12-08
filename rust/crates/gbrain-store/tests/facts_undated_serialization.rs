//! A fact whose event date is unknown (`valid_from` NULL, #10288) serializes as JSON `null` from each fact reader,
//! as the `timestamptz` column does in PGLite, and never as the in-memory sentinel's ancient timestamp.

mod memory_env;

use gbrain_store::facts::remember_reads::{PairFactArgs, ReplacementPairArgs};
use gbrain_store::facts::repair_home::SnapshotArgs;
use gbrain_store::facts::{FenceContext, FenceTarget, InsertFactsArgs};
use gbrain_store::ontology::OntologyQuery;
use memory_env::{Brain, brain};
use serde_json::{Value, json};

const SLUG: &str = "people/undated";

fn args<T: serde::de::DeserializeOwned>(v: Value) -> T {
    serde_json::from_value(v).unwrap()
}

/// An undated fenced fact at row 1 of `SLUG`, and a dated one at row 2.
fn page(b: &Brain) -> (u64, u64) {
    let row = |n: i32, fact: &str, from: Option<&str>| {
        let mut r = json!({
            "fact": fact, "source": "fence", "source_markdown_slug": SLUG, "entity_slug": SLUG,
            "kind": "fact", "visibility": "world", "row_num": n,
        });
        if let Some(from) = from {
            r["valid_from"] = json!(from);
        }
        r
    };
    let out = b
        .insert_facts(&args::<InsertFactsArgs>(json!({
            "rows": [row(1, "undated", None), row(2, "dated", Some("2026-02-01T01:02:03.250Z"))],
            "sourceId": "default",
        })))
        .unwrap();
    (
        out["ids"][0].as_u64().unwrap(),
        out["ids"][1].as_u64().unwrap(),
    )
}

#[test]
fn the_pair_row_and_the_replacement_read_answer_null_for_an_unknown_event_date() {
    let b = brain("undated-pair");
    let (undated, dated) = page(&b);
    let pair = b
        .read_pair_fact_row(&args::<PairFactArgs>(json!({ "id": undated })))
        .unwrap()
        .unwrap();
    assert_eq!(pair["valid_from"], Value::Null, "pair row: {pair}");
    let rep = b
        .read_supersession_replacement(&args::<ReplacementPairArgs>(
            json!({ "newId": undated, "oldId": undated }),
        ))
        .unwrap()
        .unwrap();
    assert_eq!(rep["valid_from"], Value::Null, "replacement: {rep}");
    assert_eq!(rep["old_from"], Value::Null, "replacement: {rep}");
    let rep = b
        .read_supersession_replacement(&args::<ReplacementPairArgs>(
            json!({ "newId": dated, "oldId": dated }),
        ))
        .unwrap()
        .unwrap();
    assert_eq!(rep["valid_from"], json!("2026-02-01T01:02:03.250000Z"));
}

#[test]
fn the_fence_preimage_and_the_repair_snapshot_answer_null_for_an_unknown_event_date() {
    let b = brain("undated-preimage");
    let (undated, _) = page(&b);
    let pre = b
        .read_fact_preimages("default", &[i64::try_from(undated).unwrap()])
        .unwrap();
    assert_eq!(pre[0]["valid_from"], Value::Null, "preimage: {}", pre[0]);
    let target = FenceTarget {
        source_id: "default".into(),
        slug: SLUG.into(),
        incoming: "[]".into(),
    };
    let got = b
        .list_fence_retire_candidates(&target, &FenceContext::default())
        .unwrap();
    let row = got
        .iter()
        .find(|r| r["id"].as_u64() == Some(undated))
        .unwrap();
    assert_eq!(row["valid_from"], Value::Null, "retire candidate: {row}");
    let snap = b
        .read_fact_snapshots(&args::<SnapshotArgs>(
            json!({ "sourceId": "default", "ids": [undated] }),
        ))
        .unwrap();
    assert_eq!(
        snap[0]["value"]["valid_from"],
        Value::Null,
        "snapshot: {}",
        snap[0]
    );
}

#[test]
fn an_undated_ontology_slot_answers_a_null_valid_from_and_is_current_as_of_any_time() {
    // `getOntology` selects the raw `valid_from`; `COALESCE(valid_from, '-infinity') <= asof` keeps the row.
    let b = brain("undated-ontology");
    b.insert_facts(&args::<InsertFactsArgs>(json!({
        "rows": [{
            "fact": "role: founder", "source": "meetings/a", "source_markdown_slug": "meetings/a",
            "entity_slug": "people/alice", "kind": "fact", "visibility": "world",
            "dimension": "role", "value": "founder", "value_hash": "h-founder",
        }],
        "sourceId": "default",
    })))
    .unwrap();
    let rows = |extra: Value| {
        let mut q = json!({ "entitySlug": "people/alice" });
        for (k, v) in extra.as_object().unwrap() {
            q[k] = v.clone();
        }
        b.get_ontology(&args::<OntologyQuery>(q)).unwrap()
    };
    let now = rows(json!({}));
    assert_eq!(now.len(), 1, "an undated slot is current: {now:?}");
    assert_eq!(
        now[0]["valid_from"],
        Value::Null,
        "ontology row: {}",
        now[0]
    );
    let early = rows(json!({ "asof": "1990-01-01T00:00:00.000Z" }));
    assert_eq!(
        early.len(),
        1,
        "an undated slot predates every as-of: {early:?}"
    );
}

#[test]
fn the_belief_state_fact_row_answers_a_null_valid_from() {
    let b = brain("undated-belief");
    let (undated, dated) = page(&b);
    let rows = b
        .read_belief_facts_by_id(&[
            i64::try_from(undated).unwrap(),
            i64::try_from(dated).unwrap(),
        ])
        .unwrap();
    assert_eq!(
        rows[0]["valid_from"],
        Value::Null,
        "belief row: {}",
        rows[0]
    );
    assert_eq!(rows[1]["valid_from"], json!("2026-02-01T01:02:03.250000Z"));
}
