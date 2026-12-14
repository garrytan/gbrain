//! Vector search: `searchVector` and `searchTakesVector` through the public store API, matched to
//! the PGLite engine: what a brain without vectors answers, what every brain refuses, and a ranking
//! over vectors written by the chunk write. The filter, guard and cache cases live in the module's
//! unit tests (`src/vectors.rs`).

mod common;

use common::TempDir;
use gbrain_store::chunks::{ChunkInput, UpsertChunksOptions};
use gbrain_store::error::INVALID_ARGUMENT;
use gbrain_store::pages::{PageInput, PutPageOptions};
use gbrain_store::vectors::{TakesVectorOptions, VectorSearchOptions};
use gbrain_store::{OpenOptions, Store};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

fn open(dir: &TempDir) -> Store {
    Store::open_dir(dir.path(), OpenOptions::default()).unwrap()
}

fn de<T: DeserializeOwned>(v: Value) -> T {
    serde_json::from_value(v).unwrap()
}

fn refusal(store: &Store, query: &[f64], options: Value) -> (String, String) {
    let e = store
        .search_vector(query, &de::<VectorSearchOptions>(options))
        .unwrap_err();
    (e.code.to_string(), e.message)
}

fn invalid(message: &str) -> (String, String) {
    (INVALID_ARGUMENT.to_string(), message.to_string())
}

#[test]
fn a_brain_without_vectors_finds_nothing() {
    let dir = TempDir::new("vectors-empty");
    let store = open(&dir);
    let none = VectorSearchOptions::default();
    assert!(store.search_vector(&[0.5, 0.5], &none).unwrap().is_empty());
    assert!(
        store
            .search_takes_vector(&[0.5, 0.5], &TakesVectorOptions::default())
            .unwrap()
            .is_empty()
    );

    // A sealed page whose chunks carry no vector is not a candidate.
    let input: PageInput = de(json!({"type": "note", "title": "A", "compiled_truth": "body"}));
    store
        .put_page("a", &input, &PutPageOptions::default())
        .unwrap();
    let chunks = vec![ChunkInput {
        chunk_index: 0,
        chunk_text: "body".into(),
        ..ChunkInput::default()
    }];
    let seal: UpsertChunksOptions = de(json!({"seal": true}));
    store.upsert_chunks("a", &chunks, &seal).unwrap();
    assert!(store.search_vector(&[0.5, 0.5], &none).unwrap().is_empty());
    // With no stored vector there is no dimension to disagree with.
    assert!(
        store
            .search_vector(&[0.1; 8], &de(json!({"model": "any:model"})))
            .unwrap()
            .is_empty()
    );
}

#[test]
fn a_query_pglite_cannot_parse_is_refused_on_any_brain() {
    let dir = TempDir::new("vectors-refusals");
    let store = open(&dir);
    assert_eq!(
        refusal(&store, &[], json!({})),
        invalid("vector must have at least 1 dimension")
    );
    assert_eq!(
        refusal(&store, &[1.0, f64::NAN], json!({})),
        invalid("NaN not allowed in vector")
    );
    assert_eq!(
        refusal(&store, &[f64::INFINITY], json!({})),
        invalid("infinite value not allowed in vector")
    );
    assert_eq!(
        refusal(&store, &[1.0], json!({"offset": 1.5})),
        invalid("invalid input syntax for type integer: \"101.5\"")
    );
    assert_eq!(
        refusal(&store, &[1.0], json!({"offset": -1})),
        invalid("OFFSET must not be negative")
    );
    let takes = store
        .search_takes_vector(&[], &TakesVectorOptions::default())
        .unwrap_err();
    assert_eq!(
        (takes.code.to_string(), takes.message),
        invalid("vector must have at least 1 dimension")
    );
}

/// What PGLite and Postgres 17 raise for an offset, captured by calling `searchVector` on both with a valid
/// query, limit 20, on an empty and on a one-page store (the refusals are the same on both stores and on both
/// engines; only the error class name differs). The statement is `LIMIT offset + max(limit * 5, 100) OFFSET offset`.
/// An unscoped search with no type or date filter takes the index-walk form, which first sets
/// `hnsw.max_scan_tuples` to `max(2000, 2 * window)` as an int4 and then binds the window as `::int` and the
/// offset as bigint text. A type filter or the legacy guard takes the joined form, where both bind as bigint.
fn offset_refusal(options: Value) -> Option<(String, String)> {
    let dir = TempDir::new("vectors-offset");
    let store = open(&dir);
    store
        .search_vector(&[1.0], &de::<VectorSearchOptions>(options))
        .err()
        .map(|e| (e.code.to_string(), e.message))
}

fn walk(offset: Value) -> Option<(String, String)> {
    offset_refusal(json!({"limit": 20, "offset": offset}))
}

fn joined(offset: Value) -> Option<(String, String)> {
    offset_refusal(json!({"limit": 20, "offset": offset, "type": "note"}))
}

fn refused(message: &str) -> Option<(String, String)> {
    Some(invalid(message))
}

fn hnsw(value: &str) -> Option<(String, String)> {
    refused(&format!(
        "invalid value for parameter \"hnsw.max_scan_tuples\": \"{value}\""
    ))
}

#[test]
fn a_query_value_past_float4_is_refused_with_the_text_javascript_prints() {
    // Captured from PGLite and Postgres 17 with a plain number[] query (a Float32Array turns an oversized value into
    // an infinity first): pgvector names the value by the text JavaScript gives the number.
    let dir = TempDir::new("vectors-query-range");
    let store = open(&dir);
    let message = |value: f64| {
        store
            .search_vector(
                &[0.5, value],
                &de::<VectorSearchOptions>(json!({"limit": 5})),
            )
            .unwrap_err()
            .message
    };
    assert_eq!(message(1e39), "\"1e+39\" is out of range for type vector");
    assert_eq!(message(-1e39), "\"-1e+39\" is out of range for type vector");
    assert_eq!(
        message(3.5e38),
        "\"3.5e+38\" is out of range for type vector"
    );
    assert_eq!(
        message(3.4028236e38),
        "\"3.4028236e+38\" is out of range for type vector"
    );
    assert_eq!(message(1e300), "\"1e+300\" is out of range for type vector");
}

#[test]
fn an_offset_the_index_walk_statement_cannot_hold_is_refused_not_saturated() {
    // Up to the largest window whose doubled value is an int4, the search runs.
    assert_eq!(walk(json!(0)), None);
    assert_eq!(walk(json!(1_073_741_723u64)), None);
    // Past it Postgres refuses the setting it would write, naming the text JavaScript prints for it.
    assert_eq!(walk(json!(1_073_741_724u64)), hnsw("2147483648"));
    assert_eq!(walk(json!(2_147_483_647u64)), hnsw("4294967494"));
    assert_eq!(
        walk(json!(9_007_199_254_740_992u64)),
        hnsw("18014398509482184")
    );
    assert_eq!(
        walk(json!(9_223_372_036_854_775_807u64)),
        hnsw("18446744073709552000")
    );
    assert_eq!(walk(json!(1e19)), hnsw("20000000000000000000"));
    assert_eq!(walk(json!(1e21)), hnsw("2e+21"));
    assert_eq!(walk(json!(2813227656015.5312)), hnsw("5626455312231.0625"));
    assert_eq!(walk(json!("Infinity")), hnsw("Infinity"));
    // A window that is not a whole number is refused as an int4 first when it is in range.
    assert_eq!(walk(json!(1_073_741_723.75)), hnsw("2147483647.5"));
    assert_eq!(
        walk(json!(1_073_741_723.5)),
        refused("invalid input syntax for type integer: \"1073741823.5\"")
    );
    assert_eq!(
        walk(json!(1.5)),
        refused("invalid input syntax for type integer: \"101.5\"")
    );
    assert_eq!(
        walk(json!("-Infinity")),
        refused("invalid input syntax for type integer: \"-Infinity\"")
    );
    assert_eq!(
        walk(json!(-1e21)),
        refused("invalid input syntax for type integer: \"-1e+21\"")
    );
    // A negative window: out of int4 as a value, then as the doubled `LIMIT $n::int * 2`, then negative.
    assert_eq!(
        walk(json!(-1e10)),
        refused("value \"-9999999900\" is out of range for type integer")
    );
    assert_eq!(walk(json!(-1.5e9)), refused("integer out of range"));
    assert_eq!(walk(json!(-1000)), refused("LIMIT must not be negative"));
    assert_eq!(walk(json!(-1)), refused("OFFSET must not be negative"));
}

#[test]
fn a_fractional_window_whose_whole_part_is_past_int4_is_refused_as_out_of_range() {
    // Captured from PGLite and Postgres 17 (unscoped, limit 20). Postgres reads an integer's digits until the value
    // overflows and only then looks at trailing text, so a fraction is `out of range` when its whole part does not
    // fit the type and `invalid input syntax` when it does. The window is the offset plus 100.
    assert_eq!(
        walk(json!(-2147484100.125)),
        refused("value \"-2147484000.125\" is out of range for type integer")
    );
    assert_eq!(
        walk(json!(-3000000000.25)),
        refused("value \"-2999999900.25\" is out of range for type integer")
    );
    assert_eq!(
        walk(json!(-50000000000.5)),
        refused("value \"-49999999900.5\" is out of range for type integer")
    );
    // The whole part -2147483648 still fits an int4, so the fraction is what Postgres refuses.
    assert_eq!(
        walk(json!(-2147483748.5)),
        refused("invalid input syntax for type integer: \"-2147483648.5\"")
    );
    assert_eq!(
        walk(json!(-2147483747.5)),
        refused("invalid input syntax for type integer: \"-2147483647.5\"")
    );
    // Postgres stops reading digits only when the value overflows before a digit is added, which a whole part of
    // -2147483649 does not (the 9 digits before the last are still in range). It then reads the fraction and refuses it
    // as syntax; the final check against the type's minimum comes after, so the same whole part with no fraction is the
    // one that is out of range.
    assert_eq!(
        walk(json!(-2147483749.5)),
        refused("invalid input syntax for type integer: \"-2147483649.5\"")
    );
    assert_eq!(
        walk(json!(-2147483749_i64)),
        refused("value \"-2147483649\" is out of range for type integer")
    );
    assert_eq!(
        walk(json!(-2147483750.5)),
        refused("value \"-2147483650.5\" is out of range for type integer")
    );
    // The bigint statement holds those whole parts and refuses the fraction.
    assert_eq!(
        joined(json!(-2147484100.125)),
        refused("invalid input syntax for type bigint: \"-2147484000.125\"")
    );
}

#[test]
fn an_offset_whose_fraction_vanishes_in_the_window_is_refused_as_bigint_text() {
    // 100 + EPSILON is exactly 100 in a double, so the window is a whole number; the offset itself is bound as
    // bigint text, `2.220446049250313e-16`, which Postgres refuses.
    let epsilon = "invalid input syntax for type bigint: \"2.220446049250313e-16\"";
    assert_eq!(walk(json!(f64::EPSILON)), refused(epsilon));
    assert_eq!(joined(json!(f64::EPSILON)), refused(epsilon));
    assert_eq!(
        walk(json!(-1e-17)),
        refused("invalid input syntax for type bigint: \"-1e-17\"")
    );
    assert_eq!(
        walk(json!(5e-324)),
        refused("invalid input syntax for type bigint: \"5e-324\"")
    );
}

#[test]
fn an_offset_the_bigint_statement_cannot_hold_is_refused_but_a_large_one_is_not() {
    // The joined statement binds both numbers as bigint: no int4 cap, so these run and skip every row.
    assert_eq!(joined(json!(2_147_483_648u64)), None);
    assert_eq!(joined(json!(9_007_199_254_740_992u64)), None);
    assert_eq!(joined(json!(9_223_372_036_854_774_784u64)), None);
    // Past int8, or spelled with an exponent, the text is refused.
    assert_eq!(
        joined(json!(9_223_372_036_854_775_807u64)),
        refused("value \"9223372036854776000\" is out of range for type bigint")
    );
    assert_eq!(
        joined(json!(1e19)),
        refused("value \"10000000000000000000\" is out of range for type bigint")
    );
    assert_eq!(
        joined(json!(1e21)),
        refused("invalid input syntax for type bigint: \"1e+21\"")
    );
    assert_eq!(
        joined(json!(-1e21)),
        refused("invalid input syntax for type bigint: \"-1e+21\"")
    );
    assert_eq!(
        joined(json!(-9.3e18)),
        refused("value \"-9300000000000000000\" is out of range for type bigint")
    );
    assert_eq!(joined(json!(-9e18)), refused("LIMIT must not be negative"));
    assert_eq!(
        joined(json!(1.5)),
        refused("invalid input syntax for type bigint: \"101.5\"")
    );
    assert_eq!(
        joined(json!(1_073_741_723.5)),
        refused("invalid input syntax for type bigint: \"1073741823.5\"")
    );
    assert_eq!(
        joined(json!("Infinity")),
        refused("invalid input syntax for type bigint: \"Infinity\"")
    );
    assert_eq!(
        joined(json!("-Infinity")),
        refused("invalid input syntax for type bigint: \"-Infinity\"")
    );
    assert_eq!(joined(json!(-1)), refused("OFFSET must not be negative"));
}

#[test]
fn an_empty_where_takes_the_bigint_statement_like_any_other_where() {
    // The SQL builder reads any `opts.where` as a narrowing, an empty object included, so 2^31 is held, not refused.
    assert_eq!(
        offset_refusal(json!({"limit": 20, "offset": 2147483648_u64, "where_given": true})),
        None
    );
    assert!(
        offset_refusal(json!({"limit": 20, "offset": 2147483648_u64})).is_some(),
        "the index walk refuses it"
    );
}

#[test]
fn a_column_with_no_hnsw_index_takes_the_bigint_statement() {
    assert_eq!(
        offset_refusal(json!({"limit": 20, "offset": 2147483648_u64, "unindexed_column": true})),
        None
    );
}

#[test]
fn the_legacy_guard_takes_the_bigint_statement_and_a_source_scope_the_index_walk() {
    let text = "invalid input syntax for type bigint: \"1e+21\"";
    assert_eq!(
        offset_refusal(json!({"limit": 20, "offset": 1e21, "vector_legacy_guard": true})),
        refused(text)
    );
    // A scoped search walks the index in the SQL engines too, or runs a plain pool statement when the scope's share of
    // the pages is large or tiny against a big table. At 1e21 the walk refuses in every state the SQL engines were
    // captured in, with a setting that is the offset times the scope's overfetch (2e+21 for all pages up to 5e+22 for a
    // tiny scope). The store weighs no share, so it gives the least: it never answers an empty page there. The adapter
    // refuses a scoped search whose offset plus window passes 42,949,672 before the store is asked (test/engine-parity/search.test.ts).
    assert_eq!(
        offset_refusal(json!({"limit": 20, "offset": 1e21, "source_ids": ["default"]})),
        refused("invalid value for parameter \"hnsw.max_scan_tuples\": \"2e+21\"")
    );
    // A scope with a type filter takes the joined statement, as an unscoped one does.
    assert_eq!(
        offset_refusal(
            json!({"limit": 20, "offset": 1e21, "source_ids": ["default"], "type": "note"})
        ),
        refused(text)
    );
    // The statement follows the column descriptor, never the query's length: a query wider than an HNSW index holds
    // still takes the walk, so a fraction is refused as an integer, not as a bigint.
    let wide = vec![1.0; 2001];
    let dir = TempDir::new("vectors-offset-wide");
    let store = open(&dir);
    let err = store
        .search_vector(
            &wide,
            &de::<VectorSearchOptions>(json!({"limit": 20, "offset": 1.5})),
        )
        .unwrap_err();
    assert_eq!(
        (err.code.to_string(), err.message),
        invalid("invalid input syntax for type integer: \"101.5\"")
    );
}

#[test]
fn chunk_vectors_written_by_the_chunk_write_rank_by_cosine() {
    let dir = TempDir::new("vectors-rank");
    let store = open(&dir);
    store.set_config("embedding_dimensions", "3").unwrap();
    for (slug, vector) in [
        ("near", [1.0, 0.0, 0.0]),
        ("far", [-1.0, 0.0, 0.0]),
        ("mid", [1.0, 1.0, 0.0]),
    ] {
        let input: PageInput = de(json!({"type": "note", "title": slug, "compiled_truth": slug}));
        store
            .put_page(slug, &input, &PutPageOptions::default())
            .unwrap();
        let chunk: ChunkInput = de(json!({
            "chunk_index": 0, "chunk_text": slug, "embedding": vector, "model": "test:model",
        }));
        let seal: UpsertChunksOptions = de(json!({"seal": true}));
        store.upsert_chunks(slug, &[chunk], &seal).unwrap();
    }
    let rows = store
        .search_vector(&[1.0, 0.0, 0.0], &de(json!({"model": "test:model"})))
        .unwrap();
    let got: Vec<(String, f64)> = rows
        .iter()
        .map(|r| {
            (
                r["slug"].as_str().unwrap().to_string(),
                r["score"].as_f64().unwrap(),
            )
        })
        .collect();
    assert_eq!(got.len(), 3);
    assert_eq!(got[0], ("near".to_string(), 1.0));
    assert_eq!(got[1].0, "mid");
    assert!((got[1].1 - std::f64::consts::FRAC_1_SQRT_2).abs() < 1e-6);
    assert_eq!(got[2], ("far".to_string(), -1.0));
    // Another model's vectors are not candidates.
    assert!(
        store
            .search_vector(&[1.0, 0.0, 0.0], &de(json!({"model": "other:model"})))
            .unwrap()
            .is_empty()
    );
}
