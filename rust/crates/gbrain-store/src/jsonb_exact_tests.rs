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
        Exact::from_pg_text("[1.50, 100, 98765432109876543210, 1.00, 0.10]").unwrap();
    assert_eq!(
        array.pg_text(),
        "[1.50, 100, 98765432109876543210, 1.00, 0.10]"
    );
}

#[test]
fn a_number_spelled_as_serde_spells_an_f64_is_not_kept() {
    // A record stored without kept text holds serde's `4815162342.0` for an f64 whole number,
    // which a native write sends for an integer past 2^32. It reads back as the value prints.
    #[derive(Serialize, Deserialize)]
    struct Record {
        frontmatter: Exact<Map<String, Value>>,
    }
    let mut fm = Map::new();
    fm.insert("id".into(), json!(4815162342.0_f64));
    fm.insert("price".into(), json!(1.5));
    let bytes = serde_json::to_vec(&Record {
        frontmatter: fm.into(),
    })
    .unwrap();
    assert!(String::from_utf8_lossy(&bytes).contains("4815162342.0"));
    let back: Record = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(
        back.frontmatter.field_text("id").as_deref(),
        Some("4815162342")
    );
    assert_eq!(
        back.frontmatter.pg_text(),
        r#"{"id": 4815162342, "price": 1.5}"#
    );
    // The named limit: Postgres's own `1.0` prints as the value does, as before this module.
    let one = exact_map(r#"{"a": 1.0, "b": 1.50}"#);
    assert_eq!(one.pg_text(), r#"{"a": 1, "b": 1.50}"#);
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
    // The plain value prints 98765432109876540000, which jsonb `=` tells from the kept integer.
    assert_ne!(fm, Exact::from(plain.clone()));
    assert_ne!(fm, plain);
    assert_eq!(fm, fm.clone());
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

#[test]
fn an_adjacent_integer_replaces_the_kept_one_and_survives_a_reopen() {
    // 9007199254740993 and 9007199254740992 read as the same f64; the new integer must win.
    for set in [false, true] {
        let mut fm = exact_map(r#"{"n": 9007199254740993, "x": 1.50}"#);
        if set {
            fm.set("n".into(), json!(9007199254740992_u64));
        } else {
            fm.insert("n".into(), json!(9007199254740992_u64));
        }
        assert_eq!(fm.pg_text(), r#"{"n": 9007199254740992, "x": 1.50}"#);
        let back: Exact<Map<String, Value>> =
            serde_json::from_slice(&serde_json::to_vec(&fm).unwrap()).unwrap();
        assert_eq!(back["n"], json!(9007199254740992_u64));
        assert_eq!(back.pg_text(), r#"{"n": 9007199254740992, "x": 1.50}"#);
    }
}

#[test]
fn set_gives_the_key_the_new_digits_and_keeps_every_other_key() {
    let mut fm = exact_map(PG_TEXT);
    fm.set("price".into(), json!(1.5));
    assert_eq!(
        fm.pg_text(),
        r#"{"big": 98765432109876543210, "count": 100, "price": 1.5, "title": "x"}"#
    );
    let mut col: Exact<Value> = Exact::from_pg_text(PG_TEXT).unwrap();
    assert!(col.set_field("added".into(), json!(2)));
    assert_eq!(
        col.pg_text(),
        r#"{"big": 98765432109876543210, "added": 2, "count": 100, "price": 1.50, "title": "x"}"#
    );
    let mut array: Exact<Value> = Exact::from_pg_text("[1.50]").unwrap();
    assert!(!array.set_field("a".into(), json!(1)));
    assert_eq!(array.pg_text(), "[1.50]");
}

#[test]
fn a_kept_integer_survives_a_reopen_that_reads_serde_text_one_bit_off() {
    let text = r#"{"id": 29149138723805094000}"#;
    let fm = exact_map(text);
    assert_eq!(fm.pg_text(), text);
    let back: Exact<Map<String, Value>> =
        serde_json::from_slice(&serde_json::to_vec(&fm).unwrap()).unwrap();
    assert_eq!(back.pg_text(), text);
    assert_eq!(
        back.field_text("id").as_deref(),
        Some("29149138723805094000")
    );
}

#[test]
fn equality_counts_kept_digits_but_not_scale() {
    let a = exact_map(r#"{"id": 98765432109876543210, "p": 1.50}"#);
    let b = exact_map(r#"{"id": 98765432109876543211, "p": 1.50}"#);
    let c = exact_map(r#"{"id": 98765432109876543210, "p": 1.5}"#);
    assert_ne!(a, b);
    assert_eq!(a, c);
    assert_eq!(a, a.clone());
    let plain = exact_map(r#"{"p": 1.5}"#);
    assert_eq!(exact_map(r#"{"p": 1.50}"#), plain);
    assert_eq!(exact_map(r#"{"p": 1.50}"#), plain.clone().into_inner());
    assert_ne!(a, a.clone().into_inner());
}

#[test]
fn a_kept_scale_equals_the_integer_it_reads_as() {
    // jsonb `=`: `1.00 = 1`, though serde holds one as a float and the other as an integer.
    let scaled = exact_map(r#"{"n": 1.00, "big": 98765432109876543210}"#);
    let whole = exact_map(r#"{"n": 1, "big": 98765432109876543210}"#);
    assert_eq!(scaled, whole);
    let plain = exact_map(r#"{"n": 1}"#);
    assert_eq!(exact_map(r#"{"n": 1.00}"#), plain);
    assert_eq!(exact_map(r#"{"n": 1.00}"#), plain.into_inner());
    assert_ne!(
        scaled,
        exact_map(r#"{"n": 1, "big": 98765432109876543211}"#)
    );
}

/// Round 2: the Postgres text of a frontmatter with a nested reserved RawValue key and the
/// largest f64 prints the same digits as the value itself, so `with_text` keeps no text. A
/// reread that turns the nested object into its raw-value transport must not decide otherwise.
#[test]
fn part8_r2_nested_reserved_key_with_max_float_keeps_no_text() {
    let raw = format!(
        r#"{{"max": 17976931348623157{}, "data": {{"$serde_json::private::RawValue": "0"}}}}"#,
        "0".repeat(292)
    );
    let mut value = Map::new();
    let mut data = Map::new();
    data.insert(
        "$serde_json::private::RawValue".into(),
        Value::String("0".into()),
    );
    value.insert("data".into(), Value::Object(data));
    value.insert("max".into(), serde_json::json!(f64::MAX));
    let exact = Exact::with_text(crate::jsonb::order_map(value), &raw);
    assert!(exact.kept().is_none(), "kept {:?}", exact.kept());
}

/// Round 2 case-4 variant: the record the store writes for a frontmatter with a nested reserved
/// RawValue key and 1e21. serde spells the number "1e21" and Postgres 1000000000000000000000, so
/// `may_lose_digits` is true and `with_text` compares against `reread` on every build; the number
/// is serde's own spelling, so no digits need keeping. A reread that turns the nested object into
/// its raw-value transport must not make `with_text` keep text.
#[test]
fn part8_r2_nested_reserved_key_beside_serde_spelled_float_keeps_no_text() {
    let raw = r#"{"big":1e21,"data":{"$serde_json::private::RawValue":"0"}}"#;
    let mut value = Map::new();
    let mut data = Map::new();
    data.insert(
        "$serde_json::private::RawValue".into(),
        Value::String("0".into()),
    );
    value.insert("big".into(), serde_json::json!(1e21));
    value.insert("data".into(), Value::Object(data));
    let exact = Exact::with_text(crate::jsonb::order_map(value), raw);
    assert!(exact.kept().is_none(), "kept {:?}", exact.kept());
}

/// `kept()` is Some, and carries the reserved RawValue key as data, when a frontmatter beside the
/// key holds a number Postgres spells with digits serde would drop (`1.50`). The expected text
/// is `SELECT '<raw>'::jsonb::text` on PostgreSQL 16. Test only: the routing code is frozen.
#[test]
fn part8_reserved_key_beside_lost_digits_keeps_text_directly() {
    for (value, raw, pg) in [
        (
            json!({"data": {"$serde_json::private::RawValue": "0"}, "price": 1.5}),
            r#"{"data":{"$serde_json::private::RawValue":"0"},"price":1.50}"#,
            r#"{"data": {"$serde_json::private::RawValue": "0"}, "price": 1.50}"#,
        ),
        (
            json!({"$serde_json::private::RawValue": "0", "price": 1.5}),
            r#"{"$serde_json::private::RawValue":"0","price":1.50}"#,
            r#"{"price": 1.50, "$serde_json::private::RawValue": "0"}"#,
        ),
        (
            json!({"$serde_json::private::RawValue": {"price": 1.5}}),
            r#"{"$serde_json::private::RawValue":{"price":1.50}}"#,
            r#"{"$serde_json::private::RawValue": {"price": 1.50}}"#,
        ),
    ] {
        let Value::Object(map) = value else {
            unreachable!()
        };
        let exact = Exact::with_text(crate::jsonb::order_map(map), raw);
        let kept = exact.kept();
        assert!(kept.is_some(), "kept is None for {raw}");
        assert_eq!(
            kept.map(|k| k.text()).as_deref(),
            Some(pg),
            "kept text for {raw}"
        );
        assert_eq!(exact.pg_text(), pg, "pg_text for {raw}");
    }
}
