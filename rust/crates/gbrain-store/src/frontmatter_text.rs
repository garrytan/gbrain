//! `frontmatter::text` and `frontmatter ->> key` with the number digits Postgres prints.
//!
//! `jsonb` stores a number as `numeric`, which keeps the digits of the literal: `1.50` prints
//! `1.50` and a 21-digit integer prints every digit. A `serde_json::Value` keeps an `f64`
//! (`1.5`, `123456789012345680000`), so a page or version seeded from Postgres would print other
//! text than Postgres does. The seed keeps the text Postgres printed beside the value
//! (`frontmatter_text` of [`PageRecord`] and [`VersionRecord`]), only when it differs from the
//! text of the value, and the readers here print from it.
//!
//! A write that sets the frontmatter clears the kept text, as the written JSON has the digits of
//! its value (Postgres stores what the caller sent). As a guard, the kept text is used only while
//! it still reads as the stored value: a write that changed a value and kept stale text prints
//! the value's text, never the old digits.

use serde_json::{Map, Value};

use crate::cli_reads::pg_jsonb::{self, Jsonb};
use crate::cli_reads::pg_text::{fm_text, jsonb_text};
use crate::pages::{PageRecord, VersionRecord};

/// The text to keep beside a frontmatter object seeded from `raw`: Postgres's `jsonb::text` of
/// `raw`, or None when the text of `frontmatter` is the same (the common case, so a record keeps
/// its stored form) or `raw` is not JSON the reader takes.
pub(crate) fn kept_text(raw: &str, frontmatter: &Map<String, Value>) -> Option<String> {
    let kept = pg_jsonb::parse(raw)?.text();
    (kept != object_text(frontmatter)).then_some(kept)
}

/// The kept text parsed, while it still reads as `frontmatter`.
fn live(kept: Option<&str>, frontmatter: &Map<String, Value>) -> Option<Jsonb> {
    let parsed = pg_jsonb::parse(kept?)?;
    let Jsonb::Object(entries) = &parsed else {
        return None;
    };
    same_object(entries, frontmatter).then_some(parsed)
}

/// True when the kept jsonb value reads as `value`. A number matches the `f64` it rounds to, to
/// within a few units in the last place: the stored `f64` went through `serde_json`'s parse
/// and its own write and read, which can each move a long literal by one unit.
fn same(kept: &Jsonb, value: &Value) -> bool {
    match (kept, value) {
        (Jsonb::Null, Value::Null) => true,
        (Jsonb::Bool(a), Value::Bool(b)) => a == b,
        (Jsonb::String(a), Value::String(b)) => a == b,
        (Jsonb::Number(text), Value::Number(n)) => {
            let (Ok(a), Some(b)) = (text.parse::<f64>(), n.as_f64()) else {
                return false;
            };
            a == b || (a - b).abs() <= a.abs().max(b.abs()) * 4.0 * f64::EPSILON
        }
        (Jsonb::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(x, y)| same(x, y))
        }
        (Jsonb::Object(entries), Value::Object(map)) => same_object(entries, map),
        _ => false,
    }
}

fn same_object(entries: &[(String, Jsonb)], map: &Map<String, Value>) -> bool {
    entries.len() == map.len()
        && entries
            .iter()
            .all(|(k, v)| map.get(k).is_some_and(|value| same(v, value)))
}

fn object_text(frontmatter: &Map<String, Value>) -> String {
    jsonb_text(&Value::Object(frontmatter.clone()))
}

/// `frontmatter::text`.
fn text(kept: Option<&str>, frontmatter: &Map<String, Value>) -> String {
    live(kept, frontmatter).map_or_else(|| object_text(frontmatter), |parsed| parsed.text())
}

/// `frontmatter ->> key`: a string as is, JSON null or a missing key as None, anything else as
/// its jsonb text.
pub(crate) fn arrow(
    kept: Option<&str>,
    frontmatter: &Map<String, Value>,
    key: &str,
) -> Option<String> {
    // A missing key, null, boolean or string reads the same from the value; only numbers and
    // nested values need the kept digits.
    if kept.is_none()
        || matches!(
            frontmatter.get(key),
            None | Some(Value::Null | Value::Bool(_) | Value::String(_))
        )
    {
        return fm_text(frontmatter, key);
    }
    let Some(parsed) = live(kept, frontmatter) else {
        return fm_text(frontmatter, key);
    };
    match parsed.get(key)? {
        Jsonb::Null => None,
        Jsonb::String(s) => Some(s.clone()),
        other => Some(other.text()),
    }
}

/// True when `kept` may be stored beside `frontmatter`: none, or text that still reads as it.
pub(crate) fn kept_is_live(kept: Option<&str>, frontmatter: &Map<String, Value>) -> bool {
    kept.is_none() || live(kept, frontmatter).is_some()
}

/// True when two frontmatter objects are equal as Postgres compares `jsonb` (`IS DISTINCT FROM`,
/// the change checks of a write): numbers by their exact value, so `1.50` equals `1.5` but two
/// 21-digit integers that round to the same `f64` differ. Top-level `skip` keys are left out.
/// When neither side keeps digits this is the plain value comparison it always was.
pub(crate) fn same_value(
    a: (Option<&str>, &Map<String, Value>),
    b: (Option<&str>, &Map<String, Value>),
    skip: &[&str],
) -> bool {
    let (live_a, live_b) = (live(a.0, a.1), live(b.0, b.1));
    if live_a.is_none() && live_b.is_none() {
        let without = |map: &Map<String, Value>| {
            let mut map = map.clone();
            for key in skip {
                map.shift_remove(*key);
            }
            map
        };
        let equal = if skip.is_empty() {
            a.1 == b.1
        } else {
            without(a.1) == without(b.1)
        };
        // Equal values are equal jsonb; unequal ones may still be (`1` and `1.0`).
        if equal {
            return true;
        }
    }
    let exact = |parsed: Option<Jsonb>, map: &Map<String, Value>| {
        let parsed = parsed.or_else(|| pg_jsonb::parse(&object_text(map)));
        match parsed {
            Some(Jsonb::Object(entries)) => Some(Jsonb::Object(
                entries
                    .into_iter()
                    .filter(|(k, _)| !skip.contains(&k.as_str()))
                    .map(|(k, v)| (k, unscaled(v)))
                    .collect(),
            )),
            _ => None,
        }
    };
    let (x, y) = (exact(live_a, a.1), exact(live_b, b.1));
    x.is_some() && x == y
}

/// A jsonb value with each number's trailing fraction zeros dropped: `numeric` equality ignores
/// the scale (`1.50 = 1.5`, `0.0 = 0`).
fn unscaled(value: Jsonb) -> Jsonb {
    match value {
        Jsonb::Number(n) if n.contains('.') => {
            let n = n.trim_end_matches('0').trim_end_matches('.');
            Jsonb::Number(if n == "-0" {
                "0".to_owned()
            } else {
                n.to_owned()
            })
        }
        Jsonb::Array(items) => Jsonb::Array(items.into_iter().map(unscaled).collect()),
        Jsonb::Object(entries) => {
            Jsonb::Object(entries.into_iter().map(|(k, v)| (k, unscaled(v))).collect())
        }
        other => other,
    }
}

/// The kept text of `new` after an in-place edit of `old`: the kept entry for each key the edit
/// did not write, the value's own text for the keys in `set`. None when that text is the value's
/// own.
fn patched(
    kept: Option<&str>,
    old: &Map<String, Value>,
    new: &Map<String, Value>,
    set: &[&str],
) -> Option<String> {
    let Jsonb::Object(entries) = live(kept, old)? else {
        return None;
    };
    let entries: std::collections::HashMap<&str, &Jsonb> =
        entries.iter().map(|(k, v)| (k.as_str(), v)).collect();
    let mut out = Vec::with_capacity(new.len());
    for (key, value) in new {
        let entry = match entries.get(key.as_str()).copied() {
            Some(entry) if !set.contains(&key.as_str()) && same(entry, value) => entry.clone(),
            _ => pg_jsonb::parse(&jsonb_text(value))?,
        };
        out.push((key.clone(), entry));
    }
    // Re-parse to put the keys in `jsonb` order.
    let text = pg_jsonb::parse(&Jsonb::Object(out).text())?.text();
    (text != object_text(new)).then_some(text)
}

impl PageRecord {
    /// `pages.frontmatter::text`.
    pub(crate) fn frontmatter_text(&self) -> String {
        text(self.frontmatter_text.as_deref(), &self.frontmatter)
    }

    /// `pages.frontmatter ->> key`.
    pub(crate) fn fm_text(&self, key: &str) -> Option<String> {
        arrow(self.frontmatter_text.as_deref(), &self.frontmatter, key)
    }

    /// Sets the frontmatter a write sends, which drops the kept text.
    pub(crate) fn set_frontmatter(&mut self, frontmatter: Map<String, Value>) {
        self.frontmatter = frontmatter;
        self.frontmatter_text = None;
    }

    /// Sets the frontmatter of an in-place edit (`frontmatter - keys`, `frontmatter || entries`):
    /// each entry the edit left as it was keeps its kept digits, as Postgres edits the stored
    /// `jsonb` and never re-reads the untouched numbers. `set` are the keys the edit wrote.
    pub(crate) fn patch_frontmatter(&mut self, frontmatter: Map<String, Value>, set: &[&str]) {
        self.frontmatter_text = patched(
            self.frontmatter_text.as_deref(),
            &self.frontmatter,
            &frontmatter,
            set,
        );
        self.frontmatter = frontmatter;
    }
}

impl VersionRecord {
    /// `page_versions.frontmatter::text`.
    pub(crate) fn frontmatter_text(&self) -> String {
        text(self.frontmatter_text.as_deref(), &self.frontmatter)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn seeded(raw: &str) -> (Map<String, Value>, Option<String>) {
        let Value::Object(map) = serde_json::from_str::<Value>(raw).unwrap() else {
            panic!("not an object");
        };
        let kept = kept_text(raw, &map);
        (map, kept)
    }

    #[test]
    fn canonical_text_keeps_nothing() {
        let (map, kept) = seeded(r#"{"a": 1, "b": "x", "c": [1.5, null]}"#);
        assert_eq!(kept, None);
        assert_eq!(
            text(kept.as_deref(), &map),
            r#"{"a": 1, "b": "x", "c": [1.5, null]}"#
        );
    }

    #[test]
    fn stale_text_falls_back_to_the_value() {
        let (mut map, kept) = seeded(r#"{"n": 1.50}"#);
        assert_eq!(kept.as_deref(), Some(r#"{"n": 1.50}"#));
        map.insert("n".into(), json!(2.5));
        assert!(!kept_is_live(kept.as_deref(), &map));
        assert_eq!(text(kept.as_deref(), &map), r#"{"n": 2.5}"#);
        assert_eq!(arrow(kept.as_deref(), &map, "n").as_deref(), Some("2.5"));
    }

    #[test]
    fn same_value_compares_numbers_as_numeric_does() {
        let (a, a_kept) = seeded(r#"{"id": 100000000000000000001, "n": 1.50, "at": 1}"#);
        let (b, b_kept) = seeded(r#"{"id": 100000000000000000002, "n": 1.5, "at": 2}"#);
        assert_eq!(a.get("id"), b.get("id"), "the two ids round to one f64");
        assert!(!same_value(
            (a_kept.as_deref(), &a),
            (b_kept.as_deref(), &b),
            &["at"]
        ));
        let (c, c_kept) = seeded(r#"{"id": 100000000000000000001, "n": 1.5, "at": 3}"#);
        assert!(same_value(
            (a_kept.as_deref(), &a),
            (c_kept.as_deref(), &c),
            &["at"]
        ));
        assert!(!same_value(
            (a_kept.as_deref(), &a),
            (c_kept.as_deref(), &c),
            &[]
        ));
        assert!(!same_value((a_kept.as_deref(), &a), (None, &a), &[]));
        let (z, z_kept) = seeded(r#"{"z": -0.0}"#);
        assert!(same_value(
            (z_kept.as_deref(), &z),
            (None, &serde_json::from_str(r#"{"z": 0}"#).unwrap()),
            &[]
        ));
    }

    #[test]
    fn arrow_reads_strings_nulls_and_nested_values() {
        let (map, kept) = seeded(r#"{"n": 1.50, "s": "a\"b", "z": null, "o": {"b": 1.0}}"#);
        assert_eq!(arrow(kept.as_deref(), &map, "s").as_deref(), Some("a\"b"));
        assert_eq!(arrow(kept.as_deref(), &map, "z"), None);
        assert_eq!(arrow(kept.as_deref(), &map, "missing"), None);
        assert_eq!(
            arrow(kept.as_deref(), &map, "o").as_deref(),
            Some(r#"{"b": 1.0}"#)
        );
    }
}
