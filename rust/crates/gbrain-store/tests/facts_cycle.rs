//! Group 5 facts reads: the command, cycle and fence reads of `facts/cycle.rs`, each against the rows its
//! PGLite statement returns (src/core/engine-sql/facts-cycle.ts).

mod memory_env;

use gbrain_store::env::iso;
use gbrain_store::facts::InsertFactsArgs;
use gbrain_store::facts::cycle::{
    BucketQuery, BulkDayQuery, EntityFactsQuery, ExtractionOutcomeQuery, FenceRowOccupantQuery,
    PageCoordinate, PageFileOriginQuery, WorldFactCount,
};
use gbrain_store::import_members::PageOriginRefresh;
use gbrain_store::pages::{PageInput, PutPageOptions};
use gbrain_store::sources::SourceInput;
use memory_env::{Brain, T0, brain};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

const DAY: i64 = 86_400_000_000;

fn args<T: DeserializeOwned>(v: Value) -> T {
    serde_json::from_value(v).unwrap()
}

fn page(b: &Brain, slug: &str, source: &str, frontmatter: Value) {
    let input: PageInput = args(
        json!({ "type": "note", "title": slug, "compiled_truth": "x", "frontmatter": frontmatter }),
    );
    let options: PutPageOptions = args(json!({ "sourceId": source }));
    b.put_page(slug, &input, &options).unwrap();
}

fn source(b: &Brain, id: &str, local_path: Option<&str>) {
    let input: SourceInput =
        args(json!({ "id": id, "name": id, "local_path": local_path, "config": {} }));
    b.upsert_source(&input).unwrap();
}

/// Inserts `rows` into `source` (a row with no `source` tag gets `t`, the column is NOT NULL); none is skipped.
fn insert(b: &Brain, source: &str, mut rows: Value) -> Vec<u64> {
    for row in rows.as_array_mut().unwrap() {
        row["source"] = row.get("source").cloned().unwrap_or(json!("t"));
    }
    let out = b
        .insert_facts(&args::<InsertFactsArgs>(
            json!({ "rows": rows, "sourceId": source }),
        ))
        .unwrap();
    out["ids"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_u64().unwrap())
        .collect()
}

fn coordinate(source: &str, slug: &str) -> PageCoordinate {
    args(json!({ "sourceId": source, "slug": slug }))
}

#[test]
fn active_facts_for_entity_order_by_confidence_then_newest_id() {
    let b = brain("cycle-entity");
    insert(
        &b,
        "default",
        json!([
            { "fact": "low", "entity_slug": "people/a", "source": "s", "confidence": 0.2 },
            { "fact": "high-old", "entity_slug": "people/a", "source": "s", "confidence": 0.9, "context": "ctx" },
            { "fact": "high-new", "entity_slug": "people/a", "source": "s", "confidence": 0.9 },
            { "fact": "lapsed", "entity_slug": "people/a", "source": "s", "confidence": 1.0, "valid_until": iso(T0 - DAY) },
            { "fact": "expired", "entity_slug": "people/a", "source": "s", "confidence": 1.0, "expired_at": iso(T0 - DAY) },
            { "fact": "other", "entity_slug": "people/b", "source": "s", "confidence": 1.0 },
        ]),
    );
    let q = |limit: f64| -> EntityFactsQuery {
        args(json!({ "sourceId": "default", "entitySlug": "people/a", "limit": limit }))
    };
    let rows = b.list_active_facts_for_entity(&q(10.0)).unwrap();
    let facts: Vec<&str> = rows.iter().map(|r| r["fact"].as_str().unwrap()).collect();
    assert_eq!(facts, ["high-new", "high-old", "low"]);
    assert_eq!(rows[1]["context"], json!("ctx"));
    assert_eq!(rows[0]["context"], Value::Null);
    assert_eq!(b.list_active_facts_for_entity(&q(2.0)).unwrap().len(), 2);
    assert!(b.list_active_facts_for_entity(&q(-1.0)).is_err());
}

#[test]
fn fresh_extraction_outcomes_list_the_preferred_source_first_per_slug() {
    let b = brain("cycle-outcomes");
    for slug in ["chat/a", "chat/b"] {
        page(&b, slug, "default", json!({}));
    }
    insert(
        &b,
        "default",
        json!([
            { "fact": "x", "source": "audit:other", "source_session": "s1", "source_markdown_slug": "chat/b" },
            { "fact": "x", "source": "audit:terminal", "source_session": "s2", "source_markdown_slug": "chat/b",
              "context": "agent_noise_only:nsv=1" },
            { "fact": "x", "source": "audit:other", "source_session": "s3", "source_markdown_slug": "chat/a" },
            { "fact": "x", "source": "audit:other", "source_session": "gone", "source_markdown_slug": "chat/a",
              "expired_at": iso(T0 - DAY) },
            { "fact": "x", "source": "chat", "source_session": "ignored", "source_markdown_slug": "chat/a" },
        ]),
    );
    let q: ExtractionOutcomeQuery = args(json!({
        "sourceId": "default", "slugs": ["chat/b", "chat/a", "chat/a", "chat/none"],
        "sources": ["audit:terminal", "audit:other"], "preferredSource": "audit:terminal",
    }));
    let rows = b.list_fresh_extraction_outcomes(&q).unwrap();
    let got: Vec<(&str, &str)> = rows
        .iter()
        .map(|r| {
            (
                r["slug"].as_str().unwrap(),
                r["source_session"].as_str().unwrap(),
            )
        })
        .collect();
    assert_eq!(got, [("chat/a", "s3"), ("chat/b", "s2"), ("chat/b", "s1")]);
    let contexts: Vec<&Value> = rows.iter().map(|r| &r["context"]).collect();
    assert_eq!(
        contexts,
        [&json!(null), &json!("agent_noise_only:nsv=1"), &json!(null)]
    );
}

#[test]
fn fence_row_groups_collect_numbers_and_expiry_and_skip_conversation_rows() {
    let b = brain("cycle-groups");
    insert(
        &b,
        "default",
        json!([
            { "fact": "a3", "source": "fence", "row_num": 3, "source_markdown_slug": "n/a" },
            { "fact": "a1", "source": "fence", "row_num": 1, "source_markdown_slug": "n/a" },
            { "fact": "b1", "source": "fence", "row_num": 1, "source_markdown_slug": "n/b", "expired_at": iso(T0 - DAY) },
            { "fact": "b2", "source": "fence", "row_num": 2, "source_markdown_slug": "n/b", "expired_at": iso(T0 - DAY) },
            { "fact": "c1", "source": "cli:extract-conversation-facts", "row_num": 1, "source_markdown_slug": "n/c" },
            { "fact": "d", "source": "fence", "source_markdown_slug": "n/d" },
        ]),
    );
    let groups = b.list_fence_row_groups().unwrap();
    assert_eq!(
        groups,
        [
            json!({ "source_id": "default", "source_markdown_slug": "n/a", "row_nums": [1, 3], "cli_rows": [], "all_expired": false }),
            json!({ "source_id": "default", "source_markdown_slug": "n/b", "row_nums": [1, 2], "cli_rows": [], "all_expired": true }),
            json!({ "source_id": "default", "source_markdown_slug": "n/c", "row_nums": [], "cli_rows": [{ "row_num": 1, "fact": "c1", "visibility": "private", "expired": false }], "all_expired": true }),
        ]
    );
}

#[test]
fn fence_row_groups_split_cli_rows_and_preserve_ordinary_all_expired() {
    let b = brain("cycle-groups-cli");
    insert(
        &b,
        "default",
        json!([
            { "fact": "m1", "source": "manual", "row_num": 1, "source_markdown_slug": "n/mixed" },
            { "fact": "m2", "source": "cli:extract-conversation-facts", "visibility": "world", "row_num": 2, "source_markdown_slug": "n/mixed" },
            { "fact": "m3", "source": "cli:remember", "row_num": 3, "source_markdown_slug": "n/mixed" },
            { "fact": "g1", "source": "manual", "row_num": 1, "source_markdown_slug": "n/gone", "expired_at": iso(T0 - DAY) },
            { "fact": "g2", "source": "cli:extract-conversation-facts:seg", "row_num": 2, "source_markdown_slug": "n/gone", "expired_at": iso(T0 - DAY) },
        ]),
    );
    let groups = b.list_fence_row_groups().unwrap();
    assert_eq!(
        groups,
        [
            json!({ "source_id": "default", "source_markdown_slug": "n/gone", "row_nums": [1], "cli_rows": [{ "row_num": 2, "fact": "g2", "visibility": "private", "expired": true }], "all_expired": true }),
            json!({ "source_id": "default", "source_markdown_slug": "n/mixed", "row_nums": [1, 3], "cli_rows": [{ "row_num": 2, "fact": "m2", "visibility": "world", "expired": false }], "all_expired": false }),
        ]
    );
}

#[test]
fn fact_subject_is_the_page_else_the_entity() {
    let b = brain("cycle-subject");
    let ids = insert(
        &b,
        "default",
        json!([
            { "fact": "on a page", "entity_slug": "people/a", "source_markdown_slug": "n/p", "row_num": 1 },
            { "fact": "entity only", "entity_slug": "people/a" },
            { "fact": "neither" },
        ]),
    );
    let subject = |id: u64| b.read_fact_subject(id as f64).unwrap();
    assert_eq!(
        subject(ids[0]),
        json!({ "source_id": "default", "slug": "n/p" })
    );
    assert_eq!(
        subject(ids[1]),
        json!({ "source_id": "default", "slug": "people/a" })
    );
    assert_eq!(
        subject(ids[2]),
        json!({ "source_id": "default", "slug": null })
    );
    assert_eq!(subject(999), Value::Null);
    assert_eq!(subject(0), Value::Null);
    assert!(b.read_fact_subject(1.5).is_err());
}

#[test]
fn fact_for_forget_reads_the_target_columns() {
    let b = brain("cycle-forget-target");
    let ids = insert(
        &b,
        "default",
        json!([
            { "fact": "fenced", "entity_slug": "people/a", "source_markdown_slug": "people/a", "row_num": 2, "visibility": "world" },
            { "fact": "bare" },
        ]),
    );
    let target = |id: u64| b.read_fact_for_forget(id as f64).unwrap();
    assert_eq!(
        target(ids[0]),
        json!({ "id": ids[0], "source_id": "default", "entity_slug": "people/a", "row_num": 2,
            "source_markdown_slug": "people/a", "expired_at": null, "visibility": "world" })
    );
    assert_eq!(
        target(ids[1]),
        json!({ "id": ids[1], "source_id": "default", "entity_slug": null, "row_num": null,
            "source_markdown_slug": null, "expired_at": null, "visibility": "private" })
    );
    assert_eq!(target(999), Value::Null);
    assert!(b.read_fact_for_forget(1.5).is_err());
}

#[test]
fn facts_for_page_skip_conversation_and_soft_expired_legacy_rows() {
    let b = brain("cycle-page-facts");
    insert(
        &b,
        "default",
        json!([
            { "fact": "r2", "source": "fence", "row_num": 2, "source_markdown_slug": "n/a", "confidence": 0.8,
              "claim_metric": "arr", "claim_value": 1.5, "valid_from": "2026-01-01T00:00:00.000Z", "embedding": null },
            { "fact": "legacy", "source": "fence", "source_markdown_slug": "n/a" },
            { "fact": "legacy gone", "source": "fence", "source_markdown_slug": "n/a", "expired_at": iso(T0 - DAY) },
            { "fact": "chat", "source": "cli:extract-conversation-facts", "row_num": 7, "source_markdown_slug": "n/a" },
            { "fact": "r1 expired", "source": "fence", "row_num": 1, "source_markdown_slug": "n/a", "expired_at": iso(T0 - DAY) },
            { "fact": "elsewhere", "source": "fence", "row_num": 1, "source_markdown_slug": "n/b" },
        ]),
    );
    let rows = b
        .list_facts_for_page(&coordinate("default", "n/a"))
        .unwrap();
    let facts: Vec<&str> = rows.iter().map(|r| r["fact"].as_str().unwrap()).collect();
    assert_eq!(facts, ["r1 expired", "r2", "legacy"]);
    assert_eq!(rows[0]["expired_at"], json!(iso(T0 - DAY)));
    assert_eq!(rows[1]["confidence"], json!(0.8));
    assert_eq!(rows[1]["claim_value"], json!(1.5));
    assert_eq!(rows[1]["valid_from"], json!("2026-01-01T00:00:00.000000Z"));
    assert_eq!(rows[1]["has_embedding"], json!(false));
    assert_eq!(rows[2]["row_num"], Value::Null);
    assert!(
        b.list_facts_for_page(&coordinate("default", "n/none"))
            .unwrap()
            .is_empty()
    );
}

#[test]
fn legacy_pending_counts_unfenced_rows_of_live_entity_pages_in_a_checkout() {
    let b = brain("cycle-legacy");
    source(&b, "repo", Some("/srv/repo"));
    source(&b, "dbonly", None);
    for (src, slug) in [
        ("repo", "people/a"),
        ("repo", "people/gone"),
        ("dbonly", "people/a"),
    ] {
        page(&b, slug, src, json!({}));
    }
    b.soft_delete_page("people/gone", Some("repo")).unwrap();
    insert(
        &b,
        "repo",
        json!([
            { "fact": "1", "entity_slug": "people/a" },
            { "fact": "2", "entity_slug": "people/a" },
            { "fact": "fenced", "entity_slug": "people/a", "row_num": 1, "source_markdown_slug": "people/a" },
            { "fact": "observed", "entity_slug": "people/a", "dimension": "role", "value": "cto" },
            { "fact": "expired", "entity_slug": "people/a", "expired_at": iso(T0 - DAY) },
            { "fact": "no page", "entity_slug": "people/missing" },
            { "fact": "deleted", "entity_slug": "people/gone" },
            { "fact": "no entity" },
        ]),
    );
    insert(
        &b,
        "dbonly",
        json!([{ "fact": "no checkout", "entity_slug": "people/a" }]),
    );
    assert_eq!(
        b.count_legacy_facts_pending("repo").unwrap(),
        [json!({ "entity_slug": "people/a", "n": 2 })]
    );
    assert!(b.count_legacy_facts_pending("dbonly").unwrap().is_empty());
    assert!(b.count_legacy_facts_pending("none").unwrap().is_empty());
}

#[test]
fn unconsolidated_buckets_apply_the_page_attribution_visibility_and_readers_rules() {
    let b = brain("cycle-buckets");
    for slug in [
        "people/a",
        "people/b",
        "people/gone",
        "src/readers",
        "src/open",
    ] {
        page(
            &b,
            slug,
            "default",
            if slug == "src/readers" {
                json!({ "readable_by": ["x"] })
            } else {
                json!({})
            },
        );
    }
    b.soft_delete_page("people/gone", None).unwrap();
    insert(
        &b,
        "default",
        json!([
            { "fact": "a1", "entity_slug": "people/a", "visibility": "world" },
            { "fact": "a2", "entity_slug": "people/a", "visibility": "private", "attributed_to": "user" },
            { "fact": "a3", "entity_slug": "people/a", "visibility": "world", "attributed_to": "assistant" },
            { "fact": "a4", "entity_slug": "people/a", "visibility": "world", "valid_until": iso(T0 - DAY) },
            { "fact": "a5", "entity_slug": "people/a", "visibility": "world", "expired_at": iso(T0 - DAY) },
            { "fact": "a6", "entity_slug": "people/a", "visibility": "world", "source_markdown_slug": "src/readers", "row_num": 1 },
            { "fact": "a7", "entity_slug": "people/a", "visibility": "world", "source_markdown_slug": "src/open", "row_num": 1 },
            { "fact": "b1", "entity_slug": "people/b", "visibility": "world" },
            { "fact": "g1", "entity_slug": "people/gone", "visibility": "world" },
            { "fact": "g2", "entity_slug": "people/gone", "visibility": "world" },
            { "fact": "n1", "entity_slug": "people/nopage", "visibility": "world" },
        ]),
    );
    let q = |source: Option<&str>, world: bool, least: f64| -> BucketQuery {
        args(json!({ "sourceId": source, "worldOnly": world, "minPerBucket": least }))
    };
    let count = |q: &BucketQuery| -> Vec<(String, i64)> {
        b.count_unconsolidated_facts_by_source(q)
            .unwrap()
            .iter()
            .map(|r| {
                (
                    r["entity_slug"].as_str().unwrap().to_string(),
                    r["count"].as_i64().unwrap(),
                )
            })
            .collect()
    };
    assert_eq!(
        count(&q(None, false, 1.0)),
        [("people/a".to_string(), 3), ("people/b".to_string(), 1)]
    );
    assert_eq!(
        count(&q(None, true, 1.0)),
        [("people/a".to_string(), 2), ("people/b".to_string(), 1)]
    );
    assert_eq!(
        count(&q(Some("default"), false, 2.0)),
        [("people/a".to_string(), 3)]
    );
    assert!(count(&q(Some("other"), false, 1.0)).is_empty());
}

/// #9886: a claim whose only date sits in a wiki link, a Markdown link destination or right before a quoted title names a
/// referenced document, not the fact's own date; the SQL count skips it and so does this one.
#[test]
fn bulk_days_skip_a_claim_date_inside_a_reference() {
    let b = brain("cycle-bulk-reference");
    let day = "2026-05-01T00:00:00.000Z";
    let references = [
        "See [[records/2024-03-14]] for the previous session",
        "Acme Example followed up on [[meetings/2024-03-14|the kickoff]]",
        "See [previous session](records/2024-03-14)",
        "Acme Example delivered what 2024-03-14 \u{201c}Planning notes\u{201d} promised",
        "\u{8fd9}\u{6b21}\u{6d3b}\u{52a8} 2024-03-14\u{300c}\u{793a}\u{4f8b}\u{300d}",
        "See [minutes](records/(draft)/2024-03-14)",
        "Acme Example delivered what 2024-03-14 \"Planning notes\" promised",
    ];
    let own = [
        "Acme Example closed a seed round on 2025-03-14",
        "Acme Example closed a seed round on 2025-03-14, see [[companies/acme-example]]",
        "On 2025-03-14 Acme Example signed with [Alice Example](people/alice-example)",
    ];
    let mut rows = Vec::new();
    for fact in references.iter().chain(own.iter()) {
        rows.push(json!({ "fact": fact, "entity_slug": "companies/acme-example", "source": "bulk-import", "valid_from": day }));
    }
    insert(&b, "default", Value::Array(rows));
    let days = b
        .find_bulk_fact_days(&args(
            json!({ "sourceIds": null, "rule": { "minFacts": 1.0, "minShare": 0.1, "minEntities": 1.0 } }),
        ))
        .unwrap();
    assert_eq!(days.len(), 1);
    assert_eq!(days[0]["dated_claims"], own.len());
}

#[test]
fn bulk_days_apply_the_thresholds_top_sources_and_dated_claims() {
    let b = brain("cycle-bulk");
    source(&b, "arch", None);
    let day = "2026-03-10T09:00:00.000Z";
    let mut rows = Vec::new();
    for i in 0..6 {
        let (source, fact) = match i {
            0 => ("s2", "plain".to_string()),
            1 => ("s1", "since 2026-01-05 it grew".to_string()),
            2 => ("s1", "2024-02-30 is no date".to_string()),
            3 => ("s1", "2026-03-10 is the day itself".to_string()),
            4 => ("s1", "between 2025-12-01 and 2025-12-02".to_string()),
            _ => ("s3", "see 1899-12-31 or v2025-12-0123".to_string()),
        };
        rows.push(json!({ "fact": fact, "entity_slug": format!("e/{}", i % 3), "source": source, "valid_from": day }));
    }
    rows.push(json!({ "fact": "other day", "entity_slug": "e/9", "source": "s1", "valid_from": "2026-03-11T00:00:00.000Z" }));
    insert(&b, "default", Value::Array(rows));
    insert(
        &b,
        "arch",
        json!([{ "fact": "x", "entity_slug": "e/1", "source": "s1", "valid_from": day }]),
    );
    b.set_source_archived("arch", true).unwrap();
    let q = |ids: Option<Vec<&str>>, facts: f64, share: f64, entities: f64| -> BulkDayQuery {
        args(
            json!({ "sourceIds": ids, "rule": { "minFacts": facts, "minShare": share, "minEntities": entities } }),
        )
    };
    let days = b.find_bulk_fact_days(&q(None, 6.0, 0.5, 3.0)).unwrap();
    assert_eq!(
        days,
        [json!({
            "source_id": "default", "day": "2026-03-10", "facts": 6, "entities": 3, "source_facts": 7,
            "top_sources": [{ "source": "s1", "facts": 4 }, { "source": "s2", "facts": 1 }, { "source": "s3", "facts": 1 }],
            "dated_claims": 1,
        })]
    );
    for (rule, why) in [
        (q(None, 7.0, 0.5, 3.0), "min_facts"),
        (q(None, 6.0, 0.9, 3.0), "min_share"),
        (q(None, 6.0, 0.5, 4.0), "min_entities"),
        (q(Some(vec![]), 6.0, 0.5, 3.0), "no sources"),
        (q(Some(vec!["arch"]), 1.0, 0.1, 1.0), "archived"),
    ] {
        assert!(b.find_bulk_fact_days(&rule).unwrap().is_empty(), "{why}");
    }
    assert!(
        !b.find_bulk_fact_days(&q(Some(vec!["default"]), 1.0, 0.1, 1.0))
            .unwrap()
            .is_empty()
    );
}

#[test]
fn fence_row_numbers_and_stored_rows_follow_the_page_coordinate() {
    let b = brain("cycle-fence");
    insert(
        &b,
        "default",
        json!([
            { "fact": "second", "row_num": 5, "source_markdown_slug": "n/a" },
            { "fact": "first", "row_num": 2, "source_markdown_slug": "n/a" },
            { "fact": "unfenced", "source_markdown_slug": "n/a" },
            { "fact": "other", "row_num": 9, "source_markdown_slug": "n/b" },
        ]),
    );
    assert_eq!(
        b.max_fence_row_num(&coordinate("default", "n/a")).unwrap(),
        5
    );
    assert_eq!(
        b.max_fence_row_num(&coordinate("default", "n/none"))
            .unwrap(),
        0
    );
    assert_eq!(b.max_fence_row_num(&coordinate("other", "n/a")).unwrap(), 0);
    assert_eq!(
        b.list_stored_fence_fact_rows(&coordinate("default", "n/a"))
            .unwrap(),
        [
            json!({ "row_num": 5, "fact": "second" }),
            json!({ "row_num": 2, "fact": "first" }),
        ]
    );
}

#[test]
fn fence_row_occupant_is_the_fact_at_that_row_of_the_page_coordinate() {
    let b = brain("cycle-occupant");
    source(&b, "other", None);
    let ids = insert(
        &b,
        "default",
        json!([
            { "fact": "first holder", "row_num": 4, "source_markdown_slug": "n/a" },
            { "fact": "second holder", "row_num": 4, "source_markdown_slug": "n/a" },
            { "fact": "other row", "row_num": 7, "source_markdown_slug": "n/a" },
            { "fact": "unfenced", "source_markdown_slug": "n/a" },
            { "fact": "other page", "row_num": 4, "source_markdown_slug": "n/b" },
        ]),
    );
    let occupant = |source: &str, slug: &str, row: i64| {
        b.read_fence_row_occupant(&args::<FenceRowOccupantQuery>(
            json!({ "sourceId": source, "slug": slug, "rowNum": row }),
        ))
        .unwrap()
    };
    assert_eq!(occupant("default", "n/a", 4), Some(ids[0]));
    // The second row 4 of n/a is skipped (one fact per fence row), so ids are first holder, other row, ...
    assert_eq!(occupant("default", "n/a", 7), Some(ids[1]));
    assert_eq!(occupant("default", "n/a", 5), None);
    assert_eq!(occupant("default", "n/none", 4), None);
    assert_eq!(occupant("other", "n/a", 4), None);
    let nul = b.read_fence_row_occupant(&args::<FenceRowOccupantQuery>(
        json!({ "sourceId": "default", "slug": "n/\0a", "rowNum": 4 }),
    ));
    assert!(nul.is_err());
}

#[test]
fn world_fact_count_hides_deleted_and_quarantined_pages_but_not_lapsed_rows() {
    let b = brain("cycle-count");
    page(&b, "people/a", "default", json!({}));
    page(&b, "people/q", "default", json!({}));
    page(&b, "people/d", "default", json!({}));
    page(
        &b,
        "n/quarantined",
        "default",
        json!({ "quarantine": { "reason": "x" } }),
    );
    b.soft_delete_page("people/d", None).unwrap();
    insert(
        &b,
        "default",
        json!([
            { "fact": "w", "entity_slug": "people/a", "visibility": "world" },
            { "fact": "p", "entity_slug": "people/a", "visibility": "private" },
            { "fact": "lapsed", "entity_slug": "people/a", "visibility": "world", "valid_until": iso(T0 - DAY) },
            { "fact": "expired", "entity_slug": "people/a", "visibility": "world", "expired_at": iso(T0 - DAY) },
            { "fact": "q", "entity_slug": "people/q", "visibility": "world", "source_markdown_slug": "n/quarantined", "row_num": 1 },
            { "fact": "d", "entity_slug": "people/d", "visibility": "world" },
            { "fact": "no page", "entity_slug": "people/none", "visibility": "world" },
        ]),
    );
    let q = |slugs: Value, world: bool| -> WorldFactCount {
        args(json!({ "sourceId": "default", "entitySlugs": slugs, "worldOnly": world }))
    };
    assert_eq!(
        b.count_world_facts(&q(json!(["people/a"]), false)).unwrap(),
        3
    );
    assert_eq!(
        b.count_world_facts(&q(json!(["people/a", "people/a"]), true))
            .unwrap(),
        2
    );
    assert_eq!(
        b.count_world_facts(&q(
            json!(["people/a", "people/q", "people/d", "people/none"]),
            false
        ))
        .unwrap(),
        4
    );
    assert_eq!(b.count_world_facts(&q(json!([]), false)).unwrap(), 0);
}

#[test]
fn page_file_origin_reads_a_live_page_and_a_deleted_one_only_when_asked() {
    let b = brain("cycle-file-origin");
    for slug in ["has-origin", "no-origin", "gone"] {
        page(&b, slug, "default", json!({}));
    }
    for slug in ["has-origin", "gone"] {
        let refresh: PageOriginRefresh = args(json!({
            "sourceId": "default", "sourcePath": format!("notes/{slug}.md"), "sourceUri": format!("file:///notes/{slug}.md"),
        }));
        b.refresh_page_origin(slug, &refresh).unwrap();
    }
    b.soft_delete_page("gone", Some("default")).unwrap();
    let read = |slug: &str, include_deleted: bool| {
        let q: PageFileOriginQuery =
            args(json!({ "sourceId": "default", "slug": slug, "includeDeleted": include_deleted }));
        b.read_page_file_origin(&q).unwrap()
    };
    let origin = json!({ "source_path": "notes/has-origin.md", "source_uri": "file:///notes/has-origin.md" });
    assert_eq!(read("has-origin", false), origin);
    assert_eq!(read("has-origin", true), origin);
    assert_eq!(
        read("no-origin", false),
        json!({ "source_path": null, "source_uri": null })
    );
    assert_eq!(read("gone", false), Value::Null);
    assert_eq!(
        read("gone", true),
        json!({ "source_path": "notes/gone.md", "source_uri": "file:///notes/gone.md" })
    );
    assert_eq!(read("never", true), Value::Null);
    let other: PageFileOriginQuery = args(json!({ "sourceId": "other", "slug": "has-origin" }));
    assert_eq!(b.read_page_file_origin(&other).unwrap(), Value::Null);
}

#[test]
fn live_stored_body_reads_a_live_page_and_null_for_a_deleted_or_missing_one() {
    let b = brain("cycle-live-body");
    let input: PageInput = args(json!({
        "type": "note", "title": "Live", "compiled_truth": "the body", "timeline": "the timeline",
    }));
    let options: PutPageOptions = args(json!({ "sourceId": "default" }));
    b.put_page("guard/live", &input, &options).unwrap();
    page(&b, "guard/gone", "default", json!({}));
    b.soft_delete_page("guard/gone", Some("default")).unwrap();
    let read = |source: &str, slug: &str| {
        let q: PageCoordinate = args(json!({ "sourceId": source, "slug": slug }));
        b.read_live_stored_body(&q).unwrap()
    };
    assert_eq!(
        read("default", "guard/live"),
        json!({ "compiled_truth": "the body", "timeline": "the timeline" })
    );
    assert_eq!(read("default", "guard/gone"), Value::Null);
    assert_eq!(read("default", "guard/never"), Value::Null);
    assert_eq!(read("other", "guard/live"), Value::Null);
}

#[test]
fn a_date_that_dates_a_referenced_document_is_not_a_dated_claim() {
    // #9886: a date inside a wiki link, a Markdown link destination or right before a quoted title is not the claim's own date.
    let b = brain("cycle-bulk-reference");
    let day = "2026-03-10T09:00:00.000Z";
    let facts = [
        "since 2026-01-05 it grew",
        "see [[notes/2026-01-05 standup]] for it",
        "see [doc](https://example.com/a(b)/2026-01-05.md) for it",
        "the 2026-01-05 \"Quarterly\" review",
        "the 2026-01-05\t『Quarterly』 review",
        "a [[link]] then 2026-01-05 plain text",
        "a [doc](https://example.com/x) then 2026-01-05 plain text",
    ];
    let rows: Vec<Value> = facts
        .iter()
        .enumerate()
        .map(|(i, fact)| json!({ "fact": fact, "entity_slug": format!("e/{i}"), "source": "s1", "valid_from": day }))
        .collect();
    insert(&b, "default", Value::Array(rows));
    let q = BulkDayQuery {
        ..args(
            json!({ "sourceIds": null, "rule": { "minFacts": 7.0, "minShare": 0.5, "minEntities": 3.0 } }),
        )
    };
    let days = b.find_bulk_fact_days(&q).unwrap();
    assert_eq!(days.len(), 1);
    assert_eq!(days[0]["dated_claims"], 3);
}

#[test]
fn a_consolidation_close_takes_the_successors_time_and_keeps_an_earlier_expiry() {
    use gbrain_store::facts::FactQuery;
    // GST-4049: valid_until becomes the earlier of the fact's own expiry and the successor's valid_from.
    let b = brain("cycle-close");
    let successor_at = "2026-03-04T05:06:07.000Z";
    let ids = insert(
        &b,
        "default",
        json!([
            { "fact": "successor", "entity_slug": "people/a", "valid_from": successor_at },
            { "fact": "open", "entity_slug": "people/a" },
            { "fact": "early", "entity_slug": "people/a", "valid_until": "2026-01-01T00:00:00.000Z" },
            { "fact": "late", "entity_slug": "people/a", "valid_until": "2027-01-01T00:00:00.000Z" },
        ]),
    );
    let (successor, open, early, late) = (ids[0], ids[1], ids[2], ids[3]);
    for id in [open, open, early, late] {
        b.set_consolidated_fact_valid_until(successor as i64, id as i64)
            .unwrap();
    }
    // A missing successor, a missing fact and a negative id close nothing.
    b.set_consolidated_fact_valid_until(9_999, successor as i64)
        .unwrap();
    b.set_consolidated_fact_valid_until(successor as i64, 9_999)
        .unwrap();
    b.set_consolidated_fact_valid_until(-1, successor as i64)
        .unwrap();
    let rows = b
        .list_facts_by_entity(&args::<FactQuery>(json!({
            "sourceId": "default", "entitySlug": "people/a", "activeOnly": false, "limit": 10,
        })))
        .unwrap();
    let until = |fact: &str| {
        rows.iter()
            .find(|r| r["fact"] == fact)
            .unwrap_or_else(|| panic!("{fact}"))["valid_until"]
            .clone()
    };
    assert_eq!(until("successor"), Value::Null);
    // The store prints microseconds.
    let stored = "2026-03-04T05:06:07.000000Z";
    assert_eq!(until("open"), json!(stored));
    assert_eq!(until("early"), json!("2026-01-01T00:00:00.000000Z"));
    assert_eq!(until("late"), json!(stored));
}
