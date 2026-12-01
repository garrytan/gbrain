//! The pages a page or link belief event names, read by the grammar its writers use (docs/designs/rust-engine/multi-user-server.md, "The
//! pages a belief event names"), never by scanning text. A reference is one of two forms:
//! - `L:<uuid>`, a page lifetime;
//! - `S:<incarnation>:<slug>`, a page with no lifetime: the incarnation is a uuid of 36 characters, then a colon, then the rest of the
//!   text is the slug whole (it may be empty, may hold a quote, a colon or a backslash, and has no length limit).
//!
//! A reference is parsed from the one string that holds it, so it gives exactly one slug, however long the slug is and whatever it
//! holds. Which fields an event may carry, and what each is, is the allowlist table in `table.rs`, by the event's subject kind and
//! event type: an event of a kind the table does not list or marks `!` (every fact, take, coverage, summary and release event), one that
//! carries a field the table does not list for its kind, or one whose value or cause is not an object, names pages that cannot be checked,
//! so the caller hides it. Free text is never read for a page.
//!
//! - subject key (a JSON array, by its first element): a page key `["p", ref]`, a link key `["l", from, to, type, source|null, origin|null]`
//!   and a transition key `["lt", <an "l" array>, kind, occurred, producer]`. The key of a fact, a take, an ontology row, a hold or
//!   coverage (`f`, `t`, `o`, `h`, `coverage`) is no key a remote read parses: its event is hidden.
//! - a value or cause field is read by its class in the table: a lifetime (a uuid), a slug that must name a live page, or a
//!   `[source id, slug]` pair, which is read at its place: a link's `label.from`, `label.to` and `label.origin` are the pages the key names
//!   first, second and third, and each must be the source and slug that page holds now.

use super::table::{self, Class, Field, Fields};
use serde_json::{Map, Value};

/// A page an event names by reference.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum PageRef {
    /// A page lifetime, as the lower-cased uuid.
    Lifetime(String),
    /// A page with no lifetime: the lower-cased incarnation, and the slug whole.
    Slug { incarnation: String, slug: String },
}

/// A `[source id, slug]` pair of a link's label, with the page its key names at the same place.
#[derive(Debug, PartialEq, Eq)]
pub(super) struct LabelPage {
    pub source: String,
    pub slug: String,
    pub bound: PageRef,
}

/// Everything an event names, by the grammar.
#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct Named {
    /// The pages named by reference (subject key, value, cause).
    pub refs: Vec<PageRef>,
    /// The pages a link's label names (`from`, `to`, `origin`), each with the page its key names there.
    pub label_pages: Vec<LabelPage>,
    /// The slugs its value names that must name a page that exists now and that the caller may read (the slugs of a rename).
    pub live_slugs: Vec<String>,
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
        "p" => {
            arity(2)?;
            ref_at(a.get(1), false, out)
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

/// The references of a subject key text; `None` when the text is not a page or link key by the grammar (the key of a fact, a take, a hold
/// or coverage is none).
pub(super) fn key_refs(key: &str) -> Option<Vec<PageRef>> {
    let parsed: Value = serde_json::from_str(key).ok()?;
    let mut out = Vec::new();
    array_refs(&parsed, false, &mut out)?;
    Some(out)
}

/// The place of a link's label pages among the references of its key: the first, second and third.
fn label_place(path: &str) -> Option<usize> {
    match path {
        "label.from" => Some(0),
        "label.to" => Some(1),
        "label.origin" => Some(2),
        _ => None,
    }
}

/// One field of an event's value or cause by its class: `None` when it is not what its class says.
fn read_field(
    class: Class,
    v: &Value,
    named: &mut Named,
    path: &str,
    key_refs: &[PageRef],
) -> Option<()> {
    match class {
        Class::Own | Class::Agg => {}
        Class::Foreign => return None,
        Class::Lifetime => {
            let lifetime = v.as_str()?;
            if !is_uuid(lifetime) {
                return None;
            }
            named
                .refs
                .push(PageRef::Lifetime(lifetime.to_ascii_lowercase()));
        }
        Class::Live => named.live_slugs.push(v.as_str()?.to_owned()),
        Class::Pair => {
            // A pair is read only at the place of a link's label, where its key names the page: anywhere else it names no page that can
            // be checked.
            let bound = key_refs.get(label_place(path)?)?.clone();
            let pair = v.as_array()?;
            if pair.len() != 2 {
                return None;
            }
            named.label_pages.push(LabelPage {
                source: pair[0].as_str()?.to_owned(),
                slug: pair[1].as_str()?.to_owned(),
                bound,
            });
        }
    }
    Some(())
}

/// The fields of one object, each listed in `spec` and read by its class; `None` when one is not listed or not as its class says.
fn read_fields(
    object: &Map<String, Value>,
    spec: &Fields,
    named: &mut Named,
    prefix: &str,
    key_refs: &[PageRef],
) -> Option<()> {
    for (name, v) in object {
        let field = spec.get(name)?;
        if v.is_null() {
            continue;
        }
        match field {
            Field::Leaf(class) => {
                read_field(*class, v, named, &format!("{prefix}{name}"), key_refs)?
            }
            Field::Object { list, fields } => {
                let items = if *list {
                    v.as_array()?.iter().collect()
                } else {
                    vec![v]
                };
                for item in items {
                    read_fields(
                        item.as_object()?,
                        fields,
                        named,
                        &format!("{prefix}{name}."),
                        key_refs,
                    )?;
                }
            }
        }
    }
    Some(())
}

/// Every page the event names, by the grammar and the table of its kind; `None` when its kind is not in the table or is marked `!`, or
/// its key, value or cause does not parse by it, or carries a field the table does not list for the kind.
pub(super) fn named_pages(
    subject_kind: &str,
    event_type: &str,
    subject_key: &str,
    value: Option<&Value>,
    cause: &Value,
) -> Option<Named> {
    let key_refs = key_refs(subject_key)?;
    let shape = table::shape(subject_kind, event_type, value)?;
    if shape.hidden {
        return None;
    }
    let mut named = Named {
        refs: key_refs.clone(),
        ..Named::default()
    };
    match value {
        None | Some(Value::Null) => {}
        Some(Value::Object(fields)) => {
            read_fields(fields, &shape.value, &mut named, "", &key_refs)?
        }
        Some(_) => return None,
    }
    read_fields(cause.as_object()?, &shape.cause, &mut named, "", &key_refs)?;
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

    fn life() -> PageRef {
        PageRef::Lifetime(LT.to_owned())
    }

    fn page_key() -> String {
        json!(["p", format!("L:{LT}")]).to_string()
    }

    fn link_key(to: &str, origin: Option<&str>) -> String {
        json!(["l", format!("L:{LT}"), to, "mentions", null, origin]).to_string()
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
            // As a key holds it: one reference, whatever escaping the JSON added.
            let key = json!(["p", text]).to_string();
            assert_eq!(key_refs(&key), Some(vec![slug(hostile)]));
            // As the key of another subject, in a cause: the event is not read at all.
            let link = link_key(&text, None);
            let cause = json!({ "from_key": key });
            assert!(named_pages("link", "link.transferred", &link, None, &cause).is_none());
        }
    }

    #[test]
    fn a_slug_longer_than_any_cut_is_named_whole() {
        let long = format!("notes/{}", "x".repeat(100_000));
        let key = link_key(&format!("S:{INC}:{long}"), None);
        assert_eq!(key_refs(&key), Some(vec![life(), slug(&long)]));
    }

    #[test]
    fn quotes_and_markers_in_free_text_name_no_page() {
        // Many quotes and many marker look-alikes in the context of a link: they are not read.
        let text = format!(
            "S:{INC}:notes/a {}{}",
            "\"".repeat(32_768),
            "S:".repeat(1000)
        );
        let value = json!({ "context": text, "link_kind": text });
        let key = link_key(&format!("S:{INC}:notes/a"), None);
        let named = named_pages(
            "link",
            "link.asserted",
            &key,
            Some(&value),
            &json!({ "op": "put_page" }),
        )
        .unwrap();
        assert_eq!(named.refs, vec![life(), slug("notes/a")]);
    }

    #[test]
    fn each_key_tag_names_its_pages() {
        let l = format!("L:{LT}");
        let s = format!("S:{INC}:notes/a");
        let refs = |key: Value| key_refs(&key.to_string());
        assert_eq!(refs(json!(["p", l])), Some(vec![life()]));
        let link = json!(["l", l, s, "mentions", "src", s]);
        assert_eq!(
            refs(link.clone()),
            Some(vec![life(), slug("notes/a"), slug("notes/a")])
        );
        assert_eq!(
            refs(json!(["lt", link, "kind", "2026-01-01", "producer"])),
            Some(vec![life(), slug("notes/a"), slug("notes/a")])
        );
        // The key of a fact, a take, an ontology row, a hold or coverage is no key a remote read parses.
        assert_eq!(refs(json!(["coverage"])), None);
        assert_eq!(refs(json!(["t", l, "claim", 0])), None);
        assert_eq!(refs(json!(["f", l, 2, "fp", "world"])), None);
        assert_eq!(refs(json!(["h", s, "kind", "fp"])), None);
        assert_eq!(refs(json!(["o", l, "dim", "vh", s, null])), None);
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
        ] {
            assert_eq!(key_refs(&bad), None, "{bad}");
        }
    }

    #[test]
    fn a_value_and_a_cause_that_do_not_parse_name_nothing_checkable() {
        let key = link_key(&format!("L:{LT}"), None);
        let ok = json!({ "op": "put_page" });
        let link = |value: Value, cause: &Value| {
            named_pages("link", "link.asserted", &key, Some(&value), cause)
        };
        assert!(link(json!("text"), &ok).is_none());
        assert!(link(json!({ "link_kind": "x" }), &ok).is_some());
        assert!(link(json!({ "entity": "notes/a" }), &ok).is_none());
        for bad in [
            json!("text"),
            json!({ "replaces": 5 }),
            json!({ "label": "x" }),
            json!({ "label": { "from": ["a"] } }),
            json!({ "label": { "from": 5 } }),
            json!({ "label": { "slug": "a" } }),
        ] {
            assert!(link(json!({ "link_kind": "x" }), &bad).is_none(), "{bad}");
        }
        let moved = |cause: Value| named_pages("link", "link.transferred", &key, None, &cause);
        assert!(moved(json!({ "from_key": 5 })).is_none());
        assert!(moved(json!({ "from_lifetime": "x" })).is_none());
        let retiered = |cause: Value| {
            named_pages(
                "page",
                "trust.retiered",
                &page_key(),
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
    fn a_links_label_is_read_at_its_place_and_bound_to_the_page_its_key_names_there() {
        let other = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
        let key = link_key(&format!("L:{other}"), Some(&format!("S:{INC}:notes/o")));
        let cause = json!({
            "op": "put_page",
            "label": { "from": ["s1", "x"], "to": ["s2", "y"], "origin": ["s1", "notes/o"] },
        });
        let named = named_pages(
            "link",
            "link.asserted",
            &key,
            Some(&json!({ "link_kind": "mentions" })),
            &cause,
        )
        .unwrap();
        let pairs: Vec<(&str, &str, &PageRef)> = named
            .label_pages
            .iter()
            .map(|l| (l.source.as_str(), l.slug.as_str(), &l.bound))
            .collect();
        let to = PageRef::Lifetime(other.to_owned());
        let origin = slug("notes/o");
        let from = life();
        assert_eq!(pairs.len(), 3);
        assert!(pairs.contains(&("s1", "x", &from)));
        assert!(pairs.contains(&("s2", "y", &to)));
        assert!(pairs.contains(&("s1", "notes/o", &origin)));
        // A label origin the key names no origin for names no page that can be checked.
        let no_origin = link_key(&format!("L:{other}"), None);
        assert!(named_pages("link", "link.asserted", &no_origin, None, &cause).is_none());
        // A transition's label is read against the link inside its key.
        let transition = json!([
            "lt",
            [
                "l",
                format!("L:{LT}"),
                format!("L:{other}"),
                "mentions",
                null,
                null
            ],
            "added",
            "2026-01-01",
            "p"
        ])
        .to_string();
        let named = named_pages(
            "link_transition",
            "link.transition_added",
            &transition,
            Some(&json!({ "date_precision": "day" })),
            &json!({ "op": "put_page", "label": { "from": ["s1", "x"], "to": ["s2", "y"] } }),
        )
        .unwrap();
        assert_eq!(named.label_pages.len(), 2);
    }

    #[test]
    fn a_rename_names_its_old_and_new_slug_and_the_absorbed_lifetime() {
        let key = page_key();
        let cause = json!({ "op": "sync" });
        let cheap = json!({ "old_slug": "notes/old", "new_slug": "notes/new" });
        let named = named_pages("page", "page.renamed", &key, Some(&cheap), &cause).unwrap();
        assert_eq!(named.live_slugs, vec!["notes/old", "notes/new"]);
        assert!(named.label_pages.is_empty());
        let absorbed =
            json!({ "old_slug": "notes/old", "new_slug": "notes/new", "absorbed_lifetime": LT });
        let named = named_pages("page", "page.renamed", &key, Some(&absorbed), &cause).unwrap();
        assert_eq!(named.refs, vec![life(), life()]);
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
        assert!(named_pages("page", "page.invented", &key, None, &ok).is_none());
        assert!(named_pages("link", "page.published", &key, None, &ok).is_none());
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
        let published = |value: Value, cause: &Value| {
            named_pages("page", "page.published", &key, Some(&value), cause)
        };
        assert!(published(json!({ "revision_after": 1, "invented": 1 }), &ok).is_none());
        assert!(
            published(
                json!({ "revision_after": 1 }),
                &json!({ "op": "put_page", "note": "x" })
            )
            .is_none()
        );
        assert!(
            published(
                json!({ "revision_after": 1 }),
                &json!({ "op": "put_page", "label": { "invented": "x" } })
            )
            .is_none()
        );
        // A field of another kind: a take's weight on a page.
        assert!(published(json!({ "weight": 1 }), &ok).is_none());
        // A null field is absent.
        assert!(published(json!({ "revision_after": null, "snapshot": null }), &ok).is_some());
    }

    #[test]
    fn a_bulk_summary_is_its_own_variant_and_is_never_read() {
        let key = page_key();
        let cause = json!({ "op": "trust_backfill", "manifest": "m" });
        let summary = json!({ "summary": true, "subjects": 3, "to": "unknown" });
        // A bulk summary counts every subject of the stream, so a remote read never returns it.
        assert!(named_pages("page", "trust.retiered", &key, Some(&summary), &cause).is_none());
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
    fn an_event_that_names_another_subject_names_no_page_at_all() {
        let key = page_key();
        let retier = |inputs: Value| json!({ "op": "trust.propagation", "inputs": inputs });
        let value = json!({ "from": "a", "to": "b" });
        // A retier whose inputs name subjects is hidden; one with none is read.
        assert!(
            named_pages(
                "page",
                "trust.retiered",
                &key,
                Some(&value),
                &retier(json!([{ "subject_key": key, "event_key": "ab" }]))
            )
            .is_none()
        );
        assert!(
            named_pages(
                "page",
                "trust.retiered",
                &key,
                Some(&value),
                &retier(json!([]))
            )
            .is_some()
        );
        let link = link_key(&format!("S:{INC}:notes/a"), None);
        assert!(
            named_pages(
                "link",
                "link.transferred",
                &link,
                Some(&json!({ "link_kind": "x" })),
                &json!({ "from_key": key })
            )
            .is_none()
        );
        // A release carries a hash of released text: never read.
        let released = json!({ "releases": [{ "field": "fact", "purge_request": "pr", "released_hash": "h" }] });
        for kind in ["page", "link", "link_transition", "fact", "take"] {
            assert!(
                named_pages(
                    kind,
                    "redaction.released",
                    &key,
                    Some(&released),
                    &json!({ "op": "purge_release", "released_by": "o" })
                )
                .is_none(),
                "{kind}"
            );
        }
        // A page contested event is read.
        assert!(
            named_pages(
                "page",
                "trust.contested",
                &key,
                None,
                &json!({ "op": "contest" })
            )
            .is_some()
        );
    }

    #[test]
    fn a_fact_a_take_a_coverage_event_and_the_backfill_summary_are_never_named() {
        let l = format!("L:{LT}");
        let fact = json!(["f", l, 2, "fp0", "world"]).to_string();
        let take = json!(["t", l, "claim", 0]).to_string();
        let hold = json!(["h", l, "fact", "abc"]).to_string();
        let ontology = json!(["o", l, "dimension", "value-hash", null, null]).to_string();
        let cover = json!(["coverage"]).to_string();
        let page_key = json!(["p", l]).to_string();
        let cause = json!({ "op": "put_page" });
        // A remote read returns page and link events only: whatever its fields, an event of any other subject names nothing, on a key of
        // its own kind and on a page key alike.
        for key in [&fact, &take, &hold, &ontology, &cover, &page_key] {
            for (kind, event) in [
                ("fact", "fact.asserted"),
                ("fact", "fact.purged"),
                ("fact", "reconcile"),
                ("fact", "trust.retiered"),
                ("fact", "trust.contested"),
                ("fact", "trust.held"),
                ("fact", "derived.hidden"),
                ("take", "take.asserted"),
                ("take", "baseline"),
                ("take", "trust.held"),
                ("coverage", "coverage.started"),
                ("coverage", "coverage.complete"),
            ] {
                assert!(
                    named_pages(kind, event, key, None, &cause).is_none(),
                    "{kind} {event} {key}"
                );
            }
        }
        let summary =
            json!({ "backfill_complete": true, "versions": 1, "reasons": [], "coverage_start": 1 });
        assert!(
            named_pages(
                "page",
                "backfill",
                &page_key,
                Some(&summary),
                &json!({ "op": "page_backfill", "purge_epoch": 0 })
            )
            .is_none()
        );
        // A page event stays readable.
        assert!(
            named_pages(
                "page",
                "page.published",
                &page_key,
                Some(&json!({ "revision_after": 1 })),
                &cause
            )
            .is_some()
        );
    }
}
