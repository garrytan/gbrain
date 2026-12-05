//! `listEntityDatedFacts` (`facts/entity_dated.rs`): the dated facts of one entity's keys, the active branch and the ended branch.

mod memory_env;

use gbrain_store::facts::entity_dated::EntityDatedArgs;
use gbrain_store::facts::{ExpireFactArgs, InsertFactsArgs};
use memory_env::{Brain, brain};
use serde_json::{Value, json};

const CONVERSATION: &str = "cli:extract-conversation-facts:chat";

fn args<T: serde::de::DeserializeOwned>(v: Value) -> T {
    serde_json::from_value(v).unwrap()
}

fn page(b: &Brain, slug: &str) {
    let input: gbrain_store::pages::PageInput =
        args(json!({ "type": "note", "title": slug, "compiled_truth": "x", "frontmatter": {} }));
    b.put_page(slug, &input, &args(json!({}))).unwrap();
}

/// Fence-style rows of `alice` (each carries `source_markdown_slug`), named by fact text; the ids come back in order.
fn insert(b: &Brain, rows: Vec<Value>) -> Vec<f64> {
    let rows: Vec<Value> = rows
        .into_iter()
        .enumerate()
        .map(|(i, r)| {
            let mut row = json!({ "entity_slug": "alice", "kind": "fact", "visibility": "world", "source": "fence",
                "row_num": i + 1, "source_markdown_slug": "notes/open" });
            for (k, v) in r.as_object().unwrap() {
                row[k] = v.clone();
            }
            row
        })
        .collect();
    let out = b
        .insert_facts(&args::<InsertFactsArgs>(
            json!({ "rows": rows, "sourceId": "default" }),
        ))
        .unwrap();
    out["ids"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i.as_f64().unwrap())
        .collect()
}

fn query(extra: Value) -> EntityDatedArgs {
    let mut q = json!({ "pool": { "sourceIds": ["default"] }, "sourceId": "default", "slugs": ["alice"], "limit": 50 });
    for (k, v) in extra.as_object().unwrap() {
        q[k] = v.clone();
    }
    args(q)
}

fn read(b: &Brain, extra: Value) -> Value {
    b.list_entity_dated_facts(&query(extra)).unwrap()
}

fn names(branch: &Value) -> Vec<&str> {
    branch
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["fact"].as_str().unwrap())
        .collect()
}

#[test]
fn each_branch_reads_the_newest_rows_it_admits_and_leaves_out_what_the_sql_leaves_out() {
    let b = brain("facts-entity-dated-branches");
    page(&b, "notes/open");
    let ids = insert(
        &b,
        vec![
            json!({ "fact": "live-old", "valid_from": "2020-01-01T00:00:00.000Z" }),
            json!({ "fact": "live-new", "valid_from": "2022-01-01T00:00:00.000Z" }),
            json!({ "fact": "other-entity", "valid_from": "2022-02-01T00:00:00.000Z", "entity_slug": "bob" }),
            json!({ "fact": "undated" }),
            json!({ "fact": "ended-by-date", "valid_from": "2018-01-01T00:00:00.000Z", "valid_until": "2019-01-01T00:00:00.000Z" }),
            json!({ "fact": "superseded", "valid_from": "2017-01-01T00:00:00.000Z" }),
            json!({ "fact": "successor", "valid_from": "2017-06-01T00:00:00.000Z" }),
            json!({ "fact": "withdrawn", "valid_from": "2016-01-01T00:00:00.000Z", "valid_until": "2016-12-31T00:00:00.000Z" }),
            json!({ "fact": "page-gone", "valid_from": "2015-01-01T00:00:00.000Z", "valid_until": "2015-12-31T00:00:00.000Z",
                "source_markdown_slug": "notes/missing" }),
            json!({ "fact": "retired-slot", "valid_from": "2014-01-01T00:00:00.000Z", "source": CONVERSATION,
                "dimension": "employer", "value": "retired-slot" }),
            json!({ "fact": "forgotten", "valid_from": "2013-01-01T00:00:00.000Z" }),
        ],
    );
    b.set_fact_superseded_by(&args(
        json!({ "sourceId": "default", "id": ids[5], "supersededBy": ids[6] }),
    ))
    .unwrap();
    b.expire_fact(&args::<ExpireFactArgs>(
        json!({ "id": ids[9], "supersededBy": ids[6] }),
    ))
    .unwrap();
    b.expire_fact(&args::<ExpireFactArgs>(json!({ "id": ids[10] })))
        .unwrap();
    assert!(
        b.insert_fact_withdrawal("default", "world", "withdrawn", "*", None)
            .unwrap()
    );

    let got = read(&b, json!({}));
    // The unexpired rows, newest first; the unknown date and the other entity are out.
    assert_eq!(names(&got["active"]), ["live-new", "live-old", "successor"]);
    // The ended rows: a past valid_until and a superseded row; not the withdrawn one, the one on a page that is gone, the
    // retired conversation slot row, or the row that was forgotten (expired without a successor or an end date).
    assert_eq!(names(&got["ended"]), ["ended-by-date", "superseded"]);
    let row = &got["ended"][1];
    assert_eq!(row["entity_slug"], "alice");
    assert_eq!(row["id"].as_f64(), Some(ids[5]));

    // Another source's pool reads none of these.
    let none = read(
        &b,
        json!({ "pool": { "sourceIds": ["other"] }, "sourceId": "other" }),
    );
    assert_eq!(none, json!({ "active": [], "ended": [] }));
    // `limit` cuts each branch to its newest rows.
    let cut = read(&b, json!({ "limit": 1 }));
    assert_eq!(
        (names(&cut["active"]), names(&cut["ended"])),
        (vec!["live-new"], vec!["ended-by-date"])
    );
}

#[test]
fn dimensions_filter_and_windows_rank_the_cut() {
    let b = brain("facts-entity-dated-windows");
    page(&b, "notes/open");
    let slot = |fact: &str, dimension: &str, from: &str| json!({ "fact": fact, "source": CONVERSATION, "dimension": dimension, "value": fact, "valid_from": from });
    insert(
        &b,
        vec![
            slot("role-2020", "role", "2020-06-01T00:00:00.000Z"),
            slot("role-2022", "role", "2022-06-01T00:00:00.000Z"),
            slot("employer-2021", "employer", "2021-06-01T00:00:00.000Z"),
            slot("lead-ops-2019", "lead:ops", "2019-06-01T00:00:00.000Z"),
            json!({ "fact": "unslotted-2023", "valid_from": "2023-06-01T00:00:00.000Z" }),
        ],
    );
    // A dimension, or the text before its first `:`; unslotted rows stay.
    let by_dimension = read(&b, json!({ "dimensions": ["role", "lead"] }));
    assert_eq!(
        names(&by_dimension["active"]),
        ["unslotted-2023", "role-2022", "role-2020", "lead-ops-2019"]
    );

    // The window of 2020: the row inside it leads the cut (tier 2), then the row still open when it starts (tier 1), though newer
    // rows exist; the rows of no window follow, newest first.
    let window = json!([{ "start": "2020-01-01T00:00:00Z", "end": "2021-01-01T00:00:00Z" }]);
    let got = read(&b, json!({ "windows": window, "limit": 3 }));
    assert_eq!(
        names(&got["active"]),
        ["role-2020", "lead-ops-2019", "unslotted-2023"]
    );
    let cut = read(&b, json!({ "windows": window, "limit": 2 }));
    assert_eq!(names(&cut["active"]), ["role-2020", "lead-ops-2019"]);
}

#[test]
fn a_bad_query_is_refused() {
    let b = brain("facts-entity-dated-refusals");
    for (extra, what) in [
        (json!({ "slugs": ["a\u{0}b"] }), "a nul byte in a key"),
        (json!({ "sourceId": "a\u{0}b" }), "a nul byte in the source"),
        (json!({ "limit": -1 }), "a negative limit"),
        (
            json!({ "windows": [{ "start": "not a time", "end": "2021-01-01T00:00:00Z" }] }),
            "a bad window time",
        ),
    ] {
        assert!(
            b.list_entity_dated_facts(&query(extra)).is_err(),
            "{what} must be refused"
        );
    }
}
