//! A connector's facts (`facts/connector_retirement.rs`): the counts, the groups, the owned-row read and
//! the expiry that connector fact retirement and the Apple Contacts remove path use.

mod memory_env;

use gbrain_store::facts::InsertFactsArgs;
use gbrain_store::sources::SourceInput;
use memory_env::{Brain, brain};
use serde_json::{Value, json};

fn source(b: &Brain, id: &str) {
    let input: SourceInput =
        serde_json::from_value(json!({ "id": id, "name": id, "config": {} })).unwrap();
    b.upsert_source(&input).unwrap();
}

/// A fact written through `insertFacts`: it names a page and a row.
fn fact(b: &Brain, source_id: &str, slug: &str, row: u32, fact_source: &str) -> u64 {
    let args: InsertFactsArgs = serde_json::from_value(json!({
        "rows": [{ "fact": format!("{slug}-{row}"), "source": fact_source, "source_markdown_slug": slug, "row_num": row }],
        "sourceId": source_id,
    }))
    .unwrap();
    b.insert_facts(&args).unwrap()["ids"][0].as_u64().unwrap()
}

#[test]
fn counts_and_groups_cover_the_unexpired_facts_of_one_connector_by_source_and_page() {
    let b = brain("connector-counts");
    source(&b, "zeta");
    source(&b, "alpha");
    let tag = "apple-contacts:alpha";
    let a2 = fact(&b, "alpha", "people/b", 2, tag);
    let a1 = fact(&b, "alpha", "people/b", 1, tag);
    let a3 = fact(&b, "alpha", "people/a", 1, tag);
    let z = fact(&b, "zeta", "people/a", 1, tag);
    fact(&b, "alpha", "people/c", 1, "chat");
    let expired = fact(&b, "alpha", "people/d", 1, tag);
    assert_eq!(
        b.expire_connector_facts("alpha", &[expired as i64], tag)
            .unwrap(),
        [expired]
    );
    assert_eq!(
        b.read_connector_fact_counts(tag).unwrap(),
        json!({ "active": 4, "stuck": 0 })
    );
    let groups = b.list_connector_fact_groups(tag).unwrap();
    assert_eq!(
        groups,
        [
            json!({ "source_id": "alpha", "slug": "people/a", "ids": [a3] }),
            json!({ "source_id": "alpha", "slug": "people/b", "ids": [a2.min(a1), a2.max(a1)] }),
            json!({ "source_id": "zeta", "slug": "people/a", "ids": [z] }),
        ]
    );
    // An archived source's facts are stuck.
    b.archive_source("zeta", 24).unwrap();
    assert_eq!(
        b.read_connector_fact_counts(tag).unwrap(),
        json!({ "active": 4, "stuck": 1 })
    );
    assert_eq!(
        b.read_connector_fact_counts("apple-contacts:none").unwrap(),
        json!({ "active": 0, "stuck": 0 })
    );
}

#[test]
fn owned_facts_and_their_expiry_stay_inside_the_source_connector_and_page() {
    let b = brain("connector-owned");
    source(&b, "alpha");
    source(&b, "bravo");
    let tag = "apple-contacts:alpha";
    let mine = fact(&b, "alpha", "people/a", 1, tag) as i64;
    let other_page = fact(&b, "alpha", "people/b", 1, tag) as i64;
    let other_source = fact(&b, "bravo", "people/a", 1, tag) as i64;
    let other_tag = fact(&b, "alpha", "people/a", 2, "chat") as i64;
    let owned = b
        .list_owned_connector_facts(
            "alpha",
            &[mine, other_page, other_source, other_tag, -1, 9_999],
            tag,
            "people/a",
        )
        .unwrap();
    assert_eq!(owned.len(), 1);
    assert_eq!(owned[0]["id"], json!(mine));
    assert_eq!(owned[0]["source"], json!(tag));
    assert_eq!(owned[0]["source_markdown_slug"], json!("people/a"));
    assert_eq!(owned[0]["expired_at"], Value::Null);
    let changed = b
        .expire_connector_facts("alpha", &[mine, other_source, other_tag, -1, mine], tag)
        .unwrap();
    assert_eq!(changed, [mine as u64]);
    // Expired once: a second call changes nothing, and the fact is no longer owned.
    assert!(
        b.expire_connector_facts("alpha", &[mine], tag)
            .unwrap()
            .is_empty()
    );
    assert!(
        b.list_owned_connector_facts("alpha", &[mine], tag, "people/a")
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        b.read_connector_fact_counts(tag).unwrap(),
        json!({ "active": 2, "stuck": 0 })
    );
}
