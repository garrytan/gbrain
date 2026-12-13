//! `listPurgeTombstoneMatches` inputs that Postgres refuses before it answers a claim.

use crate::facts::conversation_reads::TombstoneMatchArgs;
use serde_json::{Value, json};

fn read(value: Value) -> crate::error::Result<Vec<Value>> {
    let args: TombstoneMatchArgs = serde_json::from_value(value).unwrap();
    crate::test_support::store().list_purge_tombstone_matches(&args)
}

#[test]
fn a_valid_from_that_is_not_a_timestamp_is_refused_with_the_postgres_text() {
    let refusal = read(json!({
        "sourceId": "default",
        "slug": "conversations/a",
        "claims": {
            "facts": ["one", "two"],
            "visibilities": ["private", "private"],
            "entitySlugs": [null, null],
            "sources": ["mcp", "mcp"],
            "validFroms": [null, "not a timestamp"]
        }
    }))
    .unwrap_err();
    assert_eq!(refusal.code, "invalid_datetime_format");
    assert_eq!(
        refusal.message,
        "invalid input syntax for type timestamp with time zone: \"not a timestamp\""
    );
}

#[test]
fn a_nul_byte_in_the_source_or_the_page_slug_is_refused_even_with_no_claims() {
    for (source, slug) in [
        ("de\0fault", "conversations/a"),
        ("default", "conversations/\0a"),
    ] {
        let refusal = read(json!({ "sourceId": source, "slug": slug, "claims": {} })).unwrap_err();
        assert_eq!(refusal.code, "invalid_byte_sequence");
    }
}

#[test]
fn no_claims_answer_no_rows() {
    let rows = read(json!({ "sourceId": "default", "slug": "conversations/a", "claims": {} }));
    assert_eq!(rows.unwrap(), Vec::<Value>::new());
}

#[test]
fn a_position_past_a_shorter_array_reads_as_null_and_matches_nothing_on_an_empty_page() {
    // Position 2 reads a NULL claim and a NULL source, so the outcome-row test is NULL and
    // drops it, as Postgres does; position 1 has a known claim and stays.
    let rows = read(json!({
        "sourceId": "default",
        "slug": "conversations/a",
        "claims": { "facts": ["one", null], "visibilities": ["private"], "validFroms": [null] }
    }))
    .unwrap();
    assert_eq!(
        rows,
        vec![json!({ "ord": 1, "is_purged": false, "is_superseded": false })]
    );
}

#[test]
fn a_nul_byte_in_any_claim_element_is_refused_even_with_no_rows() {
    for claims in [
        json!({ "facts": ["o\0ne"], "visibilities": ["private"] }),
        json!({ "facts": ["one"], "visibilities": ["pri\0vate"] }),
        json!({ "facts": ["one"], "visibilities": ["private"], "entitySlugs": ["people/\0a"] }),
        json!({ "facts": ["one"], "visibilities": ["private"], "sources": ["cli\0"] }),
        json!({ "facts": ["one"], "visibilities": ["private"], "validFroms": ["\0not a time"] }),
    ] {
        let refusal =
            read(json!({ "sourceId": "default", "slug": "conversations/a", "claims": claims }))
                .unwrap_err();
        assert_eq!(refusal.code, "invalid_byte_sequence");
    }
}
