//! Plain JSON decoding for the page-body boundary, its stored records and every `jsonb_exact::Exact`
//! column (stored, seeded or incoming). In this format every
//! object key is data, including `$serde_json::private::RawValue`; serde_json's generic Value
//! visitor instead interprets that key as its private raw-value transport when raw_value is on.
//!
//! Existing `jsonb::de_value`, `de_opt_value` and `de_map` also order JSON fields, but still use
//! that generic visitor. Named fold: the after-batch-3 "RawValue key across every JSON field"
//! census and test-first sweep folds those helpers into this visitor (rust-anything A/B).
//! Until then, use this one implementation for the scoped fields; add no hand copy. Keep
//! jsonb_exact's raw_value feature and numeric-digit preservation unchanged.

use serde::de::{DeserializeSeed, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer};
use serde_json::{Map, Value};
use std::fmt;

/// A JSON value whose object keys never select serde's private transport formats.
struct Plain(Value);

impl<'de> Deserialize<'de> for Plain {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        Layer::Plain.deserialize(d)
    }
}

/// Only a record's top-level `write_origin` gets a separate depth budget.
/// An origin can contain one outer container plus 127 containers per child.
#[derive(Clone, Copy)]
enum Layer {
    Plain,
    Record,
    Origin,
    OriginChild,
}

impl Layer {
    fn child(self, key: Option<&str>) -> Self {
        match (self, key) {
            (Self::Record, Some("write_origin")) => Self::Origin,
            (Self::Origin, _) => Self::OriginChild,
            _ => Self::Plain,
        }
    }

    fn read(self, bytes: &[u8]) -> serde_json::Result<Value> {
        let mut d = serde_json::Deserializer::from_slice(bytes);
        let Plain(value) = self.deserialize(&mut d)?;
        d.end()?;
        Ok(value)
    }
}

impl<'de> DeserializeSeed<'de> for Layer {
    type Value = Plain;

    fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<Plain, D::Error> {
        if let Self::OriginChild = self {
            // Buffer without descending on the call stack, then validate even duplicate entries.
            let raw = raw_text(d)?;
            return serde_json::from_str::<Plain>(&raw).map_err(serde::de::Error::custom);
        }
        struct PlainVisitor(Layer);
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
                while let Some(Plain(v)) = a.next_element_seed(self.0.child(None))? {
                    values.push(v);
                }
                Ok(Plain(Value::Array(values)))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut a: A) -> Result<Plain, A::Error> {
                let mut values = Map::new();
                while let Some(k) = a.next_key::<String>()? {
                    let Plain(v) = a.next_value_seed(self.0.child(Some(&k)))?;
                    values.insert(k, v);
                }
                Ok(Plain(Value::Object(values)))
            }
        }
        d.deserialize_any(PlainVisitor(self))
    }
}

/// Plain JSON with PostgreSQL jsonb key ordering, for a scoped serde field.
pub(crate) fn de_value<'de, D: Deserializer<'de>>(d: D) -> Result<Value, D::Error> {
    Plain::deserialize(d).map(|v| super::order(v.0))
}

/// A jsonb column held as [`Exact`](crate::jsonb_exact::Exact), as its own `Deserialize` reads it:
/// the buffered text read with the plain visitor, and that text kept beside the value when the
/// value lost digits. Every stored or incoming record with such a column reads it here.
pub(crate) fn de_exact<'de, D: Deserializer<'de>, T: crate::jsonb_exact::JsonbColumn>(
    d: D,
) -> Result<crate::jsonb_exact::Exact<T>, D::Error> {
    let raw = raw_text(d)?;
    let value = T::from_plain_text(&raw)
        .ok_or_else(|| serde::de::Error::custom("a jsonb column is not JSON of its type"))?;
    Ok(crate::jsonb_exact::Exact::with_text(value.ordered(), &raw))
}

fn raw_text<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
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
    d.deserialize_newtype_struct("$serde_json::private::RawValue", RawText)
}

/// An [`Exact`](crate::jsonb_exact::Exact) column, as its own `Serialize` writes it: the value, or,
/// while it keeps Postgres digits, that jsonb text through serde's raw-text protocol. The text is
/// checked with the plain visitor first: RawValue::from_string rejects a user's literal reserved
/// key. No unchecked RawValue or dependency changes are needed.
pub(crate) fn ser_exact<S: serde::Serializer, T: crate::jsonb_exact::JsonbColumn>(
    value: &crate::jsonb_exact::Exact<T>,
    s: S,
) -> Result<S::Ok, S::Error> {
    use serde::ser::SerializeStruct;
    let Some(kept) = value.kept() else {
        return (**value).serialize(s);
    };
    let text = kept.text();
    from_slice(text.as_bytes()).map_err(serde::ser::Error::custom)?;
    let mut raw = s.serialize_struct("$serde_json::private::RawValue", 1)?;
    raw.serialize_field("$serde_json::private::RawValue", &text)?;
    raw.end()
}

/// Optional plain JSON in jsonb order. Page and version projections can read a
/// `write_origin` here without charging its record against the origin's depth.
pub(crate) fn de_opt_value<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Value>, D::Error> {
    let Plain(value) = Layer::Origin.deserialize(d)?;
    Ok((!value.is_null()).then(|| super::order(value)))
}

/// Optional object column with plain JSON nested values.
pub(crate) fn de_opt_map<'de, D: Deserializer<'de>>(
    d: D,
) -> Result<Option<Map<String, Value>>, D::Error> {
    de_opt_object(d).map(|map| map.map(super::order_map))
}

/// A required plain JSON object column in jsonb order (a stored page's `frontmatter`).
pub(crate) fn de_map<'de, D: Deserializer<'de>>(d: D) -> Result<Map<String, Value>, D::Error> {
    de_opt_map(d)?.ok_or_else(|| serde::de::Error::custom("expected a plain JSON object"))
}

/// Optional plain JSON object in the caller's key order: an input whose key order a caller
/// still reads (`PageInput.frontmatter` feeds `content_hash`).
pub(crate) fn de_opt_object<'de, D: Deserializer<'de>>(
    d: D,
) -> Result<Option<Map<String, Value>>, D::Error> {
    match Option::<Plain>::deserialize(d)? {
        None => Ok(None),
        Some(Plain(Value::Object(map))) => Ok(Some(map)),
        Some(_) => Err(serde::de::Error::custom("expected a plain JSON object")),
    }
}

/// Plain JSON in input key order, with serde_json's usual nesting limit.
pub(crate) fn from_slice(bytes: &[u8]) -> serde_json::Result<Value> {
    serde_json::from_slice::<Plain>(bytes).map(|v| v.0)
}

/// A write origin, with room for 128 containers independently of its stored record.
pub(crate) fn from_origin_str(text: &str) -> serde_json::Result<Value> {
    Layer::Origin.read(text.as_bytes())
}

/// A whole stored record, keeping its key order and the independent origin budget.
pub(crate) fn from_record_slice(bytes: &[u8]) -> serde_json::Result<Value> {
    Layer::Record.read(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn origin_depth_is_bounded_and_every_child_is_checked() {
        let deep = format!("{}0{}", "[".repeat(129), "]".repeat(129));
        assert!(from_origin_str(&deep).is_err());
        let nested = format!(r#"{{"write_origin":{deep}}}"#);
        assert!(from_record_slice(nested.as_bytes()).is_err());
        assert!(from_origin_str(r#"{"x":1e9999,"x":0}"#).is_err());
        assert!(from_origin_str(r#"{"x":[0,]}"#).is_err());
        assert!(from_origin_str("[] true").is_err());
        let other = format!(r#"{{"other":{}0{}}}"#, "[".repeat(127), "]".repeat(127));
        assert!(from_record_slice(other.as_bytes()).is_err());
    }

    #[test]
    fn an_exact_column_keeps_plain_keys_and_exact_numeric_digits() {
        #[derive(Deserialize, serde::Serialize)]
        struct Row {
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
    fn an_exact_column_with_a_first_reserved_key_round_trips_from_text_and_from_a_value() {
        #[derive(Deserialize, serde::Serialize)]
        struct Row {
            column: crate::jsonb_exact::Exact<Map<String, Value>>,
        }
        let long = "a-key-that-is-longer-than-the-reserved-name";
        // Without kept digits, and with kept digits (`1.50`), the reserved key first in jsonb order.
        for text in [
            format!(
                r#"{{"$serde_json::private::RawValue":"hello","{long}":{{"$serde_json::private::RawValue":"0"}}}}"#
            ),
            format!(
                r#"{{"$serde_json::private::RawValue":{{"$serde_json::private::RawValue":1}},"{long}":1.50}}"#
            ),
        ] {
            let seeded =
                crate::jsonb_exact::Exact::<Map<String, Value>>::from_pg_text(&text).unwrap();
            let want = super::super::order_map(
                from_slice(text.as_bytes())
                    .unwrap()
                    .as_object()
                    .unwrap()
                    .clone(),
            );
            assert_eq!(*seeded, want);
            let stored = serde_json::to_vec(&Row { column: seeded }).unwrap();
            let row: Row = serde_json::from_slice(&stored).unwrap();
            assert_eq!(*row.column, want);
            assert_eq!(
                row.column.pg_text(),
                crate::jsonb_exact::Exact::<Map<String, Value>>::from_pg_text(&text)
                    .unwrap()
                    .pg_text()
            );
            let from_value: Row = serde_json::from_value(from_slice(&stored).unwrap()).unwrap();
            assert_eq!(*from_value.column, want);
        }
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
