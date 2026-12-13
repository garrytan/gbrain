//! jsonb numbers as Postgres stored them. `jsonb` keeps a number as `numeric`, with every digit and
//! the scale of the literal (`1.50`, a 20-digit integer). A `serde_json::Value` keeps an `f64` (or a
//! 64-bit integer), which drops a trailing zero and rounds past about 17 significant digits.
//!
//! [`Exact`] holds a jsonb column's value and, only when that value lost digits, the column's
//! Postgres text (`column::text`) beside it. A record stores the kept text as the field's raw JSON,
//! so the digits survive a reopen; a value that lost nothing is stored as before, byte for byte, and
//! an older reader parses either form. The text comes only from Postgres (the shadow seed reads
//! `column::text`) or from a stored record that kept it. The value is the truth: the text is laid
//! over it, and a kept number's digits are used only where the value still holds that number, so a
//! change in place (a key added or removed) keeps the digits of every number it did not touch.
//! Readers that print `column::text` or `column ->> key` use [`Exact::pg_text`] and
//! [`Exact::field_text`]. A value handed to JavaScript is the parsed value, as before: a JS number
//! holds no more digits.
//!
//! Not serde_json's `arbitrary_precision` feature: Cargo would turn it on in the addon too, where
//! napi's `ToNapiValue for &Number` calls `as_u64().unwrap()` for a whole number that fits neither
//! i64 nor u64 and panics, and it would make `1.50 != 1.5` everywhere in the store.

use crate::cli_reads::pg_jsonb::{self, Jsonb};
use crate::cli_reads::pg_text::{jsonb_text, number_text};
use serde::de::{DeserializeOwned, Error as _};
use serde::ser::Error as _;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::value::RawValue;
use serde_json::{Map, Number, Value};
use std::ops::{Deref, DerefMut};

/// A jsonb column type: a JSON value, or an object column such as `frontmatter`.
pub(crate) trait JsonbColumn: Sized + Serialize + DeserializeOwned {
    /// The value with every object's keys in jsonb order.
    fn ordered(self) -> Self;
    /// `column::text` of the value as it is held (`pg_text::jsonb_text`).
    fn render(&self) -> String;
    /// The value as jsonb, with `kept`'s digits for each number the value still holds.
    fn overlay(&self, kept: &Jsonb) -> Jsonb;
    /// The value of a JSON text read with the plain reader (`jsonb::plain`), where every object
    /// key is data; None for text that is not JSON of this type.
    fn from_plain_text(text: &str) -> Option<Self>;
}

impl JsonbColumn for Value {
    fn ordered(self) -> Self {
        crate::jsonb::order(self)
    }

    fn render(&self) -> String {
        jsonb_text(self)
    }

    fn overlay(&self, kept: &Jsonb) -> Jsonb {
        overlay(Some(kept), self)
    }

    fn from_plain_text(text: &str) -> Option<Self> {
        crate::jsonb::plain::from_slice(text.as_bytes()).ok()
    }
}

impl JsonbColumn for Map<String, Value> {
    fn ordered(self) -> Self {
        crate::jsonb::order_map(self)
    }

    fn render(&self) -> String {
        crate::cli_reads::pg_text::jsonb_map_text(self)
    }

    fn overlay(&self, kept: &Jsonb) -> Jsonb {
        overlay_map(Some(kept), self)
    }

    fn from_plain_text(text: &str) -> Option<Self> {
        match crate::jsonb::plain::from_slice(text.as_bytes()).ok()? {
            Value::Object(map) => Some(map),
            _ => None,
        }
    }
}

/// `value` as jsonb: a number keeps `kept`'s digits when `kept` is the same number at the same
/// place; anything else prints as the value does (`pg_text::number_text`). Equal by value is
/// enough, as jsonb compares numbers by value (`1.50 = 1.5`).
fn overlay(kept: Option<&Jsonb>, value: &Value) -> Jsonb {
    match value {
        Value::Null => Jsonb::Null,
        Value::Bool(b) => Jsonb::Bool(*b),
        Value::String(s) => Jsonb::String(s.clone()),
        Value::Number(n) => match kept {
            Some(Jsonb::Number(text)) if same_number(text, n) => Jsonb::Number(text.clone()),
            _ => Jsonb::Number(number_text(n)),
        },
        Value::Array(items) => {
            let kept = match kept {
                Some(Jsonb::Array(kept)) => kept.as_slice(),
                _ => &[],
            };
            Jsonb::Array(
                items
                    .iter()
                    .enumerate()
                    .map(|(i, item)| overlay(kept.get(i), item))
                    .collect(),
            )
        }
        Value::Object(map) => overlay_map(kept, map),
    }
}

fn overlay_map(kept: Option<&Jsonb>, map: &Map<String, Value>) -> Jsonb {
    Jsonb::Object(
        crate::jsonb::sorted_entries(map)
            .into_iter()
            .map(|(key, item)| (key.clone(), overlay(kept.and_then(|k| k.get(key)), item)))
            .collect(),
    )
}

/// Whether numeric text `text` reads as the number `n`. Two integers compare exactly. Otherwise
/// both compare through serde_json's f64 (`1.50` and `1.5`, a 20-digit integer and its nearest
/// f64), unless either is an integer past 2^53, which f64 cannot hold: `9007199254740993` is not
/// `9007199254740992`, though both read as the same f64.
fn same_number(text: &str, n: &Number) -> bool {
    let Ok(kept) = serde_json::from_str::<Number>(text) else {
        return false;
    };
    let int = |x: &Number| {
        x.as_i64()
            .map(i128::from)
            .or_else(|| x.as_u64().map(i128::from))
    };
    match (int(&kept), int(n)) {
        (Some(a), Some(b)) => a == b,
        (a, b) => {
            let past_f64 = |i: Option<i128>| i.is_some_and(|i| i.unsigned_abs() > 1 << 53);
            !past_f64(a) && !past_f64(b) && kept.as_f64() == n.as_f64()
        }
    }
}

/// How `value` prints after the store writes it with serde_json and reads it back. Without the
/// `float_roundtrip` feature serde_json can read its own text of an f64 one bit off, so a value
/// that prints Postgres's digits now (`29149138723805094000`) can print others after a reopen.
/// The text is read back with the plain reader: serde_json's generic Value visitor would take a
/// user key `$serde_json::private::RawValue` as its raw-value transport and change the value, so
/// the compare in `with_text` would keep text for a value that lost no digits.
fn reread<T: JsonbColumn>(value: &T) -> String {
    serde_json::to_string(value)
        .ok()
        .and_then(|text| T::from_plain_text(&text))
        .map_or_else(|| value.render(), |back| back.ordered().render())
}

/// Whether serde_json reads its own text of `n` back as `n`. Without `float_roundtrip` it can
/// read a few f64 texts one bit off (`2.9149138723805094e19`).
fn rereads_as_itself(n: &Number) -> bool {
    serde_json::from_str::<Number>(&n.to_string()).is_ok_and(|back| back == *n)
}

/// The jsonb text of `kept` with each number at its least scale (`1.50` as `1.5`), so two texts
/// are equal exactly when jsonb `=` holds: numeric equality ignores scale but not digits.
fn least_scale(kept: Jsonb) -> String {
    fn walk(kept: Jsonb) -> Jsonb {
        match kept {
            Jsonb::Number(text) if text.contains('.') => {
                let text = text.trim_end_matches('0').trim_end_matches('.');
                Jsonb::Number(if text == "-0" {
                    "0".into()
                } else {
                    text.into()
                })
            }
            Jsonb::Array(items) => Jsonb::Array(items.into_iter().map(walk).collect()),
            Jsonb::Object(entries) => {
                Jsonb::Object(entries.into_iter().map(|(k, v)| (k, walk(v))).collect())
            }
            other => other,
        }
    }
    walk(kept).text()
}

/// Whether jsonb number text `text` is serde_json's own spelling of the number it reads as
/// (`1.0`, `100`, `4815162342.0`): a record written without kept text may hold it, so it is not
/// Postgres's text of the number. `1.00` and `0.00` are not: serde_json never writes them.
pub(crate) fn serde_spelling(text: &str) -> bool {
    serde_json::from_str::<Number>(text).ok().is_some_and(|n| {
        rereads_as_itself(&n) && pg_jsonb::parse(&n.to_string()).is_some_and(|n| n.text() == text)
    })
}

/// `kept` with each number serde_json could have written as JSON null, so no value takes its
/// digits: its text is serde's spelling of the number it reads as (`1.0`, `100`, `4815162342.0`).
fn without_serde_numbers(kept: Jsonb) -> Jsonb {
    match kept {
        Jsonb::Number(text) => {
            if serde_spelling(&text) {
                Jsonb::Null
            } else {
                Jsonb::Number(text)
            }
        }
        Jsonb::Array(items) => Jsonb::Array(items.into_iter().map(without_serde_numbers).collect()),
        Jsonb::Object(entries) => Jsonb::Object(
            entries
                .into_iter()
                .map(|(k, v)| (k, without_serde_numbers(v)))
                .collect(),
        ),
        other => other,
    }
}

/// A jsonb column's value, with Postgres's text of it when the value lost digits.
#[derive(Debug, Clone, Default)]
pub(crate) struct Exact<T> {
    value: T,
    text: Option<Box<str>>,
}

impl<T: JsonbColumn> Exact<T> {
    /// The value of a column's Postgres text (`column::text`), keeping the text when the parsed
    /// value would print other digits. None for text that is not JSON of this type.
    pub(crate) fn from_pg_text(text: &str) -> Option<Self> {
        let value = serde_json::from_str::<T>(text).ok()?.ordered();
        Some(Self::with_text(value, text))
    }

    /// `value`, parsed from `raw`, with `raw`'s jsonb text kept when the value prints other digits.
    /// A number serde_json itself could have written (`4815162342.0` for an f64 whole number) is
    /// not kept: a stored record written without kept text holds serde's spelling, which is not
    /// Postgres's. So a Postgres number spelled the way serde spells an f64 (`1.0`) prints as the
    /// value does, as it did before this module.
    pub(crate) fn with_text(value: T, raw: &str) -> Self {
        let text = if may_lose_digits(raw) {
            pg_jsonb::parse(raw)
                .map(without_serde_numbers)
                .filter(|kept| value.overlay(kept).text() != reread(&value))
                .map(|kept| kept.text().into_boxed_str())
        } else {
            None
        };
        Self { value, text }
    }

    /// The value as jsonb with the kept digits laid over it; None when no text is kept.
    pub(crate) fn kept(&self) -> Option<Jsonb> {
        let kept = pg_jsonb::parse(self.text.as_deref()?)?;
        Some(self.value.overlay(&kept))
    }

    /// `column::text`: the value's text, with Postgres's digits for each number it kept.
    pub(crate) fn pg_text(&self) -> String {
        self.kept()
            .map_or_else(|| self.value.render(), |kept| kept.text())
    }

    pub(crate) fn into_inner(self) -> T {
        self.value
    }

    /// Drops the kept digits of top-level `key`, so the value's own number text prints there.
    /// It edits the kept text itself, not its overlay: a number the value changed keeps its old
    /// text, which only a later equal number takes back (as a change in place does).
    fn forget_key(&mut self, key: &str) {
        if let Some(Jsonb::Object(mut entries)) = self.text.as_deref().and_then(pg_jsonb::parse) {
            entries.retain(|(k, _)| k != key);
            self.text = Some(Jsonb::Object(entries).text().into_boxed_str());
        }
    }
}

impl Exact<Value> {
    /// `column || jsonb_build_object(key, value)` on an object value: `key` takes `value` with
    /// `value`'s own digits, and every other key keeps Postgres's. False, with nothing changed, when
    /// the column is not an object.
    pub(crate) fn set_field(&mut self, key: String, value: Value) -> bool {
        if !self.value.is_object() {
            return false;
        }
        self.forget_key(&key);
        if let Value::Object(map) = &mut self.value {
            map.insert(key, value);
        }
        true
    }

    /// The object column of a JSON object value, with its kept text; None for any other value.
    pub(crate) fn into_object(self) -> Option<Exact<Map<String, Value>>> {
        match self.value {
            Value::Object(map) => Some(Exact {
                value: map,
                text: self.text,
            }),
            _ => None,
        }
    }
}

impl Exact<Map<String, Value>> {
    /// `column || jsonb_build_object(key, value)`: `key` takes `value` with `value`'s own digits,
    /// and every other key keeps Postgres's. A plain `insert` through `DerefMut` keeps the old
    /// digits when the new number equals the old one by value (`1.50` stays for a new `1.5`).
    pub(crate) fn set(&mut self, key: String, value: Value) {
        self.forget_key(&key);
        self.value.insert(key, value);
    }

    /// `column - key`: the column without `key`; every other key keeps Postgres's digits.
    pub(crate) fn remove(&mut self, key: &str) -> Option<Value> {
        self.forget_key(key);
        self.value.shift_remove(key)
    }

    /// `column ->> key`: the string itself, jsonb's text of any other value, None for a missing
    /// key or JSON null. The digits are the kept text's when there is one.
    pub(crate) fn field_text(&self, key: &str) -> Option<String> {
        let Some(kept) = self.kept() else {
            return crate::cli_reads::pg_text::fm_text(&self.value, key);
        };
        match kept.get(key)? {
            Jsonb::Null => None,
            Jsonb::String(s) => Some(s.clone()),
            other => Some(other.text()),
        }
    }
}

/// Whether a JSON text holds a number whose parsed value prints other digits: a cheap scan that
/// spares the jsonb parse for the usual record, whose numbers serde_json itself wrote.
fn may_lose_digits(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    let mut at = 0;
    while at < bytes.len() {
        match bytes[at] {
            b'"' => {
                at += 1;
                while at < bytes.len() && bytes[at] != b'"' {
                    at += if bytes[at] == b'\\' { 2 } else { 1 };
                }
                at += 1;
            }
            b'-' | b'0'..=b'9' => {
                let start = at;
                while at < bytes.len()
                    && matches!(bytes[at], b'0'..=b'9' | b'-' | b'+' | b'.' | b'e' | b'E')
                {
                    at += 1;
                }
                let token = &raw[start..at];
                let same = serde_json::from_str::<Number>(token)
                    .is_ok_and(|n| number_text(&n) == token && rereads_as_itself(&n));
                if !same {
                    return true;
                }
            }
            _ => at += 1,
        }
    }
    false
}

impl<T> From<T> for Exact<T> {
    fn from(value: T) -> Self {
        Self { value, text: None }
    }
}

impl<T> Deref for Exact<T> {
    type Target = T;

    fn deref(&self) -> &T {
        &self.value
    }
}

impl<T> DerefMut for Exact<T> {
    /// The kept text stays: only the numbers the value still holds take its digits.
    fn deref_mut(&mut self) -> &mut T {
        &mut self.value
    }
}

impl<T: JsonbColumn + PartialEq> PartialEq for Exact<T> {
    /// jsonb equality: numbers compare by value, so scale does not count (`1.50 = 1.5`), but
    /// every kept digit does (`98765432109876543210 != 98765432109876543211`, though both read
    /// as one f64).
    fn eq(&self, other: &Self) -> bool {
        // Equal values are equal jsonb; unequal ones may still be (`1` and `1.0`).
        if self.text.is_none() && other.text.is_none() && self.value == other.value {
            return true;
        }
        same_jsonb(self.kept(), &self.value, other.kept(), &other.value)
            .unwrap_or_else(|| self.value == other.value)
    }
}

impl<T: JsonbColumn + PartialEq> PartialEq<T> for Exact<T> {
    fn eq(&self, other: &T) -> bool {
        if self.text.is_none() && self.value == *other {
            return true;
        }
        same_jsonb(self.kept(), &self.value, None, other).unwrap_or_else(|| self.value == *other)
    }
}

/// Whether two sides are jsonb-equal, by their least-scale texts (`1.00 = 1`); a side with no
/// kept text is its value as it prints. `None` when a side does not reparse as jsonb.
fn same_jsonb<T: JsonbColumn>(
    a: Option<Jsonb>,
    a_value: &T,
    b: Option<Jsonb>,
    b_value: &T,
) -> Option<bool> {
    let text = |kept: Option<Jsonb>, value: &T| {
        kept.or_else(|| pg_jsonb::parse(&value.render()))
            .map(least_scale)
    };
    Some(text(a, a_value)? == text(b, b_value)?)
}

impl<T: JsonbColumn> Serialize for Exact<T> {
    /// The value, or, while it holds a kept number, its jsonb text with the kept digits.
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self.kept() {
            Some(kept) => RawValue::from_string(kept.text())
                .map_err(S::Error::custom)?
                .serialize(s),
            None => self.value.serialize(s),
        }
    }
}

impl<'de, T: JsonbColumn> Deserialize<'de> for Exact<T> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let raw = Box::<RawValue>::deserialize(d)?;
        let value = serde_json::from_str::<T>(raw.get())
            .map_err(D::Error::custom)?
            .ordered();
        Ok(Self::with_text(value, raw.get()))
    }
}

#[cfg(test)]
#[path = "jsonb_exact_tests.rs"]
mod tests;
