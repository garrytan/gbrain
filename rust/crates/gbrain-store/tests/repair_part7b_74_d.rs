//! The group d members of part 7b (7.4): `listLivePageIdsBySlugs`, `listLiveSlugSources`,
//! `restoreUnwithdrawnFact` and `deleteOrphanedFenceHoldRow`. Each case reads the SQL statement's
//! predicate the TypeScript pin test (test/part7b-74-d-master-sql-pin.test.ts) holds.

mod memory_env;

use gbrain_store::env::iso;
use gbrain_store::facts::InsertFactsArgs;
use gbrain_store::facts::remember_reads::RowsByIdsArgs;
use gbrain_store::facts::repair_applies::DuplicateArgs;
use gbrain_store::facts::unwithdrawn_restore_write::UnwithdrawnRestoreArgs;
use gbrain_store::generations::{GenerationKey, HeldInput, OrphanedHoldKey};
use gbrain_store::repair_page_reads::{LivePagesQuery, LiveSlugSourcesQuery};
use memory_env::{Brain, brain};
use serde_json::{Value, json};

fn args<T: serde::de::DeserializeOwned>(v: Value) -> T {
    serde_json::from_value(v).unwrap()
}

fn add_source(b: &Brain, id: &str) {
    let source: gbrain_store::sources::SourceInput = args(json!({ "id": id }));
    b.upsert_source(&source).unwrap();
}

fn page(b: &Brain, source: &str, slug: &str) {
    let input: gbrain_store::pages::PageInput =
        args(json!({ "type": "note", "title": slug, "compiled_truth": "x" }));
    b.put_page(slug, &input, &args(json!({ "sourceId": source })))
        .unwrap();
}

fn ids(b: &Brain, sources: &[&str], slugs: &[&str]) -> Vec<Value> {
    b.list_live_page_ids_by_slugs(&LivePagesQuery {
        source_ids: sources.iter().map(|s| s.to_string()).collect(),
        slugs: slugs.iter().map(|s| s.to_string()).collect(),
    })
    .unwrap()
}

#[test]
fn live_pages_are_matched_by_source_and_slug_independently() {
    let b = brain("p74d-live-ids");
    add_source(&b, "zeta");
    page(&b, "default", "a/one");
    page(&b, "default", "a/two");
    page(&b, "zeta", "a/one");
    page(&b, "default", "a/gone");
    b.soft_delete_page("a/gone", Some("default")).unwrap();

    let rows = ids(&b, &["zeta", "default"], &["a/one", "a/gone", "a/none"]);
    let named: Vec<(String, String)> = rows
        .iter()
        .map(|r| {
            (
                r["source_id"].as_str().unwrap().into(),
                r["slug"].as_str().unwrap().into(),
            )
        })
        .collect();
    assert_eq!(
        named,
        vec![
            ("default".to_string(), "a/one".to_string()),
            ("zeta".to_string(), "a/one".to_string())
        ],
        "a soft-deleted page and an unknown slug are not live; the answer is in source then slug order"
    );
    assert!(rows.iter().all(|r| r["id"].as_u64().unwrap() > 0));
    assert!(ids(&b, &[], &["a/one"]).is_empty());
    assert!(ids(&b, &["default"], &[]).is_empty());
}

#[test]
fn the_sources_of_a_slug_are_the_live_ones_in_byte_order() {
    let b = brain("p74d-live-sources");
    add_source(&b, "zeta");
    add_source(&b, "alpha");
    page(&b, "zeta", "x/y");
    page(&b, "alpha", "x/y");
    page(&b, "default", "x/y");
    b.soft_delete_page("x/y", Some("default")).unwrap();
    let q = |sources: &[&str]| LiveSlugSourcesQuery {
        slug: "x/y".into(),
        source_ids: sources.iter().map(|s| s.to_string()).collect(),
    };
    assert_eq!(
        b.list_live_slug_sources(&q(&["zeta", "default", "alpha", "nope"]))
            .unwrap(),
        vec!["alpha".to_string(), "zeta".to_string()]
    );
    assert!(b.list_live_slug_sources(&q(&[])).unwrap().is_empty());
}

fn retained(
    b: &Brain,
    page_id: i64,
    limit: i64,
) -> gbrain_store::Result<Vec<gbrain_store::repair_versions::RetainedBody>> {
    b.list_retained_version_bodies(&args(json!({ "pageId": page_id, "limit": limit })))
}

#[test]
fn a_negative_retained_body_limit_is_refused_as_postgres_refuses_it() {
    // SQL: `LIMIT -1` raises invalid_row_count_in_limit_clause (2201W) before it looks at any page, so a page that
    // does not exist is refused too. A zero limit is an empty answer, not an error.
    let b = brain("p74d-retained-limit");
    let mut page_id = 0;
    for body in ["first body", "second body"] {
        let input: gbrain_store::pages::PageInput =
            args(json!({ "type": "note", "title": "v", "compiled_truth": body }));
        page_id = b
            .put_page("notes/versions", &input, &args(json!({})))
            .unwrap()["id"]
            .as_i64()
            .unwrap();
        b.create_version("notes/versions", None).unwrap();
    }
    let code = |r: gbrain_store::Result<Vec<gbrain_store::repair_versions::RetainedBody>>| {
        r.expect_err("a negative limit must be refused").code
    };
    for limit in [-1, -5_000, i64::MIN] {
        assert_eq!(
            code(retained(&b, page_id, limit)),
            gbrain_store::error::INVALID_ROW_COUNT_IN_LIMIT_CLAUSE
        );
        assert_eq!(
            code(retained(&b, 999_999, limit)),
            gbrain_store::error::INVALID_ROW_COUNT_IN_LIMIT_CLAUSE
        );
    }
    assert!(retained(&b, page_id, 0).unwrap().is_empty());
    assert!(retained(&b, 999_999, 0).unwrap().is_empty());
    assert_eq!(retained(&b, page_id, 1).unwrap().len(), 1);
    assert_eq!(retained(&b, page_id, 50).unwrap().len(), 2);
}

const SLUG: &str = "people/restored";

fn fact(b: &Brain, text: &str, row_num: i32) -> u64 {
    b.insert_facts(&args::<InsertFactsArgs>(json!({
        "rows": [{ "fact": text, "source": "fence", "row_num": row_num,
                   "source_markdown_slug": SLUG, "visibility": "world" }],
        "sourceId": "default",
    })))
    .unwrap()["ids"][0]
        .as_u64()
        .unwrap()
}

fn row(b: &Brain, id: u64) -> Value {
    b.list_fact_rows_by_ids(&RowsByIdsArgs {
        source_ids: vec!["default".into()],
        ids: vec![id as f64],
    })
    .unwrap()
    .remove(0)
}

fn retire(b: &Brain, id: u64) -> String {
    b.clock.advance(1_000_000);
    let at = iso(b.clock.now());
    let done = b
        .expire_approved_facts(&args::<DuplicateArgs>(
            json!({ "sourceId": "default", "ids": [id as f64] }),
        ))
        .unwrap();
    assert_eq!(done, vec![id]);
    at
}

fn restore(b: &Brain, id: u64, fact_text: &str, row_num: Option<i32>, retired_at: &str) -> bool {
    b.restore_unwithdrawn_fact(&args::<UnwithdrawnRestoreArgs>(json!({
        "sourceId": "default", "slug": SLUG, "id": id.to_string(), "retiredAt": retired_at,
        "preimage": { "fact": fact_text, "row_num": row_num.map(|n| n.to_string()), "expired_at": null, "valid_until": null,
                      "superseded_by": null, "consolidated_at": null, "consolidated_into": null },
    })))
    .unwrap()
}

#[test]
fn a_retired_fact_comes_back_at_its_row_number_when_nothing_holds_it() {
    let b = brain("p74d-restore");
    let id = fact(&b, "Alice lives in Paris", 4);
    let at = retire(&b, id);
    assert!(row(&b, id)["expired_at"].is_string() && row(&b, id)["row_num"].is_null());
    assert!(restore(&b, id, "Alice lives in Paris", Some(4), &at));
    let back = row(&b, id);
    assert!(back["expired_at"].is_null());
    assert_eq!(back["row_num"], json!(4));
}

#[test]
fn a_taken_row_number_moves_the_fact_one_past_the_highest_of_the_page() {
    let b = brain("p74d-restore-moved");
    let id = fact(&b, "Alice lives in Paris", 2);
    let at = retire(&b, id);
    fact(&b, "Alice lives in Lyon", 2);
    let top = fact(&b, "Alice owns a boat", 7);
    let gone = fact(&b, "Alice owned a kite", 9);
    b.expire_fact(&args(json!({ "id": gone }))).unwrap();
    assert!(restore(&b, id, "Alice lives in Paris", Some(2), &at));
    assert_eq!(
        row(&b, id)["row_num"],
        json!(10),
        "one past the highest, an expired row's number counted"
    );
    assert_eq!(row(&b, top)["row_num"], json!(7));
}

/// `restore` with the raw result, for a restore that must fail.
fn try_restore(
    b: &Brain,
    id: u64,
    fact_text: &str,
    row_num: Option<i32>,
    retired_at: &str,
) -> gbrain_store::Result<bool> {
    b.restore_unwithdrawn_fact(&args::<UnwithdrawnRestoreArgs>(json!({
        "sourceId": "default", "slug": SLUG, "id": id.to_string(), "retiredAt": retired_at,
        "preimage": { "fact": fact_text, "row_num": row_num.map(|n| n.to_string()), "expired_at": null, "valid_until": null,
                      "superseded_by": null, "consolidated_at": null, "consolidated_into": null },
    })))
}

fn every_row(b: &Brain, ids: &[u64]) -> Vec<Value> {
    ids.iter().map(|id| row(b, *id)).collect()
}

#[test]
fn a_taken_row_number_with_the_highest_at_the_integer_limit_fails_as_postgres_does() {
    // SQL: `max(row_num) + 1` over an integer column raises numeric_value_out_of_range (22003). A wrapped
    // i32::MIN, or a panic that reaches the caller as internal_error, is the wrong answer.
    for expired_max in [false, true] {
        let b = brain(&format!("p74d-restore-overflow-{expired_max}"));
        let id = fact(&b, "Alice lives in Paris", 2);
        let at = retire(&b, id);
        let taker = fact(&b, "Alice lives in Lyon", 2);
        let top = fact(&b, "Alice owns a boat", i32::MAX);
        if expired_max {
            b.expire_fact(&args(json!({ "id": top }))).unwrap();
        }
        let before = every_row(&b, &[id, taker, top]);
        let err = try_restore(&b, id, "Alice lives in Paris", Some(2), &at)
            .expect_err("one past i32::MAX does not fit the integer column");
        assert_eq!(
            err.code,
            gbrain_store::error::NUMERIC_VALUE_OUT_OF_RANGE,
            "expired_max={expired_max}: {err}"
        );
        assert_eq!(
            every_row(&b, &[id, taker, top]),
            before,
            "nothing changed (expired_max={expired_max})"
        );
        // The same fact still restores at a free row number: the refusal left no half-written state.
        assert!(try_restore(&b, id, "Alice lives in Paris", Some(3), &at).unwrap());
        assert_eq!(row(&b, id)["row_num"], json!(3));
    }
}

#[test]
fn a_null_row_number_restores_with_none() {
    let b = brain("p74d-restore-null");
    let id = fact(&b, "Alice lives in Paris", 1);
    let at = retire(&b, id);
    assert!(restore(&b, id, "Alice lives in Paris", None, &at));
    let back = row(&b, id);
    assert!(back["expired_at"].is_null() && back["row_num"].is_null());
}

#[test]
fn the_restore_only_applies_while_the_fact_is_as_the_retirement_left_it() {
    let b = brain("p74d-restore-guards");
    let id = fact(&b, "Alice lives in Paris", 1);
    // Not retired yet: expired_at is null, so no instant matches.
    assert!(!restore(
        &b,
        id,
        "Alice lives in Paris",
        Some(1),
        "2027-01-15T08:00:01.000000Z"
    ));
    let at = retire(&b, id);
    assert!(
        !restore(&b, id, "Alice lives in Lyon", Some(1), &at),
        "text differs"
    );
    assert!(
        !restore(
            &b,
            id,
            "Alice lives in Paris",
            Some(1),
            "2027-01-15T08:00:09.000000Z"
        ),
        "instant differs"
    );
    assert!(
        !restore(&b, 999, "Alice lives in Paris", Some(1), &at),
        "no such fact"
    );
    let other: bool = b
        .restore_unwithdrawn_fact(&args::<UnwithdrawnRestoreArgs>(json!({
            "sourceId": "other", "slug": SLUG, "id": id.to_string(), "retiredAt": at,
            "preimage": { "fact": "Alice lives in Paris", "row_num": "1", "expired_at": null, "valid_until": null,
                          "superseded_by": null, "consolidated_at": null, "consolidated_into": null },
        })))
        .unwrap();
    assert!(!other, "another source's id");
    assert!(row(&b, id)["expired_at"].is_string(), "nothing changed");
    assert!(restore(&b, id, "Alice lives in Paris", Some(1), &at));
    assert!(
        !restore(&b, id, "Alice lives in Paris", Some(1), &at),
        "a second restore has no retirement to undo"
    );
}

fn hold(b: &Brain, kind: &str, owner: &str, hold_id: &str) -> u64 {
    b.record_held_generation_row(
        &GenerationKey {
            source_id: "default".into(),
            kind: kind.into(),
            owner_key: owner.into(),
        },
        &HeldInput {
            hold_id: hold_id.into(),
            run_id: Some("r1".into()),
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
    b.list_held_generation_rows(
        &["default".to_string()],
        kind,
        &args(json!({ "ownerKey": owner })),
    )
    .unwrap()[0]["id"]
        .as_u64()
        .unwrap()
}

fn key(id: u64, kind: &str, owner: &str, hold_id: &str) -> OrphanedHoldKey {
    OrphanedHoldKey {
        id: id as f64,
        source_id: "default".into(),
        kind: kind.into(),
        owner_key: owner.into(),
        hold_id: hold_id.into(),
    }
}

fn remaining(b: &Brain, kind: &str) -> usize {
    b.list_orphaned_fence_hold_rows(
        &["default".to_string()],
        &[kind.to_string()],
        &args(json!({})),
    )
    .unwrap()
    .len()
}

#[test]
fn an_orphaned_hold_is_deleted_only_when_every_part_of_its_key_matches() {
    let b = brain("p74d-hold-delete");
    let id = hold(&b, "fact_fence", "page:gone/a", "h-a");
    assert!(id > 0);
    assert!(
        !b.delete_orphaned_fence_hold_row(&key(id, "take_fence", "page:gone/a", "h-a"))
            .unwrap(),
        "kind differs"
    );
    assert!(
        !b.delete_orphaned_fence_hold_row(&key(id, "fact_fence", "page:gone/b", "h-a"))
            .unwrap(),
        "owner differs"
    );
    assert!(
        !b.delete_orphaned_fence_hold_row(&key(id, "fact_fence", "page:gone/a", "h-z"))
            .unwrap(),
        "hold id differs"
    );
    assert!(
        !b.delete_orphaned_fence_hold_row(&key(id + 50, "fact_fence", "page:gone/a", "h-a"))
            .unwrap(),
        "no such row"
    );
    assert_eq!(remaining(&b, "fact_fence"), 1);
    assert!(
        b.delete_orphaned_fence_hold_row(&key(id, "fact_fence", "page:gone/a", "h-a"))
            .unwrap()
    );
    assert_eq!(remaining(&b, "fact_fence"), 0);
    assert!(
        !b.delete_orphaned_fence_hold_row(&key(id, "fact_fence", "page:gone/a", "h-a"))
            .unwrap(),
        "already deleted"
    );
}

#[test]
fn a_hold_that_is_no_longer_orphaned_is_kept() {
    let b = brain("p74d-hold-kept");
    let with_page = hold(&b, "fact_fence", "page:kept/p", "h-p");
    let soft = hold(&b, "fact_fence", "page:soft/s", "h-s");
    let with_fact = hold(&b, "fact_fence", "page:live/f", "h-f");
    let take = hold(&b, "take_fence", "page:live/f", "h-t");
    let not_page = hold(&b, "fact_fence", "other:x", "h-x");
    page(&b, "default", "kept/p");
    page(&b, "default", "soft/s");
    b.soft_delete_page("soft/s", Some("default")).unwrap();
    b.insert_facts(&args::<InsertFactsArgs>(json!({
        "rows": [{ "fact": "live", "source": "fence", "row_num": 1, "source_markdown_slug": "live/f" }],
        "sourceId": "default",
    })))
    .unwrap();
    for (id, kind, owner, hold_id) in [
        (with_page, "fact_fence", "page:kept/p", "h-p"),
        (soft, "fact_fence", "page:soft/s", "h-s"),
        (with_fact, "fact_fence", "page:live/f", "h-f"),
        (not_page, "fact_fence", "other:x", "h-x"),
    ] {
        assert!(
            !b.delete_orphaned_fence_hold_row(&key(id, kind, owner, hold_id))
                .unwrap(),
            "{owner} is not an orphaned hold"
        );
    }
    assert_eq!(
        remaining(&b, "fact_fence"),
        0,
        "none of them is listed as an orphan"
    );
    // A take hold ignores facts, so it is deleted although the slug has a live fact.
    assert!(
        b.delete_orphaned_fence_hold_row(&key(take, "take_fence", "page:live/f", "h-t"))
            .unwrap()
    );
    // The fact's expiry makes the fact hold an orphan, and it is then deleted.
    b.expire_fact(&args(json!({ "id": 1 }))).unwrap();
    assert!(
        b.delete_orphaned_fence_hold_row(&key(with_fact, "fact_fence", "page:live/f", "h-f"))
            .unwrap()
    );
}
