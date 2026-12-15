//! jsonb key order. Postgres keeps a jsonb object's keys shorter first, then by bytes, at every
//! depth (the last of duplicate keys wins, which a parsed `Map` already did), and every read gives
//! them in that order. The store keeps JSON as written, so each stored record field that holds a
//! jsonb column decodes through one of the `de_*` helpers here, and a Rust brain answers with the
//! bytes Postgres would: CLI and MCP JSON stay byte-exact.
//!
//! Answers built from a record still in memory (a write's answer, before any re-read) order the
//! jsonb fields they emit with `order` / `order_map`.
//!
//! A take's `write_origin` is ordered by `RowTrust` (trust/row_trust.rs) when it is read.

pub(crate) mod plain;

use std::cmp::Ordering;

use serde::{Deserialize, Deserializer};
use serde_json::{Map, Value};

/// jsonb's key comparison: shorter keys first, then by bytes.
pub(crate) fn key_cmp(a: &str, b: &str) -> Ordering {
    a.len()
        .cmp(&b.len())
        .then_with(|| a.as_bytes().cmp(b.as_bytes()))
}

/// The object's entries in jsonb key order, borrowed.
pub(crate) fn sorted_entries(map: &Map<String, Value>) -> Vec<(&String, &Value)> {
    let mut entries: Vec<(&String, &Value)> = map.iter().collect();
    entries.sort_by(|a, b| key_cmp(a.0, b.0));
    entries
}

/// The object with its keys in jsonb order, at every depth.
pub(crate) fn order_map(map: Map<String, Value>) -> Map<String, Value> {
    let mut entries: Vec<(String, Value)> = map.into_iter().collect();
    entries.sort_by(|a, b| key_cmp(&a.0, &b.0));
    entries.into_iter().map(|(k, v)| (k, order(v))).collect()
}

/// The value with every object's keys in jsonb order, at every depth.
pub(crate) fn order(value: Value) -> Value {
    match value {
        Value::Object(map) => Value::Object(order_map(map)),
        Value::Array(items) => Value::Array(items.into_iter().map(order).collect()),
        other => other,
    }
}

/// A copy of the value with every object's keys in jsonb order, at every depth.
pub(crate) fn ordered(value: &Value) -> Value {
    order(value.clone())
}

/// `deserialize_with` for a `Value` jsonb field.
pub(crate) fn de_value<'de, D: Deserializer<'de>>(d: D) -> Result<Value, D::Error> {
    Value::deserialize(d).map(order)
}

/// `deserialize_with` for an `Option<Value>` jsonb field (pair it with `#[serde(default)]`).
pub(crate) fn de_opt_value<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Value>, D::Error> {
    Option::<Value>::deserialize(d).map(|v| v.map(order))
}

/// `deserialize_with` for a `Map` jsonb field (an object column such as `frontmatter`).
pub(crate) fn de_map<'de, D: Deserializer<'de>>(d: D) -> Result<Map<String, Value>, D::Error> {
    Map::<String, Value>::deserialize(d).map(order_map)
}

/// A jsonb value as PostgreSQL's `->>` returns it: a string as is, JSON null as SQL NULL,
/// and anything else as its jsonb text. Core, so every domain reads frontmatter the same way.
pub(crate) fn arrow_text(value: &Value) -> Option<String> {
    match value {
        Value::Null => None,
        Value::String(s) => Some(s.clone()),
        other => Some(jsonb_text(other)),
    }
}

/// The jsonb output form: `", "` and `": "` separators, object keys shorter first, then by bytes.
fn jsonb_text(value: &Value) -> String {
    match value {
        Value::Array(items) => {
            format!(
                "[{}]",
                items.iter().map(jsonb_text).collect::<Vec<_>>().join(", ")
            )
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_by(|a, b| {
                a.len()
                    .cmp(&b.len())
                    .then_with(|| a.as_bytes().cmp(b.as_bytes()))
            });
            let fields = keys
                .iter()
                .map(|k| format!("{}: {}", Value::String((*k).clone()), jsonb_text(&map[*k])));
            format!("{{{}}}", fields.collect::<Vec<_>>().join(", "))
        }
        other => other.to_string(),
    }
}

/// jsonb's text form: keys ordered by (length, bytes), `", "` and `": "` separators, numbers in
/// plain decimal notation, strings escaped as JSON.
pub(crate) fn pg_jsonb_text(value: &Value) -> String {
    let mut out = String::new();
    write_jsonb(value, &mut out);
    out
}

fn write_jsonb(value: &Value, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => out.push_str(&number_text(n)),
        Value::String(s) => out.push_str(&Value::String(s.clone()).to_string()),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push_str(", ");
                }
                write_jsonb(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => write_jsonb_map(map, out),
    }
}

/// [`pg_jsonb_text`] of an object column, without wrapping it in a `Value`.
pub(crate) fn jsonb_map_text(map: &Map<String, Value>) -> String {
    let mut out = String::new();
    write_jsonb_map(map, &mut out);
    out
}

fn write_jsonb_map(map: &Map<String, Value>, out: &mut String) {
    out.push('{');
    for (i, (key, item)) in sorted_entries(map).into_iter().enumerate() {
        if i > 0 {
            out.push_str(", ");
        }
        out.push_str(&Value::String(key.clone()).to_string());
        out.push_str(": ");
        write_jsonb(item, out);
    }
    out.push('}');
}

/// jsonb's text of a number held as `f64` (or a whole number): what Postgres prints for the value.
pub(crate) fn number_text(n: &serde_json::Number) -> String {
    if let Some(i) = n.as_i64() {
        return i.to_string();
    }
    if let Some(u) = n.as_u64() {
        return u.to_string();
    }
    // Shortest round-trip digits in plain notation, as numeric prints the JSON number text.
    let f = n.as_f64().unwrap_or(0.0);
    if f == 0.0 {
        "0".to_string()
    } else {
        even_tie(f, format!("{f}"))
    }
}

/// `shortest` (Rust's shortest round-trip digits of `f`), with JavaScript's choice where two texts
/// of that length are equally near `f`. Rust rounds that tie up; ECMAScript `Number::toString`
/// takes the even last digit, and a JavaScript caller's number reaches Postgres as that text
/// (`100000000000000.12`, not `.13`: the double is `100000000000000.125` exactly).
fn even_tie(f: f64, shortest: String) -> String {
    let Some((_, fraction)) = shortest.split_once('.') else {
        return shortest;
    };
    let digits = fraction.len();
    // f is m * 2^e exactly; with m odd and e < 0 its decimal text has exactly -e fraction digits.
    let bits = f.to_bits();
    let biased = ((bits >> 52) & 0x7ff) as i64;
    let fraction_bits = bits & ((1 << 52) - 1);
    let (m, e) = if biased == 0 {
        (fraction_bits, -1074)
    } else {
        (fraction_bits | (1 << 52), biased - 1075)
    };
    let e = e + i64::from(m.trailing_zeros());
    // A tie: f has one more fraction digit than `shortest`, so it lies halfway between two texts.
    if usize::try_from(-e).ok() != Some(digits + 1) {
        return shortest;
    }
    let sign = if f < 0.0 { "-" } else { "" };
    let exact = format!("{:.*}", digits + 1, f.abs());
    let lower = &exact[..exact.len() - 1];
    let mut upper = lower.as_bytes().to_vec();
    let mut carry = true;
    for d in upper.iter_mut().rev().filter(|d| **d != b'.') {
        if *d == b'9' {
            *d = b'0';
        } else {
            *d += 1;
            carry = false;
            break;
        }
    }
    if carry {
        upper.insert(0, b'1');
    }
    let upper = String::from_utf8(upper).unwrap_or_default();
    let (lower, upper) = (format!("{sign}{lower}"), format!("{sign}{upper}"));
    let other = match shortest {
        ref s if *s == upper => lower,
        ref s if *s == lower => upper,
        _ => return shortest,
    };
    let even = |t: &str| {
        t.bytes()
            .last()
            .is_some_and(|d| (d - b'0').is_multiple_of(2))
    };
    if even(&other) && other.parse::<f64>() == Ok(f) {
        other
    } else {
        shortest
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn orders_keys_by_length_then_bytes_at_every_depth() {
        let value = order(json!({"bb": 1, "a": {"zz": 1, "b": 2}, "ab": [{"cc": 1, "c": 2}]}));
        assert_eq!(
            serde_json::to_string(&value).unwrap(),
            r#"{"a":{"b":2,"zz":1},"ab":[{"c":2,"cc":1}],"bb":1}"#
        );
    }

    #[test]
    fn compares_bytes_not_chars_for_equal_lengths() {
        // "Z" (0x5A) sorts before "a" (0x61); "é" is two bytes, so it is longer than "z".
        let value = order(json!({"é": 1, "a": 2, "Z": 3, "z": 4}));
        assert_eq!(
            serde_json::to_string(&value).unwrap(),
            r#"{"Z":3,"a":2,"z":4,"é":1}"#
        );
    }

    #[derive(Deserialize)]
    struct Row {
        #[serde(deserialize_with = "de_value")]
        v: Value,
        #[serde(default, deserialize_with = "de_opt_value")]
        o: Option<Value>,
        #[serde(default, deserialize_with = "de_opt_value")]
        missing: Option<Value>,
        #[serde(deserialize_with = "de_map")]
        m: Map<String, Value>,
    }

    #[test]
    fn arrow_text_reads_as_postgres() {
        assert_eq!(arrow_text(&json!(null)), None);
        assert_eq!(arrow_text(&json!("x")).as_deref(), Some("x"));
        assert_eq!(arrow_text(&json!(false)).as_deref(), Some("false"));
        assert_eq!(arrow_text(&json!(12)).as_deref(), Some("12"));
        assert_eq!(
            arrow_text(&json!({"bb": [1, "a"], "a": null})).as_deref(),
            Some(r#"{"a": null, "bb": [1, "a"]}"#)
        );
    }

    #[test]
    fn decode_helpers_order_each_field() {
        let row: Row = serde_json::from_str(
            r#"{"v":{"zz":1,"a":{"y":1,"x":2}},"o":{"mm":1,"b":2},"m":{"zz":1,"a":2}}"#,
        )
        .unwrap();
        assert_eq!(row.v.to_string(), r#"{"a":{"x":2,"y":1},"zz":1}"#);
        assert_eq!(row.o.unwrap().to_string(), r#"{"b":2,"mm":1}"#);
        assert!(row.missing.is_none());
        assert_eq!(serde_json::to_string(&row.m).unwrap(), r#"{"a":2,"zz":1}"#);
    }

    #[test]
    fn a_null_option_decodes_as_none() {
        let row: Row = serde_json::from_str(r#"{"v":null,"o":null,"m":{}}"#).unwrap();
        assert_eq!(row.v, Value::Null);
        assert!(row.o.is_none());
    }

    #[test]
    fn a_page_reads_and_answers_its_frontmatter_in_jsonb_order() {
        use crate::pages::{PageInput, PutPageOptions, ReadScope};
        let store = crate::test_support::store();
        let input: PageInput = serde_json::from_str(
            r#"{"type":"note","title":"t","compiled_truth":"x","frontmatter":{"zz":1,"a":2,"mm":3,"b":{"y":1,"x":2}}}"#,
        )
        .unwrap();
        let want = r#"{"a":2,"b":{"x":2,"y":1},"mm":3,"zz":1}"#;
        let put = store
            .put_page("notes/a", &input, &PutPageOptions::default())
            .unwrap();
        assert_eq!(put["frontmatter"].to_string(), want);
        let read = store
            .read_page_snapshot("notes/a", &ReadScope::default())
            .unwrap()
            .unwrap();
        assert_eq!(read["page"]["frontmatter"].to_string(), want);
    }

    #[test]
    fn a_tie_between_two_shortest_texts_takes_the_even_digit_as_javascript_does() {
        // The doubles are exactly ...0.125 and ...0.375: Rust's Display prints .13 and .38.
        for (input, want) in [
            ("100000000000000.12", "100000000000000.12"),
            ("-100000000000000.12", "-100000000000000.12"),
            ("100000000000000.38", "100000000000000.38"),
            ("0.5", "0.5"),
            ("1.5", "1.5"),
            ("0.1", "0.1"),
            ("100000000000000.13", "100000000000000.12"),
        ] {
            let n: serde_json::Number = serde_json::from_str(input).unwrap();
            assert_eq!(number_text(&n), want, "{input}");
        }
    }

    #[test]
    fn a_page_input_keeps_a_reserved_key_holding_an_object() {
        let input: crate::pages::PageInput = serde_json::from_value(json!({
            "type": "note", "title": "t", "compiled_truth": "x",
            "frontmatter": {"zz": 1, "data": {"$serde_json::private::RawValue": {"inner": 1}}}
        }))
        .unwrap();
        let frontmatter = input.frontmatter.unwrap();
        // The caller's key order is kept: content_hash reads it.
        assert_eq!(
            serde_json::to_string(&frontmatter).unwrap(),
            r#"{"zz":1,"data":{"$serde_json::private::RawValue":{"inner":1}}}"#
        );
    }
}
