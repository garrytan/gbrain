//! The pages a belief event names, read by the grammar its writers use (docs/designs/rust-engine/multi-user-server.md, "The pages a
//! belief event names"), never by scanning text. A reference is one of two forms:
//! - `L:<uuid>`, a page lifetime;
//! - `S:<incarnation>:<slug>`, a page with no lifetime: the incarnation is a uuid of 36 characters, then a colon, then the rest of the
//!   text is the slug whole (it may be empty, may hold a quote, a colon or a backslash, and has no length limit).
//!
//! A reference is parsed from the one string that holds it, so it gives exactly one slug, however long the slug is and whatever it
//! holds. Which fields an event may carry, and what each is, is the allowlist table in `table.rs`, by the event's subject kind and
//! event type: an event of a kind the table does not list, one that carries a field the table does not list for its kind, or one whose
//! value or cause is not an object, names pages that cannot be checked, so the caller hides it. Free text is never read for a page.
//!
//! - subject key (a JSON array, by its first element): `["p", ref]`, `["f", ref, version, fingerprint, visibility]`,
//!   `["t", ref, claim, ordinal]`, `["o", entity, dimension, value, origin|null, from|null]`,
//!   `["l", from, to, type, source|null, origin|null]`, `["lt", <an "l" array>, kind, occurred, producer]` and `["coverage"]`.
//!   A key of a hold (`["h", ref, kind, fingerprint]`, whose fingerprint is a hash of held text) names nothing a remote caller may read.
//! - a value or cause field is read by its class in the table: a lifetime (a uuid), a reference, a subject key, a slug in the event's
//!   own source (a fact label's `entity_slug` also as a bare entity name), a list of slugs, or a `[source id, slug]` pair.

use super::table::{self, Class, Field, Fields};
use serde_json::{Map, Value};

/// A page an event names by reference.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(super) enum PageRef {
    /// A page lifetime, as the lower-cased uuid.
    Lifetime(String),
    /// A page with no lifetime: the lower-cased incarnation, and the slug whole.
    Slug { incarnation: String, slug: String },
}

/// A fact or a take another subject's key names (`inputs[].subject_key`, `replaces`, `replaced_by`, `from_key`): it is read only when
/// the subject is one the caller may read at its OWN visibility, which the key itself holds (a fact key says `world` or `private`
/// and carries the claim's fingerprint) beyond the page it lies on. A key of a hold is never read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum NamedSubject {
    Fact {
        page: PageRef,
        fingerprint: String,
        visibility: Value,
    },
    Take {
        page: PageRef,
        key: String,
    },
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
    /// The facts and takes its value and cause name by key (not the event's own subject, which the event's own rules judge).
    pub subjects: Vec<NamedSubject>,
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
fn array_refs(
    parts: &Value,
    inside: bool,
    out: &mut Vec<PageRef>,
    text: &str,
    mut subjects: Option<&mut Vec<NamedSubject>>,
) -> Option<()> {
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
            let fingerprint = a.get(3)?.as_str()?;
            ref_at(a.get(1), false, out)?;
            if let (Some(subjects), Some(page)) = (subjects.as_mut(), out.last()) {
                subjects.push(NamedSubject::Fact {
                    page: page.clone(),
                    fingerprint: fingerprint.to_owned(),
                    visibility: a[4].clone(),
                });
            }
            Some(())
        }
        "t" => {
            arity(4)?;
            ref_at(a.get(1), false, out)?;
            if let (Some(subjects), Some(page)) = (subjects.as_mut(), out.last()) {
                subjects.push(NamedSubject::Take {
                    page: page.clone(),
                    key: text.to_owned(),
                });
            }
            Some(())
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
            array_refs(link, true, out, text, None)
        }
        _ => None,
    }
}

/// The references of a subject key text; `None` when the text is not a key by the grammar (a key of a hold is none).
pub(super) fn key_refs(key: &str) -> Option<Vec<PageRef>> {
    key_subjects(key, None)
}

/// As `key_refs`, and with `subjects` the fact or take the key names is added to it.
fn key_subjects(key: &str, subjects: Option<&mut Vec<NamedSubject>>) -> Option<Vec<PageRef>> {
    let parsed: Value = serde_json::from_str(key).ok()?;
    let mut out = Vec::new();
    array_refs(&parsed, false, &mut out, key, subjects)?;
    Some(out)
}

/// One field of an event's value or cause by its class: `None` when it is not what its class says.
fn read_field(class: Class, v: &Value, named: &mut Named) -> Option<()> {
    match class {
        Class::Own | Class::Agg | Class::Bound => {}
        Class::Hidden => return None,
        Class::Ref => named.refs.push(parse_ref(v.as_str()?)?),
        Class::Lifetime => {
            let lifetime = v.as_str()?;
            if !is_uuid(lifetime) {
                return None;
            }
            named
                .refs
                .push(PageRef::Lifetime(lifetime.to_ascii_lowercase()));
        }
        Class::Key => named
            .refs
            .extend(key_subjects(v.as_str()?, Some(&mut named.subjects))?),
        Class::Slug | Class::Eslug => {
            let slug = v.as_str()?.to_owned();
            if class == Class::Eslug {
                named.entity_slug = Some(slug.clone());
            }
            named.own_slugs.push(slug);
        }
        Class::Slugs => {
            for slug in v.as_array()? {
                named.own_slugs.push(slug.as_str()?.to_owned());
            }
        }
        Class::Pair => {
            let pair = v.as_array()?;
            if pair.len() != 2 {
                return None;
            }
            named
                .label_pages
                .push((pair[0].as_str()?.to_owned(), pair[1].as_str()?.to_owned()));
        }
    }
    Some(())
}

/// The fields of one object, each listed in `spec` and read by its class; `None` when one is not listed or not as its class says.
fn read_fields(object: &Map<String, Value>, spec: &Fields, named: &mut Named) -> Option<()> {
    for (name, v) in object {
        let field = spec.get(name)?;
        if v.is_null() {
            continue;
        }
        match field {
            Field::Leaf(class) => read_field(*class, v, named)?,
            Field::Object { list, fields } => {
                let items = if *list {
                    v.as_array()?.iter().collect()
                } else {
                    vec![v]
                };
                for item in items {
                    read_fields(item.as_object()?, fields, named)?;
                }
            }
        }
    }
    Some(())
}

/// Every page the event names, by the grammar and the table of its kind; `None` when its kind is not in the table, or its key, value
/// or cause does not parse by it, or carries a field the table does not list for the kind.
pub(super) fn named_pages(
    subject_kind: &str,
    event_type: &str,
    subject_key: &str,
    value: Option<&Value>,
    cause: &Value,
) -> Option<Named> {
    let mut named = Named {
        refs: key_refs(subject_key)?,
        ..Named::default()
    };
    // The event's own fact key says what the fact's own visibility is; one that says anything but `world` is hidden whatever the column says.
    if subject_kind == "fact" {
        let own: Value = serde_json::from_str(subject_key).ok()?;
        if own.get(0).and_then(Value::as_str) == Some("f")
            && own.get(4).and_then(Value::as_str) != Some("world")
        {
            return None;
        }
    }
    let shape = table::shape(subject_kind, event_type, value)?;
    match value {
        None | Some(Value::Null) => {}
        Some(Value::Object(fields)) => read_fields(fields, &shape.value, &mut named)?,
        Some(_) => return None,
    }
    read_fields(cause.as_object()?, &shape.cause, &mut named)?;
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
                named_pages("fact", "fact.asserted", &key, Some(&value), &json!({}))
                    .map(|n| n.refs),
                Some(vec![slug(hostile), slug(hostile)])
            );
            let cause = json!({ "from_key": key });
            assert_eq!(
                named_pages("fact", "fact.adopted", &key, None, &cause).map(|n| n.refs),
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
        // One ref, then many quotes and many marker look-alikes in the text of a fact and its context: they are not read.
        let text = format!(
            "S:{INC}:notes/a {}{}",
            "\"".repeat(32_768),
            "S:".repeat(1000)
        );
        let value = json!({ "fact": text, "context": text, "entity": format!("S:{INC}:notes/a") });
        let cause = json!({ "op": "put_page" });
        let key = json!(["f", format!("L:{LT}"), 2, "fp", "world"]).to_string();
        let named = named_pages("fact", "fact.asserted", &key, Some(&value), &cause).unwrap();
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
        assert_eq!(refs(json!(["h", s, "kind", "fp"])), None);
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

    fn page_key() -> String {
        json!(["p", format!("L:{LT}")]).to_string()
    }

    #[test]
    fn a_value_and_a_cause_that_do_not_parse_name_nothing_checkable() {
        let key = page_key();
        let ok = json!({ "op": "put_page" });
        let fact = |value: Value, cause: &Value| {
            named_pages("fact", "fact.asserted", &key, Some(&value), cause)
        };
        assert!(fact(json!("text"), &ok).is_none());
        assert!(fact(json!({ "entity": 5 }), &ok).is_none());
        assert!(fact(json!({ "entity": "notes/a" }), &ok).is_none());
        // Only a field the table says is a reference is read as one.
        assert!(
            named_pages(
                "take",
                "take.asserted",
                &key,
                Some(&json!({ "claim": "free text" })),
                &ok
            )
            .is_some()
        );
        assert!(
            named_pages(
                "take",
                "take.asserted",
                &key,
                Some(&json!({ "entity": "free text" })),
                &ok
            )
            .is_none()
        );
        for bad in [
            json!("text"),
            json!({ "replaces": 5 }),
            json!({ "replaces": "not a key" }),
            json!({ "replaces": "[\"p\"]" }),
            json!({ "label": "x" }),
            json!({ "label": { "from": ["a"] } }),
            json!({ "label": { "slug": 5 } }),
            json!({ "label": { "subject_slug": 5 } }),
        ] {
            assert!(fact(json!({ "fact": "x" }), &bad).is_none(), "{bad}");
        }
        let replaced = |cause: Value| named_pages("fact", "fact.retracted", &key, None, &cause);
        for bad in [
            json!({ "replaced_by": "not a key" }),
            json!({ "outcome": "x", "request_id": 5, "row": 5, "label": [] }),
        ] {
            assert!(replaced(bad.clone()).is_none(), "{bad}");
        }
        let adopted = |cause: Value| named_pages("fact", "fact.adopted", &key, None, &cause);
        assert!(adopted(json!({ "from_key": 5 })).is_none());
        assert!(adopted(json!({ "from_lifetime": "x" })).is_none());
        let retiered = |cause: Value| {
            named_pages(
                "fact",
                "trust.retiered",
                &key,
                Some(&json!({ "from": "a", "to": "b" })),
                &cause,
            )
        };
        for bad in [
            json!({ "inputs": "x" }),
            json!({ "inputs": [5] }),
            json!({ "inputs": [{ "subject_key": "bad" }] }),
        ] {
            assert!(retiered(bad.clone()).is_none(), "{bad}");
        }
    }

    #[test]
    fn each_class_names_its_pages() {
        let key = json!(["f", format!("L:{LT}"), 2, "fp", "world"]).to_string();
        let cause = json!({
            "op": "put_page",
            "replaces": json!(["f", format!("S:{INC}:notes/a"), 2, "fp", "world"]).to_string(),
            "label": { "subject_slug": "a", "entity_slug": "b" },
            "row": "facts:12",
        });
        let named = named_pages("fact", "fact.asserted", &key, None, &cause).unwrap();
        assert_eq!(
            named.refs,
            vec![PageRef::Lifetime(LT.into()), slug("notes/a")]
        );
        assert_eq!(named.own_slugs, vec!["a", "b"]);
        assert_eq!(named.entity_slug.as_deref(), Some("b"));
        let moved = json!({
            "op": "put_page",
            "from_key": json!(["p", format!("L:{LT}")]).to_string(),
            "from_lifetime": LT.to_uppercase(),
            "label": { "from": ["s1", "x"], "to": ["s2", "y"], "origin": null },
        });
        let named = named_pages(
            "link",
            "link.transferred",
            &key,
            Some(&json!({ "link_kind": "mentions" })),
            &moved,
        );
        // A fact key as the key of a link event still parses by the key grammar; the label of a link names pairs.
        let named = named.unwrap();
        assert_eq!(named.refs.len(), 3);
        assert_eq!(named.refs[2], PageRef::Lifetime(LT.into()));
        assert_eq!(
            named.label_pages,
            vec![
                ("s1".to_owned(), "x".to_owned()),
                ("s2".to_owned(), "y".to_owned())
            ]
        );
        let propagation = json!({ "op": "trust.propagation", "inputs": [{ "subject_key": page_key(), "event_key": "ab" }] });
        let named = named_pages(
            "fact",
            "trust.retiered",
            &key,
            Some(&json!({ "from": "a", "to": "b" })),
            &propagation,
        )
        .unwrap();
        assert_eq!(
            named.refs,
            vec![PageRef::Lifetime(LT.into()), PageRef::Lifetime(LT.into())]
        );
        let coverage = json!({ "op": "coverage.complete", "unkeyable_slugs": ["x/y"], "unbaselined_slugs": [], "certified": true });
        let named = named_pages(
            "coverage",
            "coverage.complete",
            &json!(["coverage"]).to_string(),
            None,
            &coverage,
        )
        .unwrap();
        assert_eq!(named.own_slugs, vec!["x/y"]);
    }

    #[test]
    fn a_rename_names_its_old_and_new_slug_and_the_absorbed_lifetime() {
        let key = page_key();
        let cause = json!({ "op": "sync" });
        let cheap = json!({ "old_slug": "notes/old", "new_slug": "notes/new" });
        let named = named_pages("page", "page.renamed", &key, Some(&cheap), &cause).unwrap();
        assert_eq!(named.own_slugs, vec!["notes/old", "notes/new"]);
        let absorbed =
            json!({ "old_slug": "notes/old", "new_slug": "notes/new", "absorbed_lifetime": LT });
        let named = named_pages("page", "page.renamed", &key, Some(&absorbed), &cause).unwrap();
        assert_eq!(
            named.refs,
            vec![PageRef::Lifetime(LT.into()), PageRef::Lifetime(LT.into())]
        );
        for bad in [
            json!({ "old_slug": 5 }),
            json!({ "absorbed_lifetime": "x" }),
            json!({ "old_slug": "a", "extra": 1 }),
        ] {
            assert!(
                named_pages("page", "page.renamed", &key, Some(&bad), &cause).is_none(),
                "{bad}"
            );
        }
    }

    #[test]
    fn an_event_of_an_unlisted_kind_or_with_an_unlisted_field_names_nothing_checkable() {
        let key = page_key();
        let ok = json!({ "op": "put_page" });
        // An unknown kind, a kind under the wrong subject, and a type the writers never emit.
        assert!(named_pages("fact", "fact.invented", &key, None, &ok).is_none());
        assert!(named_pages("take", "fact.asserted", &key, None, &ok).is_none());
        assert!(
            named_pages(
                "link_transition",
                "link_transition.asserted",
                &key,
                None,
                &ok
            )
            .is_none()
        );
        // A field no table row lists, in a value and in a cause.
        assert!(
            named_pages(
                "fact",
                "fact.asserted",
                &key,
                Some(&json!({ "fact": "x", "invented": 1 })),
                &ok
            )
            .is_none()
        );
        assert!(
            named_pages(
                "fact",
                "fact.asserted",
                &key,
                None,
                &json!({ "op": "put_page", "note": "x" })
            )
            .is_none()
        );
        assert!(
            named_pages(
                "fact",
                "fact.asserted",
                &key,
                None,
                &json!({ "op": "put_page", "label": { "invented": "x" } })
            )
            .is_none()
        );
        // A field of another kind: a take's weight on a fact.
        assert!(
            named_pages(
                "fact",
                "fact.asserted",
                &key,
                Some(&json!({ "weight": 1 })),
                &ok
            )
            .is_none()
        );
        // A null field is absent.
        assert!(
            named_pages(
                "fact",
                "fact.asserted",
                &key,
                Some(&json!({ "fact": null, "entity": null })),
                &ok
            )
            .is_some()
        );
    }

    #[test]
    fn a_bulk_summary_is_read_as_its_own_variant() {
        let key = page_key();
        let cause = json!({ "op": "trust_backfill", "manifest": "m" });
        let summary = json!({ "summary": true, "subjects": 3, "to": "unknown" });
        assert!(named_pages("page", "trust.retiered", &key, Some(&summary), &cause).is_some());
        // The same cause with a single-subject value lists `manifest` nowhere.
        assert!(
            named_pages(
                "page",
                "trust.retiered",
                &key,
                Some(&json!({ "from": "a", "to": "b" })),
                &cause
            )
            .is_none()
        );
        assert!(
            named_pages(
                "page",
                "trust.retiered",
                &key,
                Some(&json!({ "summary": true, "invented": 1 })),
                &cause
            )
            .is_none()
        );
    }

    #[test]
    fn a_held_event_and_a_key_of_a_hold_name_nothing_a_remote_caller_may_read() {
        let hold = json!(["h", format!("L:{LT}"), "fact", "abc"]).to_string();
        assert_eq!(key_refs(&hold), None);
        assert!(
            named_pages(
                "fact",
                "trust.held",
                &hold,
                Some(&json!({ "value_hash": "abc" })),
                &json!({ "op": "put_page", "hold": "wh1" })
            )
            .is_none()
        );
        // A key of a hold is no better in a cause than as the subject.
        let fact = json!(["f", format!("L:{LT}"), 2, "fp", "world"]).to_string();
        let cause = json!({ "op": "trust.propagation", "inputs": [{ "subject_key": hold, "event_key": "ab" }] });
        assert!(
            named_pages(
                "fact",
                "trust.retiered",
                &fact,
                Some(&json!({ "from": "a", "to": "b" })),
                &cause
            )
            .is_none()
        );
    }

    #[test]
    fn a_fact_or_take_a_value_or_cause_names_is_listed_with_its_own_key_and_a_private_own_key_hides_the_event()
     {
        let l = format!("L:{LT}");
        let own = json!(["f", l, 2, "fp0", "world"]).to_string();
        let fact = json!(["f", l, 3, "fp1", "private"]).to_string();
        let take = json!(["t", l, "claim", 0]).to_string();
        let cause = json!({ "op": "trust.propagation", "inputs": [
            { "subject_key": fact, "event_key": "ab" }, { "subject_key": take, "event_key": "cd" }] });
        let named = named_pages(
            "fact",
            "trust.retiered",
            &own,
            Some(&json!({ "from": "a", "to": "b" })),
            &cause,
        )
        .unwrap();
        assert_eq!(
            named.subjects,
            vec![
                NamedSubject::Fact {
                    page: PageRef::Lifetime(LT.into()),
                    fingerprint: "fp1".into(),
                    visibility: json!("private")
                },
                NamedSubject::Take {
                    page: PageRef::Lifetime(LT.into()),
                    key: take
                },
            ]
        );
        let private_own = json!(["f", l, 2, "fp0", "private"]).to_string();
        assert!(
            named_pages(
                "fact",
                "trust.retiered",
                &private_own,
                Some(&json!({ "from": "a", "to": "b" })),
                &cause
            )
            .is_none()
        );
    }
    #[test]
    fn an_event_that_names_another_subject_or_carries_a_hash_of_text_names_no_page_at_all() {
        let l = format!("L:{LT}");
        let own = json!(["f", l, 2, "fp0", "world"]).to_string();
        let other = json!(["f", l, 3, "fp1", "world"]).to_string();
        let ontology = json!(["o", l, "dimension", "value-hash", null, null]).to_string();
        let retier = |key: &str| json!({ "op": "trust.propagation", "inputs": [{ "subject_key": key, "event_key": "ab" }] });
        let value = json!({ "from": "a", "to": "b" });
        for key in [&other, &ontology] {
            assert!(
                named_pages("fact", "trust.retiered", &own, Some(&value), &retier(key)).is_none(),
                "{key}"
            );
        }
        assert!(
            named_pages(
                "fact",
                "fact.asserted",
                &own,
                Some(&json!({ "fact": "x" })),
                &json!({ "replaces": other })
            )
            .is_none()
        );
        assert!(
            named_pages(
                "fact",
                "fact.retracted",
                &own,
                None,
                &json!({ "replaced_by": other })
            )
            .is_none()
        );
        assert!(
            named_pages(
                "fact",
                "fact.adopted",
                &own,
                Some(&json!({ "fact": "x" })),
                &json!({ "from_key": other })
            )
            .is_none()
        );
        let page_key = json!(["p", l]).to_string();
        let summary = json!({ "summary": true, "subjects": 3, "to": { "unknown": 3 } });
        assert!(
            named_pages(
                "page",
                "trust.retiered",
                &page_key,
                Some(&summary),
                &json!({ "op": "trust_backfill", "manifest": true })
            )
            .is_none()
        );
        let released = json!({ "releases": [{ "field": "fact", "purge_request": "pr", "released_hash": "h" }] });
        assert!(
            named_pages(
                "fact",
                "redaction.released",
                &own,
                Some(&released),
                &json!({ "op": "purge_release", "released_by": "o" })
            )
            .is_none()
        );
        assert!(
            named_pages(
                "fact",
                "trust.contested",
                &own,
                None,
                &json!({ "op": "contest" })
            )
            .is_none()
        );
        // An event about its own subject alone is still named, and a page contested event too.
        assert!(
            named_pages(
                "fact",
                "fact.asserted",
                &own,
                Some(&json!({ "fact": "x" })),
                &json!({ "op": "put_page" })
            )
            .is_some()
        );
        assert!(
            named_pages(
                "page",
                "trust.contested",
                &page_key,
                None,
                &json!({ "op": "contest" })
            )
            .is_some()
        );
    }
}
