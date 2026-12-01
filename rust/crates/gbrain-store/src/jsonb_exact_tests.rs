use super::*;
use serde_json::json;

/// `SELECT '{"price":1.50,"count":1e2,"big":98765432109876543210,"title":"x"}'::jsonb::text` on
/// PostgreSQL 16.
const PG_TEXT: &str = r#"{"big": 98765432109876543210, "count": 100, "price": 1.50, "title": "x"}"#;

fn exact_map(text: &str) -> Exact<Map<String, Value>> {
    Exact::from_pg_text(text).unwrap()
}

#[test]
fn postgres_text_with_lost_digits_is_kept_and_printed() {
    let fm = exact_map(PG_TEXT);
    assert_eq!(fm.pg_text(), PG_TEXT);
    // The value is serde_json's, as before: 1.5 and the nearest f64.
    assert_eq!(fm["price"], json!(1.5));
    assert_eq!(fm["count"], json!(100));
    assert_eq!(
        fm.render(),
        r#"{"big": 98765432109876540000, "count": 100, "price": 1.5, "title": "x"}"#
    );

    let array: Exact<Value> =
        Exact::from_pg_text("[1.50, 100, 98765432109876543210, 1.0, 0.0]").unwrap();
    assert_eq!(
        array.pg_text(),
        "[1.50, 100, 98765432109876543210, 1.0, 0.0]"
    );
}

#[test]
fn a_value_that_loses_nothing_keeps_no_text_and_stores_as_before() {
    for text in [
        r#"{"a": 1, "b": "1.50", "c": [-5, 0.1, 1.5, 1e-7], "d": {"e": null, "f": true}}"#,
        r#"{"bb": 2, "a": "say \"1.50\" \\"}"#,
        "{}",
    ] {
        let fm = exact_map(text);
        let value: Map<String, Value> = serde_json::from_str(text).unwrap();
        let value = crate::jsonb::order_map(value);
        assert!(fm.text.is_none(), "{text}");
        assert_eq!(
            serde_json::to_string(&fm).unwrap(),
            serde_json::to_string(&value).unwrap()
        );
        assert_eq!(
            fm.pg_text(),
            crate::cli_reads::pg_text::jsonb_map_text(&value)
        );
    }
}

#[test]
fn a_stored_record_keeps_the_digits_across_a_reopen() {
    #[derive(Serialize, Deserialize)]
    struct Record {
        id: u64,
        frontmatter: Exact<Map<String, Value>>,
    }
    let bytes = serde_json::to_vec(&Record {
        id: 7,
        frontmatter: exact_map(PG_TEXT),
    })
    .unwrap();
    assert_eq!(
        String::from_utf8(bytes.clone()).unwrap(),
        format!(r#"{{"id":7,"frontmatter":{PG_TEXT}}}"#)
    );
    let back: Record = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(back.frontmatter.pg_text(), PG_TEXT);
    // An older reader of the record parses the same bytes as a plain map.
    let old: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(old["frontmatter"]["price"], json!(1.5));
}

#[test]
fn a_change_in_place_keeps_the_digits_of_every_number_it_did_not_touch() {
    let mut fm = exact_map(PG_TEXT);
    fm.insert("added".into(), json!(2));
    fm.remove("title");
    assert_eq!(
        fm.pg_text(),
        r#"{"big": 98765432109876543210, "added": 2, "count": 100, "price": 1.50}"#
    );
    fm.insert("price".into(), json!(2.5));
    assert_eq!(fm.field_text("price").as_deref(), Some("2.5"));
    assert_eq!(
        fm.field_text("big").as_deref(),
        Some("98765432109876543210")
    );
    fm.remove("big");
    fm.insert("price".into(), json!(1.5));
    // The same number at the same place keeps Postgres's digits: jsonb holds 1.50 = 1.5.
    assert_eq!(fm.pg_text(), r#"{"added": 2, "count": 100, "price": 1.50}"#);
}

#[test]
fn field_text_is_the_arrow_text_with_postgres_digits() {
    let fm = exact_map(PG_TEXT);
    assert_eq!(fm.field_text("price").as_deref(), Some("1.50"));
    assert_eq!(
        fm.field_text("big").as_deref(),
        Some("98765432109876543210")
    );
    assert_eq!(fm.field_text("count").as_deref(), Some("100"));
    assert_eq!(fm.field_text("title").as_deref(), Some("x"));
    assert_eq!(fm.field_text("missing"), None);
    let plain = exact_map(r#"{"n": null, "o": {"bb": 1, "a": 2}}"#);
    assert_eq!(plain.field_text("n"), None);
    assert_eq!(
        plain.field_text("o").as_deref(),
        Some(r#"{"a": 2, "bb": 1}"#)
    );
}

#[test]
fn the_scan_flags_only_numbers_outside_strings_that_print_other_digits() {
    for (text, lossy) in [
        ("1.50", true),
        ("1e2", true),
        ("1.0", true),
        ("98765432109876543210", true),
        ("100", false),
        ("-5", false),
        ("1.5", false),
        (r#"{"a": "1.50"}"#, false),
        (r#"{"a\"1.50": 1}"#, false),
        (r#"["\\", 1.50]"#, true),
    ] {
        assert_eq!(may_lose_digits(text), lossy, "{text}");
    }
}

#[test]
fn equality_is_by_value_and_a_new_value_keeps_no_text() {
    let fm = exact_map(PG_TEXT);
    let plain: Map<String, Value> = fm.clone().into_inner();
    assert_eq!(fm, Exact::from(plain.clone()));
    assert_eq!(fm, plain);
    let fresh = Exact::from(plain);
    assert!(fresh.text.is_none());
    assert_eq!(fresh.pg_text(), fm.render());
    let object = Exact::<Value>::from_pg_text(PG_TEXT)
        .unwrap()
        .into_object()
        .unwrap();
    assert_eq!(object.pg_text(), PG_TEXT);
    assert!(
        Exact::<Value>::from_pg_text("[1.50]")
            .unwrap()
            .into_object()
            .is_none()
    );
}
