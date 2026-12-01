//! The belief events a remote caller may read, by an allowlist: a remote belief history read returns page and link events only. For each
//! kind of event (its subject kind and its event type) the table lists every field its value and its cause may carry, and what each
//! field is; every fact, take, coverage, summary and release kind is marked `!` and never read. The same text as the TypeScript store
//! holds (src/core/engine-sql/belief-event-table.ts, which also documents the syntax and the classes); test/belief-event-table-parity.test.ts
//! pins the two equal. An event of a kind the table does not list, or one that carries a field it does not list for its kind, is hidden
//! from a remote read (fail closed). A writer that emits a new kind or a new field adds it to the table first.

use serde_json::Value;
use std::collections::HashMap;
use std::sync::OnceLock;

pub(super) const TABLE: &str = r##"
# What a batch's cause may carry on any event it writes (the cause its caller gave, and the operation and publication).
@BATCH op:own request:own proposal:own action:own refused:own hold:own guard:own purge_request:own derived_walk:own owner_decision.tier:own owner_decision.via:own owner_decision.action:own owner_decision.by:own
# The value of a link and of a transition, as its writer builds it.
@LINK origin_field:own link_kind:own resolution_type:own assertion_tense:own context:own
@TRANS date_precision:own line_hash:own
# The pages a link's label names, each the source and slug the page holds now.
@LLINK label.from:pair label.to:pair label.origin:pair
@INPUTS inputs[].subject_key:foreign inputs[].event_key:foreign
@BACKFILL version:own at_coverage_start:own

# Page events: read when the page is readable and the event was recorded under the slug the page holds now.
page page.published | revision_before:own revision_after:own snapshot:own counts:agg deleted:own | @BATCH @BACKFILL
page page.deleted,page.expired,page.restored,page.reverted,page.merged,page.view_changed,page.visibility_changed | revision_before:own revision_after:own hard:own materialized:own visible:own | @BATCH
page page.renamed | old_slug:live new_slug:live absorbed_lifetime:lifetime | @BATCH
page page.purged | - | @BATCH request_id:own cause:own outcome:own
page baseline | revision_after:own snapshot:own counts:agg deleted:own | op:own run:own
page reconcile | revision_after:own full_set:own counts:agg deleted:own absent:own | op:own drift:own prior_event:own uncertified_from:own absent:own
page trust.retiered | from:own to:own | @BATCH @INPUTS
page trust.contested | - | @BATCH

# Link events: read when every page the key and the label name is readable and granted now, and each label is the slug its page holds now.
link link.asserted,link.revised | @LINK | @BATCH @LLINK
link link.transferred | @LINK | @BATCH @LLINK from_key:foreign from_lifetime:lifetime
link link.retracted | - | @BATCH @LLINK
link_transition link.transition_added,link.transition_revised | @TRANS | @BATCH label.from:pair label.to:pair
link_transition link.transition_removed | - | @BATCH label.from:pair label.to:pair
link baseline | @LINK | op:own run:own @LLINK
link_transition baseline | @TRANS | op:own run:own label.from:pair label.to:pair
link reconcile | @LINK | op:own drift:own prior_event:own uncertified_from:own absent:own @LLINK
link_transition reconcile | @TRANS | op:own drift:own prior_event:own uncertified_from:own absent:own label.from:pair label.to:pair
page,link,link_transition derived.hidden | - | @BATCH row:own

# Never read remotely (a fact, a take, an ontology or hold key, a claim, coverage, a summary over a whole stream, a release): the event
# of any of these kinds names a subject, a count or a hash a remote caller may not read, whatever its fields.
fact fact.asserted,fact.revised,fact.adopted,fact.transferred,fact.retracted,fact.superseded,fact.withdrawn,fact.purged,baseline,reconcile,trust.retiered,trust.contested,trust.held,derived.hidden | ! | -
take take.asserted,take.revised,take.resolved,take.unresolved,take.transferred,take.retracted,take.purged,baseline,reconcile,trust.retiered,trust.contested,trust.held,derived.hidden | ! | -
coverage coverage.started,coverage.stopped,coverage.complete,coverage.restored | ! | -
page backfill | ! | -
page trust.retiered#summary | ! | -
page,fact,take,link,link_transition redaction.released | ! | -
"##;

/// What a field of a value or a cause is (the classes of the table).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Class {
    /// Plain content of the subject itself, read as it is.
    Own,
    /// A page lifetime (a uuid).
    Lifetime,
    /// `[source id, slug]` of a link's label: the source and slug the page its key names there holds now.
    Pair,
    /// An aggregate over other subjects of the page: not read, and hidden from a remote caller by the served layer.
    Agg,
    /// A key or hash that names another subject than the event's own: the event is not read by a remote caller when it is present.
    Foreign,
    /// A slug in the event's own source that must name a page that exists now and that the caller may read.
    Live,
}

impl Class {
    fn parse(text: &str) -> Option<Class> {
        Some(match text {
            "own" => Class::Own,
            "lifetime" => Class::Lifetime,
            "pair" => Class::Pair,
            "agg" => Class::Agg,
            "foreign" => Class::Foreign,
            "live" => Class::Live,
            _ => return None,
        })
    }
}

/// One field: a leaf of a class, or an object (a list of objects when `list`) with fields of its own.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Field {
    Leaf(Class),
    Object { list: bool, fields: Fields },
}

pub(super) type Fields = HashMap<String, Field>;

/// The fields an event of one kind may carry.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(super) struct Shape {
    pub value: Fields,
    pub cause: Fields,
    /// A kind a remote read never returns (the `!` of its row).
    pub hidden: bool,
}

/// Adds one field path (`a`, `a.b`, `a[].b`) to a field map.
fn add_field(map: &mut Fields, token: &str) {
    let mut halves = token.split(':');
    let path = halves.next().unwrap_or_default();
    let Some(class) = halves.next() else {
        panic!("belief event table: {token} has no class (name one: {token}:own is plain content)");
    };
    let class = Class::parse(class)
        .unwrap_or_else(|| panic!("belief event table: unknown class {class} in {token}"));
    let parts: Vec<&str> = path.split('.').collect();
    let mut at = map;
    for (i, part) in parts.iter().enumerate() {
        let list = part.ends_with("[]");
        let name = part.strip_suffix("[]").unwrap_or(part).to_owned();
        if i == parts.len() - 1 {
            assert!(
                !at.contains_key(&name),
                "belief event table: {path} listed twice"
            );
            at.insert(name, Field::Leaf(class));
            return;
        }
        let entry = at.entry(name).or_insert_with(|| Field::Object {
            list,
            fields: Fields::new(),
        });
        match entry {
            Field::Object { list: have, fields } if *have == list => at = fields,
            _ => panic!("belief event table: {path} is both a field and an object"),
        }
    }
}

fn fields_of(list: &str, sets: &HashMap<String, Vec<String>>) -> Fields {
    let mut out = Fields::new();
    for token in list.split_whitespace() {
        if token == "-" {
            continue;
        }
        if !token.starts_with('@') {
            add_field(&mut out, token);
            continue;
        }
        let set = sets
            .get(token)
            .unwrap_or_else(|| panic!("belief event table: unknown set {token}"));
        for t in set {
            add_field(&mut out, t);
        }
    }
    out
}

const SUBJECT_KINDS: [&str; 6] = [
    "page",
    "fact",
    "take",
    "link",
    "link_transition",
    "coverage",
];

/// The table text as one shape for each `subject_kind event_type` (with `#summary` on the type of a summary variant).
pub(super) fn parse(text: &str) -> HashMap<String, Shape> {
    let mut sets: HashMap<String, Vec<String>> = HashMap::new();
    let mut shapes: HashMap<String, Shape> = HashMap::new();
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if line.starts_with('@') {
            let mut tokens = line.split_whitespace();
            let name = tokens.next().unwrap_or_default().to_owned();
            let members: Vec<String> = tokens
                .flat_map(|t| {
                    if t.starts_with('@') {
                        sets.get(t).cloned().unwrap_or_else(|| vec![t.to_owned()])
                    } else {
                        vec![t.to_owned()]
                    }
                })
                .collect();
            sets.insert(name, members);
            continue;
        }
        let mut cells: Vec<&str> = line.split('|').map(str::trim).collect();
        let head: Vec<&str> = cells
            .first()
            .copied()
            .unwrap_or_default()
            .split_whitespace()
            .collect();
        assert!(
            cells.len() == 3 && head.len() == 2,
            "belief event table: malformed row {line}"
        );
        let hidden = cells.get(1).and_then(|v| v.split_whitespace().next()) == Some("!");
        if hidden {
            cells[1] = cells[1].trim_start_matches('!').trim();
            if cells[1].is_empty() {
                cells[1] = "-";
            }
        }
        for kind in head[0].split(',') {
            assert!(
                SUBJECT_KINDS.contains(&kind),
                "belief event table: unknown subject kind {kind}"
            );
            for event_type in head[1].split(',') {
                let key = format!("{kind} {event_type}");
                assert!(
                    !shapes.contains_key(&key),
                    "belief event table: {key} listed twice"
                );
                shapes.insert(
                    key,
                    Shape {
                        value: fields_of(cells[1], &sets),
                        cause: fields_of(cells[2], &sets),
                        hidden,
                    },
                );
            }
        }
    }
    shapes
}

fn table() -> &'static HashMap<String, Shape> {
    static PARSED: OnceLock<HashMap<String, Shape>> = OnceLock::new();
    PARSED.get_or_init(|| parse(TABLE))
}

/// The fields an event of this kind may carry, or `None` when the kind is not in the table. A bulk summary (a value with
/// `summary: true`) is the `#summary` variant.
pub(super) fn shape(
    subject_kind: &str,
    event_type: &str,
    value: Option<&Value>,
) -> Option<&'static Shape> {
    let summary = value
        .and_then(|v| v.get("summary"))
        .is_some_and(|s| s == &Value::Bool(true));
    let suffix = if summary { "#summary" } else { "" };
    table().get(&format!("{subject_kind} {event_type}{suffix}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_table_parses_and_lists_each_kind_once() {
        let shapes = parse(TABLE);
        assert!(shapes.len() > 60, "{}", shapes.len());
        for key in [
            "fact fact.asserted",
            "take take.resolved",
            "link link.asserted",
            "link_transition link.transition_added",
            "page page.renamed",
            "page trust.retiered#summary",
            "coverage coverage.complete",
        ] {
            assert!(shapes.contains_key(key), "{key}");
        }
    }

    #[test]
    fn a_kind_the_table_does_not_list_has_no_shape() {
        assert!(shape("fact", "fact.invented", None).is_none());
        assert!(shape("link_transition", "link_transition.asserted", None).is_none());
        assert!(shape("album", "fact.asserted", None).is_none());
    }

    #[test]
    fn a_rename_lists_its_slugs_and_the_absorbed_lifetime() {
        let renamed = shape("page", "page.renamed", None).unwrap();
        assert_eq!(
            renamed.value.get("old_slug"),
            Some(&Field::Leaf(Class::Live))
        );
        assert_eq!(
            renamed.value.get("new_slug"),
            Some(&Field::Leaf(Class::Live))
        );
        assert_eq!(
            renamed.value.get("absorbed_lifetime"),
            Some(&Field::Leaf(Class::Lifetime))
        );
    }

    #[test]
    fn a_bulk_summary_is_its_own_variant_and_is_marked_never_read() {
        let summary = json!({ "summary": true, "subjects": 3, "to": 2 });
        let shape = shape("page", "trust.retiered", Some(&summary)).unwrap();
        assert!(shape.hidden);
        let single = self::shape(
            "page",
            "trust.retiered",
            Some(&json!({ "from": "a", "to": "b" })),
        )
        .unwrap();
        assert!(!single.hidden);
        assert!(single.value.get("from").is_some() && single.value.get("subjects").is_none());
    }

    #[test]
    fn nested_fields_are_objects_and_lists_of_objects() {
        let link = shape("link", "link.asserted", None).unwrap();
        let Some(Field::Object { list, fields }) = link.cause.get("label") else {
            panic!("label is an object");
        };
        assert!(!list);
        assert_eq!(fields.get("from"), Some(&Field::Leaf(Class::Pair)));
        let retiered = shape("page", "trust.retiered", None).unwrap();
        let Some(Field::Object { list, fields }) = retiered.cause.get("inputs") else {
            panic!("inputs is a list of objects");
        };
        assert!(list);
        assert_eq!(
            fields.get("subject_key"),
            Some(&Field::Leaf(Class::Foreign))
        );
    }

    #[should_panic(expected = "listed twice")]
    fn a_kind_listed_twice_is_refused() {
        parse("fact fact.asserted | - | -\nfact fact.asserted | - | -");
    }

    #[test]
    #[should_panic(expected = "unknown class")]
    fn an_unknown_class_is_refused() {
        parse("fact fact.asserted | a:nope | -");
    }

    #[test]
    #[should_panic(expected = "no class")]
    fn a_value_field_with_no_class_is_refused() {
        parse("fact fact.asserted | a | -");
    }

    #[test]
    #[should_panic(expected = "no class")]
    fn a_cause_field_with_no_class_is_refused() {
        parse("fact fact.asserted | a:own | op");
    }

    #[test]
    #[should_panic(expected = "no class")]
    fn a_set_member_with_no_class_is_refused() {
        parse("@SET op\nfact fact.asserted | a:own | @SET");
    }

    #[test]
    fn every_leaf_of_the_table_text_has_an_explicit_class() {
        let mut bare = Vec::new();
        for raw in TABLE.lines() {
            let line = raw.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let cells: Vec<&str> = if line.starts_with('@') {
                vec![
                    line.split_once(char::is_whitespace)
                        .map_or("", |(_, rest)| rest),
                ]
            } else {
                line.split('|').skip(1).collect()
            };
            for cell in cells {
                for token in cell.split_whitespace() {
                    if !matches!(token, "-" | "!")
                        && !token.starts_with('@')
                        && !token.contains(':')
                    {
                        bare.push(format!("{token} in: {line}"));
                    }
                }
            }
        }
        assert!(bare.is_empty(), "{bare:#?}");
    }

    #[test]
    fn a_remote_read_returns_page_and_link_events_only() {
        // Every fact, take and coverage kind, the backfill summary, a bulk summary and every release is marked never read, with no field.
        for (key, shape) in parse(TABLE) {
            let kind = key.split(' ').next().unwrap();
            let must_hide = matches!(kind, "fact" | "take" | "coverage")
                || key == "page backfill"
                || key == "page trust.retiered#summary"
                || key.ends_with(" redaction.released");
            assert_eq!(shape.hidden, must_hide, "{key}");
            if shape.hidden {
                assert!(shape.value.is_empty() && shape.cause.is_empty(), "{key}");
            }
        }
        let published = shape("page", "page.published", None).unwrap();
        assert_eq!(
            published.value.get("counts"),
            Some(&Field::Leaf(Class::Agg))
        );
    }

    #[test]
    fn no_class_that_judges_a_fact_or_a_take_is_left() {
        let mut classes = Vec::new();
        for (_, shape) in parse(TABLE) {
            for fields in [&shape.value, &shape.cause] {
                let mut objects = vec![fields];
                while let Some(at) = objects.pop() {
                    for field in at.values() {
                        match field {
                            Field::Leaf(class) => classes.push(format!("{class:?}")),
                            Field::Object { fields, .. } => objects.push(fields),
                        }
                    }
                }
            }
        }
        for gone in ["Key", "Bound", "Ref", "Slug", "Eslug", "Slugs", "Hidden"] {
            assert!(!classes.iter().any(|c| c == gone), "{gone}");
        }
        assert!(classes.iter().any(|c| c == "Foreign"));
        assert!(classes.iter().any(|c| c == "Pair"));
    }
}
