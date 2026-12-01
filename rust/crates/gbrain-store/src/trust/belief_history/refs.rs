//! The pages a belief event names, read by the grammar its writers use (docs/designs/rust-engine/multi-user-server.md, "The pages a
//! belief event names"), never by scanning text. A reference is one of two forms:
//! - `L:<uuid>`, a page lifetime;
//! - `S:<incarnation>:<slug>`, a page with no lifetime: the incarnation is a uuid of 36 characters, then a colon, then the rest of the
//!   text is the slug whole (it may be empty, may hold a quote, a colon or a backslash, and has no length limit).
//!
//! A reference is parsed from the one string that holds it, so it gives exactly one slug, however long the slug is and whatever it
//! holds. The fields an event carries them in are the fixed list below; a field outside the list holds free text and is not read.
//! An event that does not parse by this grammar names pages that cannot be checked, so the caller hides it.
//!
//! - subject key (a JSON array, by its first element): `["p", ref]`, `["f", ref, version, fingerprint, visibility]`,
//!   `["t", ref, claim, ordinal]`, `["h", ref, kind, fingerprint]`, `["o", entity, dimension, value, origin|null, from|null]`,
//!   `["l", from, to, type, source|null, origin|null]`, `["lt", <an "l" array>, kind, occurred, producer]` and `["coverage"]`.
//! - value: an object or null; for a fact, `entity` is a reference or null.
//! - cause: `replaces`, `replaced_by` and `from_key` are subject keys, `inputs` is a list of objects whose `subject_key` is a subject
//!   key, `from_lifetime` is a uuid (a page lifetime), and `label` names pages by slug: `subject_slug`, `entity_slug` and `slug` in
//!   the event's own source, `from`, `to` and `origin` as `[source id, slug]`.

use serde_json::Value;

/// A page an event names by reference.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum PageRef {
    /// A page lifetime, as the lower-cased uuid.
    Lifetime(String),
    /// A page with no lifetime: the lower-cased incarnation, and the slug whole.
    Slug { incarnation: String, slug: String },
}

/// Everything an event names, by the grammar.
#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct Named {
    /// The pages named by reference (subject key, value, cause).
    pub refs: Vec<PageRef>,
    /// The slugs its label names in its own source (`subject_slug`, `entity_slug`, `slug`), and which of them is the entity.
    pub own_slugs: Vec<String>,
    pub entity_slug: Option<String>,
    /// The `[source id, slug]` pairs its label names (`from`, `to`, `origin`).
    pub label_pages: Vec<(String, String)>,
}

/// Whether the text is a uuid: 8-4-4-4-12 hex digits.
fn is_uuid(text: &str) -> bool {
    let b = text.as_bytes();
    b.len() == 36
        && b.iter().enumerate().all(|(i, c)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                *c == b'-'
            } else {
                c.is_ascii_hexdigit()
            }
        })
}

/// One reference: the whole string is `L:<uuid>` or `S:<incarnation>:<slug>`.
pub(super) fn parse_ref(text: &str) -> Option<PageRef> {
    if let Some(lifetime) = text.strip_prefix("L:") {
        return is_uuid(lifetime).then(|| PageRef::Lifetime(lifetime.to_ascii_lowercase()));
    }
    let rest = text.strip_prefix("S:")?;
    let incarnation = rest.get(..36)?;
    if !is_uuid(incarnation) || rest.as_bytes().get(36) != Some(&b':') {
        return None;
    }
    Some(PageRef::Slug {
        incarnation: incarnation.to_ascii_lowercase(),
        slug: rest[37..].to_owned(),
    })
}

/// A reference that is a text, or null when `or_null`.
fn ref_at(part: Option<&Value>, or_null: bool, out: &mut Vec<PageRef>) -> Option<()> {
    match part? {
        Value::Null if or_null => Some(()),
        Value::String(text) => {
            out.push(parse_ref(text)?);
            Some(())
        }
        _ => None,
    }
}

fn text_at(part: Option<&Value>, or_null: bool) -> Option<()> {
    match part? {
        Value::Null if or_null => Some(()),
        Value::String(_) => Some(()),
        _ => None,
    }
}

/// The references of a subject key held as a parsed array (`inside` when it is the link of a transition).
fn array_refs(parts: &Value, inside: bool, out: &mut Vec<PageRef>) -> Option<()> {
    let a = parts.as_array()?;
    let tag = a.first()?.as_str()?;
    let arity = |n: usize| (a.len() == n).then_some(());
    match tag {
        "coverage" => arity(1),
        "p" => {
            arity(2)?;
            ref_at(a.get(1), false, out)
        }
        "f" => {
            arity(5)?;
            ref_at(a.get(1), false, out)
        }
        "t" => {
            arity(4)?;
            ref_at(a.get(1), false, out)
        }
        "h" => {
            arity(4)?;
            ref_at(a.get(1), false, out)
        }
        "o" => {
            arity(6)?;
            ref_at(a.get(1), false, out)?;
            ref_at(a.get(4), true, out)
        }
        "l" => {
            arity(6)?;
            ref_at(a.get(1), false, out)?;
            ref_at(a.get(2), false, out)?;
            text_at(a.get(4), true)?;
            ref_at(a.get(5), true, out)
        }
        "lt" if !inside => {
            arity(5)?;
            let link = a.get(1)?;
            if link.as_array()?.first()?.as_str() != Some("l") {
                return None;
            }
            array_refs(link, true, out)
        }
        _ => None,
    }
}

/// The references of a subject key text; `None` when the text is not a key by the grammar.
pub(super) fn key_refs(key: &str) -> Option<Vec<PageRef>> {
    let parsed: Value = serde_json::from_str(key).ok()?;
    let mut out = Vec::new();
    array_refs(&parsed, false, &mut out)?;
    Some(out)
}

/// A cause field that is absent or null, or else the value.
fn present<'a>(cause: &'a Value, field: &str) -> Option<&'a Value> {
    cause.get(field).filter(|v| !v.is_null())
}

fn cause_refs(cause: &Value, named: &mut Named) -> Option<()> {
    if !cause.is_object() {
        return None;
    }
    for field in ["replaces", "replaced_by", "from_key"] {
        if let Some(key) = present(cause, field) {
            named.refs.extend(key_refs(key.as_str()?)?);
        }
    }
    if let Some(inputs) = present(cause, "inputs") {
        for input in inputs.as_array()? {
            let key = input.as_object()?.get("subject_key")?.as_str()?;
            named.refs.extend(key_refs(key)?);
        }
    }
    if let Some(lifetime) = present(cause, "from_lifetime") {
        let lifetime = lifetime.as_str()?;
        if !is_uuid(lifetime) {
            return None;
        }
        named
            .refs
            .push(PageRef::Lifetime(lifetime.to_ascii_lowercase()));
    }
    if let Some(label) = present(cause, "label") {
        let label = label.as_object()?;
        for field in ["subject_slug", "entity_slug", "slug"] {
            if let Some(slug) = label.get(field).filter(|v| !v.is_null()) {
                let slug = slug.as_str()?.to_owned();
                if field == "entity_slug" {
                    named.entity_slug = Some(slug.clone());
                }
                named.own_slugs.push(slug);
            }
        }
        for field in ["from", "to", "origin"] {
            if let Some(pair) = label.get(field).filter(|v| !v.is_null()) {
                let pair = pair.as_array()?;
                if pair.len() != 2 {
                    return None;
                }
                named
                    .label_pages
                    .push((pair[0].as_str()?.to_owned(), pair[1].as_str()?.to_owned()));
            }
        }
    }
    Some(())
}

/// Every page the event names, by the grammar; `None` when its key, value or cause does not parse by it.
pub(super) fn named_pages(
    subject_kind: &str,
    subject_key: &str,
    value: Option<&Value>,
    cause: &Value,
) -> Option<Named> {
    let mut named = Named {
        refs: key_refs(subject_key)?,
        ..Named::default()
    };
    match value {
        None | Some(Value::Null) => {}
        Some(Value::Object(fields)) => {
            if subject_kind == "fact"
                && let Some(entity) = fields.get("entity").filter(|v| !v.is_null())
            {
                named.refs.push(parse_ref(entity.as_str()?)?);
            }
        }
        Some(_) => return None,
    }
    cause_refs(cause, &mut named)?;
    Some(named)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const INC: &str = "7da4f4ad-b08d-4744-8e03-ba552aac0348";
    const LT: &str = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";

    fn slug(text: &str) -> PageRef {
        PageRef::Slug {
            incarnation: INC.to_owned(),
            slug: text.to_owned(),
        }
    }

    #[test]
    fn a_reference_is_one_slug_whole_whatever_it_holds() {
        for hostile in [
            "notes/a\"b",
            "notes/a\\b",
            "notes/a\\\"b\\\\",
            "notes/a:b:c",
            "",
            "\"",
            "S:7da4f4ad-b08d-4744-8e03-ba552aac0348:inner",
        ] {
            let text = format!("S:{INC}:{hostile}");
            assert_eq!(parse_ref(&text), Some(slug(hostile)), "{hostile:?}");
            // As a key, a value and a cause hold it: one reference each, whatever escaping the JSON added.
            let key = json!(["f", text, 2, "fp", "world"]).to_string();
            assert_eq!(key_refs(&key), Some(vec![slug(hostile)]));
            let value = json!({ "entity": text });
            assert_eq!(
                named_pages("fact", &key, Some(&value), &json!({})).map(|n| n.refs),
                Some(vec![slug(hostile), slug(hostile)])
            );
            let cause = json!({ "from_key": key });
            assert_eq!(
                named_pages("fact", &key, None, &cause).map(|n| n.refs),
                Some(vec![slug(hostile), slug(hostile)])
            );
        }
    }

    #[test]
    fn a_slug_longer_than_any_cut_is_named_whole() {
        let long = format!("notes/{}", "x".repeat(100_000));
        let key = json!([
            "l",
            format!("L:{LT}"),
            format!("S:{INC}:{long}"),
            "mentions",
            null,
            null
        ])
        .to_string();
        assert_eq!(
            key_refs(&key),
            Some(vec![PageRef::Lifetime(LT.to_owned()), slug(&long)])
        );
    }

    #[test]
    fn quotes_and_markers_in_free_text_name_no_page() {
        // One ref, then many quotes and many marker look-alikes in the text of a fact and a cause note: they are not read.
        let text = format!(
            "S:{INC}:notes/a {}{}",
            "\"".repeat(32_768),
            "S:".repeat(1000)
        );
        let value = json!({ "fact": text, "entity": format!("S:{INC}:notes/a") });
        let cause = json!({ "op": "put_page", "note": text, "context": text });
        let key = json!(["f", format!("L:{LT}"), 2, "fp", "world"]).to_string();
        let named = named_pages("fact", &key, Some(&value), &cause).unwrap();
        assert_eq!(named.refs.len(), 2);
        assert_eq!(named.refs[1], slug("notes/a"));
    }

    #[test]
    fn each_key_tag_names_its_pages() {
        let l = format!("L:{LT}");
        let s = format!("S:{INC}:notes/a");
        let refs = |key: Value| key_refs(&key.to_string());
        assert_eq!(refs(json!(["coverage"])), Some(vec![]));
        assert_eq!(
            refs(json!(["p", l])),
            Some(vec![PageRef::Lifetime(LT.into())])
        );
        assert_eq!(
            refs(json!(["t", l, "claim", 0])),
            Some(vec![PageRef::Lifetime(LT.into())])
        );
        assert_eq!(
            refs(json!(["h", s, "kind", "fp"])),
            Some(vec![slug("notes/a")])
        );
        assert_eq!(
            refs(json!(["o", l, "dim", "vh", s, null])),
            Some(vec![PageRef::Lifetime(LT.into()), slug("notes/a")])
        );
        assert_eq!(
            refs(json!(["o", s, "dim", "vh", null, null])),
            Some(vec![slug("notes/a")])
        );
        let link = json!(["l", l, s, "mentions", "src", s]);
        assert_eq!(
            refs(link.clone()),
            Some(vec![
                PageRef::Lifetime(LT.into()),
                slug("notes/a"),
                slug("notes/a")
            ])
        );
        assert_eq!(
            refs(json!(["lt", link, "kind", "2026-01-01", "producer"])),
            Some(vec![
                PageRef::Lifetime(LT.into()),
                slug("notes/a"),
                slug("notes/a")
            ])
        );
    }

    #[test]
    fn a_key_that_does_not_parse_by_the_grammar_names_nothing_checkable() {
        let l = format!("L:{LT}");
        for bad in [
            "not json".to_owned(),
            "\"a string\"".to_owned(),
            "[]".to_owned(),
            "[1]".to_owned(),
            json!(["x", l]).to_string(),
            json!(["p"]).to_string(),
            json!(["p", l, "extra"]).to_string(),
            json!(["p", "notes/a"]).to_string(),
            json!(["p", "L:not-a-uuid"]).to_string(),
            json!(["p", format!("S:{INC}")]).to_string(),
            json!(["p", format!("S:{INC}x")]).to_string(),
            json!(["p", format!("S:short:notes/a")]).to_string(),
            json!(["p", null]).to_string(),
            json!(["f", 7, 2, "fp", "world"]).to_string(),
            json!(["o", l, "dim", "vh", "notes/a", null]).to_string(),
            json!(["l", l, l, "t", 5, null]).to_string(),
            json!(["lt", ["p", l], "k", "d", "p"]).to_string(),
            json!([
                "lt",
                ["lt", ["l", l, l, "t", null, null], "k", "d", "p"],
                "k",
                "d",
                "p"
            ])
            .to_string(),
            json!(["coverage", 1]).to_string(),
        ] {
            assert_eq!(key_refs(&bad), None, "{bad}");
        }
    }

    #[test]
    fn a_value_and_a_cause_that_do_not_parse_name_nothing_checkable() {
        let key = json!(["p", format!("L:{LT}")]).to_string();
        let ok = json!({ "op": "put_page" });
        assert!(named_pages("fact", &key, Some(&json!("text")), &ok).is_none());
        assert!(named_pages("fact", &key, Some(&json!({ "entity": 5 })), &ok).is_none());
        assert!(named_pages("fact", &key, Some(&json!({ "entity": "notes/a" })), &ok).is_none());
        // Only a fact's `entity` is a reference.
        assert!(named_pages("take", &key, Some(&json!({ "entity": "free text" })), &ok).is_some());
        for bad in [
            json!("text"),
            json!({ "from_key": 5 }),
            json!({ "from_key": "not a key" }),
            json!({ "replaces": "[\"p\"]" }),
            json!({ "inputs": "x" }),
            json!({ "inputs": [5] }),
            json!({ "inputs": [{ "subject_key": "bad" }] }),
            json!({ "from_lifetime": "x" }),
            json!({ "label": "x" }),
            json!({ "label": { "from": ["a"] } }),
            json!({ "label": { "from": ["a", 5] } }),
            json!({ "label": { "slug": 5 } }),
        ] {
            assert!(named_pages("fact", &key, None, &bad).is_none(), "{bad}");
        }
        let cause = json!({
            "replaces": json!(["f", format!("S:{INC}:notes/a"), 2, "fp", "world"]).to_string(),
            "replaced_by": json!(["p", format!("L:{LT}")]).to_string(),
            "inputs": [{ "subject_key": json!(["p", format!("L:{LT}")]).to_string(), "event_key": null }],
            "from_lifetime": LT,
            "label": { "subject_slug": "a", "entity_slug": "b", "slug": "c", "from": ["s1", "x"], "to": ["s2", "y"], "origin": null },
            "row": "facts:12", "run": "r", "note": format!("S:{INC}:hidden"),
        });
        let named = named_pages("fact", &key, None, &cause).unwrap();
        assert_eq!(
            named.refs,
            vec![
                PageRef::Lifetime(LT.into()),
                slug("notes/a"),
                PageRef::Lifetime(LT.into()),
                PageRef::Lifetime(LT.into()),
                PageRef::Lifetime(LT.into()),
            ]
        );
        assert_eq!(named.own_slugs, vec!["a", "b", "c"]);
        assert_eq!(named.entity_slug.as_deref(), Some("b"));
        assert_eq!(
            named.label_pages,
            vec![
                ("s1".to_owned(), "x".to_owned()),
                ("s2".to_owned(), "y".to_owned())
            ]
        );
    }
}
