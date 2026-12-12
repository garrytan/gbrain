//! `listOrphanedFenceHoldRows` (`engine-sql/fence-holds.ts`, master 509054b0be): the held rows of a
//! fence kind whose `page:<slug>` owner has no page row (live or soft-deleted) and, for
//! `fact_fence`, no live fact left on that slug. Each case reads the statement's predicate.

mod memory_env;

use gbrain_store::error::UNMODELED_INPUT;
use gbrain_store::facts::InsertFactsArgs;
use gbrain_store::generations::{GenerationKey, HeldInput, RepairFilter};
use memory_env::{Brain, brain};
use serde_json::{Value, json};

fn args<T: serde::de::DeserializeOwned>(v: Value) -> T {
    serde_json::from_value(v).unwrap()
}

fn hold(b: &Brain, kind: &str, owner: &str, run: &str, hold_id: &str) {
    b.record_held_generation_row(
        &GenerationKey {
            source_id: "default".into(),
            kind: kind.into(),
            owner_key: owner.into(),
        },
        &HeldInput {
            hold_id: hold_id.into(),
            run_id: Some(run.into()),
            input_pin: None,
            input_size: None,
            set_hash: "h".into(),
            reason: "fence_absent".into(),
            context: r#"{"why":"gone"}"#.into(),
            proposal: None,
            proposal_bytes: 0.0,
        },
    )
    .unwrap();
}

fn page(b: &Brain, slug: &str) {
    let input: gbrain_store::pages::PageInput =
        args(json!({ "type": "note", "title": slug, "compiled_truth": "x" }));
    b.put_page(slug, &input, &args(json!({}))).unwrap();
}

fn fact_on(b: &Brain, slug: &str) -> u64 {
    b.insert_facts(&args::<InsertFactsArgs>(json!({
        "rows": [{ "fact": format!("on {slug}"), "source": "fence", "row_num": 1,
                   "source_markdown_slug": slug }],
        "sourceId": "default",
    })))
    .unwrap()["ids"][0]
        .as_u64()
        .unwrap()
}

fn list(b: &Brain, kinds: &[&str], filter: Value) -> Vec<Value> {
    b.list_orphaned_fence_hold_rows(
        &["default".to_string()],
        &kinds.iter().map(|k| k.to_string()).collect::<Vec<_>>(),
        &args::<RepairFilter>(filter),
    )
    .unwrap()
}

fn owners(rows: &[Value]) -> Vec<&str> {
    rows.iter()
        .map(|r| r["owner_key"].as_str().unwrap())
        .collect()
}

const KINDS: &[&str] = &["fact_fence", "take_fence"];

#[test]
fn an_orphan_is_a_held_fence_row_with_no_page_and_no_live_fact() {
    let b = brain("orphaned-fence-holds");
    hold(&b, "fact_fence", "page:gone/a", "r1", "h-a");
    b.clock.advance(1_000_000);
    hold(&b, "fact_fence", "page:kept/b", "r1", "h-b");
    page(&b, "kept/b");
    b.clock.advance(1_000_000);
    hold(&b, "take_fence", "page:gone/d", "r2", "h-d");
    b.clock.advance(1_000_000);
    hold(&b, "fact_fence", "other:x", "r1", "h-x");
    b.clock.advance(1_000_000);
    hold(&b, "fact_fence", "page:soft/f", "r1", "h-f");
    page(&b, "soft/f");
    b.soft_delete_page("soft/f", None).unwrap();
    b.clock.advance(1_000_000);
    hold(&b, "other_kind", "page:gone/k", "r1", "h-k");

    let rows = list(&b, KINDS, json!({}));
    assert_eq!(owners(&rows), vec!["page:gone/a", "page:gone/d"]);
    let row = &rows[0];
    assert!(row["id"].as_u64().unwrap() > 0);
    assert_eq!(row["source_id"], json!("default"));
    assert_eq!(row["kind"], json!("fact_fence"));
    assert_eq!(row["held_reason"], json!("fence_absent"));
    assert_eq!(row["hold_id"], json!("h-a"));
    assert_eq!(row["held_context"], json!({ "why": "gone" }));
    assert!(
        row["created_at"]
            .as_str()
            .unwrap()
            .starts_with("2027-01-15 ")
    );
    let mut cols: Vec<&str> = row
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    cols.sort_unstable();
    assert_eq!(
        cols,
        vec![
            "created_at",
            "held_context",
            "held_reason",
            "hold_id",
            "id",
            "kind",
            "owner_key",
            "source_id"
        ]
    );
    // Only the kinds asked for.
    assert_eq!(
        owners(&list(&b, &["take_fence"], json!({}))),
        vec!["page:gone/d"]
    );
    assert_eq!(
        owners(&list(&b, &["other_kind"], json!({}))),
        vec!["page:gone/k"]
    );
}

#[test]
fn a_live_fact_on_the_slug_keeps_only_a_fact_fence_hold() {
    let b = brain("orphaned-fence-holds-facts");
    hold(&b, "fact_fence", "page:facts/c", "r1", "h-c");
    hold(&b, "take_fence", "page:facts/c", "r1", "h-t");
    let id = fact_on(&b, "facts/c");
    assert_eq!(
        owners(&list(&b, KINDS, json!({}))),
        vec!["page:facts/c"],
        "the take_fence hold ignores facts"
    );
    assert_eq!(list(&b, KINDS, json!({}))[0]["kind"], json!("take_fence"));
    b.expire_fact(&args(json!({ "id": id }))).unwrap();
    assert_eq!(
        list(&b, KINDS, json!({})).len(),
        2,
        "an expired fact is not live"
    );
}

#[test]
fn the_filters_narrow_the_list_and_a_bad_instant_is_refused() {
    let b = brain("orphaned-fence-holds-filters");
    hold(&b, "fact_fence", "page:gone/a", "r1", "h-a");
    b.clock.advance(2_000_000);
    hold(&b, "fact_fence", "page:gone/b", "r2", "h-b");
    let all = list(&b, KINDS, json!({}));
    assert_eq!(owners(&all), vec!["page:gone/a", "page:gone/b"]);
    let second = all[1]["id"].as_u64().unwrap();
    // The second hold was written two seconds after the first, at 2027-01-15T08:00:02Z.
    let created = "2027-01-15T08:00:02Z";

    assert_eq!(
        owners(&list(&b, KINDS, json!({ "ownerKey": "page:gone/b" }))),
        vec!["page:gone/b"]
    );
    assert_eq!(
        owners(&list(&b, KINDS, json!({ "runId": "r1" }))),
        vec!["page:gone/a"]
    );
    assert_eq!(
        owners(&list(&b, KINDS, json!({ "id": second }))),
        vec!["page:gone/b"]
    );
    assert_eq!(
        owners(&list(&b, KINDS, json!({ "since": created }))),
        vec!["page:gone/b"]
    );
    assert!(list(&b, KINDS, json!({ "since": "2999-01-01T00:00:00Z" })).is_empty());
    let err = b
        .list_orphaned_fence_hold_rows(
            &["default".to_string()],
            &["fact_fence".to_string()],
            &args::<RepairFilter>(json!({ "since": "yesterday" })),
        )
        .unwrap_err();
    // A keyword spelling of a time is one Postgres reads against the clock; the store names it and does not guess.
    assert_eq!(err.code, UNMODELED_INPUT);
}
