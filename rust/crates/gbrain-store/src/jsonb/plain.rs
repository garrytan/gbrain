//! Plain JSON decoding for the page-body boundary and the stored records Part 8 reads. In this format every
//! object key is data, including `$serde_json::private::RawValue`; serde_json's generic Value
//! visitor instead interprets that key as its private raw-value transport when raw_value is on.
//!
//! Existing `jsonb::de_value`, `de_opt_value` and `de_map` also order JSON fields, but still use
//! that generic visitor. Named fold: the after-batch-3 "RawValue key across every JSON field"
//! census and test-first sweep folds those helpers into this visitor (rust-anything A/B).
//! Until then, use this one implementation for the scoped fields; add no hand copy. Keep
//! jsonb_exact's raw_value feature and numeric-digit preservation unchanged.

use serde::de::{MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer};
use serde_json::{Map, Value};
use std::fmt;

/// A JSON value whose object keys never select serde's private transport formats.
struct Plain(Value);

impl<'de> Deserialize<'de> for Plain {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct PlainVisitor;
        impl<'de> Visitor<'de> for PlainVisitor {
            type Value = Plain;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("a plain JSON value")
            }
            fn visit_unit<E>(self) -> Result<Plain, E> {
                Ok(Plain(Value::Null))
            }
            fn visit_none<E>(self) -> Result<Plain, E> {
                Ok(Plain(Value::Null))
            }
            fn visit_bool<E>(self, v: bool) -> Result<Plain, E> {
                Ok(Plain(Value::Bool(v)))
            }
            fn visit_i64<E>(self, v: i64) -> Result<Plain, E> {
                Ok(Plain(Value::from(v)))
            }
            fn visit_u64<E>(self, v: u64) -> Result<Plain, E> {
                Ok(Plain(Value::from(v)))
            }
            fn visit_f64<E>(self, v: f64) -> Result<Plain, E> {
                Ok(Plain(Value::from(v)))
            }
            fn visit_str<E>(self, v: &str) -> Result<Plain, E> {
                Ok(Plain(Value::String(v.to_owned())))
            }
            fn visit_string<E>(self, v: String) -> Result<Plain, E> {
                Ok(Plain(Value::String(v)))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut a: A) -> Result<Plain, A::Error> {
                let mut values = Vec::new();
                while let Some(Plain(v)) = a.next_element()? {
                    values.push(v);
                }
                Ok(Plain(Value::Array(values)))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut a: A) -> Result<Plain, A::Error> {
                let mut values = Map::new();
                while let Some((k, Plain(v))) = a.next_entry::<String, Plain>()? {
                    values.insert(k, v);
                }
                Ok(Plain(Value::Object(values)))
            }
        }
        d.deserialize_any(PlainVisitor)
    }
}

/// Plain JSON with PostgreSQL jsonb key ordering, for a scoped serde field.
pub(crate) fn de_value<'de, D: Deserializer<'de>>(d: D) -> Result<Value, D::Error> {
    Plain::deserialize(d).map(|v| super::order(v.0))
}

/// Plain object column, including nested values, in jsonb key order.
pub(crate) fn de_map<'de, D: Deserializer<'de>>(d: D) -> Result<Map<String, Value>, D::Error> {
    match Plain::deserialize(d)?.0 {
        Value::Object(map) => Ok(super::order_map(map)),
        _ => Err(serde::de::Error::custom("expected a plain JSON object")),
    }
}

/// Stored page frontmatter: retain Exact's raw numeric digits, but decode keys as plain data.
/// The page record is shared by segmented and inline reads; this field is the necessary stored
/// read dependency of SegmentedPageMeta.frontmatter, not a global Exact decoder change.
pub(crate) fn de_page_frontmatter<'de, D: Deserializer<'de>>(
    d: D,
) -> Result<crate::jsonb_exact::Exact<Map<String, Value>>, D::Error> {
    // Capture the buffered text without RawValue::from_string's private-token validation:
    // that validation rejects a literal user key even though the document is valid JSON.
    struct RawText;
    impl<'de> Visitor<'de> for RawText {
        type Value = String;
        fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
            f.write_str("buffered JSON text")
        }
        fn visit_map<A: MapAccess<'de>>(self, mut a: A) -> Result<String, A::Error> {
            let key = a.next_key::<String>()?;
            if key.as_deref() != Some("$serde_json::private::RawValue") {
                return Err(serde::de::Error::custom("expected buffered JSON text"));
            }
            a.next_value()
        }
    }
    let raw = d.deserialize_newtype_struct("$serde_json::private::RawValue", RawText)?;
    let mut decoder = serde_json::Deserializer::from_str(&raw);
    let map = de_map(&mut decoder).map_err(serde::de::Error::custom)?;
    decoder.end().map_err(serde::de::Error::custom)?;
    Ok(crate::jsonb_exact::Exact::with_text(map, &raw))
}

/// Keep Exact's numeric text using serde's raw-text serialization protocol. Validate with
/// the plain visitor first: RawValue::from_string rejects a user's literal reserved key.
/// No unchecked RawValue or dependency changes are needed.
pub(crate) fn ser_page_frontmatter<S: serde::Serializer>(
    value: &crate::jsonb_exact::Exact<Map<String, Value>>,
    s: S,
) -> Result<S::Ok, S::Error> {
    use serde::Serialize;
    use serde::ser::SerializeStruct;
    // Without kept SQL digits, serialize the Value map directly: every key is plain data.
    let Some(kept) = value.kept() else {
        return value.serialize(s);
    };
    fn has_reserved_key(value: &Value) -> bool {
        match value {
            Value::Object(map) => map.iter().any(|(key, value)| {
                key == "$serde_json::private::RawValue" || has_reserved_key(value)
            }),
            Value::Array(values) => values.iter().any(has_reserved_key),
            _ => false,
        }
    }
    if !value.values().any(has_reserved_key)
        && !value.contains_key("$serde_json::private::RawValue")
    {
        return value.serialize(s);
    }
    let text = kept.text();
    let mut decoder = serde_json::Deserializer::from_str(&text);
    de_map(&mut decoder).map_err(serde::ser::Error::custom)?;
    decoder.end().map_err(serde::ser::Error::custom)?;
    let mut raw = s.serialize_struct("$serde_json::private::RawValue", 1)?;
    raw.serialize_field("$serde_json::private::RawValue", &text)?;
    raw.end()
}

/// Optional plain JSON, preserving SQL NULL versus a present value.
pub(crate) fn de_opt_value<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Value>, D::Error> {
    Option::<Plain>::deserialize(d).map(|v| v.map(|v| super::order(v.0)))
}

/// Optional object column with plain JSON nested values.
pub(crate) fn de_opt_map<'de, D: Deserializer<'de>>(
    d: D,
) -> Result<Option<Map<String, Value>>, D::Error> {
    match Option::<Plain>::deserialize(d)? {
        None => Ok(None),
        Some(Plain(Value::Object(map))) => Ok(Some(super::order_map(map))),
        Some(_) => Err(serde::de::Error::custom("expected a plain JSON object")),
    }
}

/// A whole stored record as plain JSON, keeping its stored key order.
pub(crate) fn from_slice(bytes: &[u8]) -> serde_json::Result<Value> {
    serde_json::from_slice::<Plain>(bytes).map(|v| v.0)
}

/// A flattened record remainder as plain JSON, keeping its stored key order.
pub(crate) fn de_record_map<'de, D: Deserializer<'de>>(
    d: D,
) -> Result<Map<String, Value>, D::Error> {
    match Plain::deserialize(d)?.0 {
        Value::Object(map) => Ok(map),
        _ => Err(serde::de::Error::custom("expected a plain JSON object")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn page_frontmatter_keeps_plain_keys_and_exact_numeric_digits() {
        #[derive(Deserialize, serde::Serialize)]
        struct Row {
            #[serde(
                deserialize_with = "de_page_frontmatter",
                serialize_with = "ser_page_frontmatter"
            )]
            frontmatter: crate::jsonb_exact::Exact<Map<String, Value>>,
        }
        let row: Row = serde_json::from_str(r#"{"frontmatter":{"price":1.50,"big":98765432109876543210,"data":{"$serde_json::private::RawValue":"0"}}}"#).unwrap();
        assert_eq!(
            row.frontmatter["data"],
            json!({"$serde_json::private::RawValue":"0"})
        );
        let stored = serde_json::to_vec(&row).unwrap();
        let row: Row = serde_json::from_slice(&stored).unwrap();
        assert_eq!(
            row.frontmatter["data"],
            json!({"$serde_json::private::RawValue":"0"})
        );
        assert_eq!(row.frontmatter.field_text("price").as_deref(), Some("1.50"));
        assert_eq!(
            row.frontmatter.field_text("big").as_deref(),
            Some("98765432109876543210")
        );
    }

    #[test]
    fn rawvalue_key_is_plain_at_every_depth_and_keeps_its_byte_count() {
        #[derive(Deserialize)]
        struct Row {
            #[serde(deserialize_with = "de_value")]
            value: Value,
        }
        for value in [
            json!({"$serde_json::private::RawValue": "0"}),
            json!([{"$serde_json::private::RawValue": "0"}]),
            json!({"nested": [{"$serde_json::private::RawValue": "not JSON", "tail": true}]}),
        ] {
            let want = super::super::order(value);
            let row: Row = serde_json::from_value(json!({"value": want})).unwrap();
            assert_eq!(row.value, want);
            let bytes = serde_json::to_vec(&row.value).unwrap();
            let stored: Row =
                serde_json::from_slice(&serde_json::to_vec(&json!({"value": row.value})).unwrap())
                    .unwrap();
            assert_eq!(stored.value, want);
            assert_eq!(crate::js_number::js_json_len(&stored.value), bytes.len());
        }
    }
}
