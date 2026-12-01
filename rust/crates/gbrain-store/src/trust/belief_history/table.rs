//! The belief events a remote caller may read, by an allowlist: for each kind of event (its subject kind and its event type) the table
//! lists every field its value and its cause may carry, and what each field is. The same text as the TypeScript store holds
//! (src/core/engine-sql/belief-event-table.ts, which also documents the syntax and the classes); test/belief-event-table-parity.test.ts
//! pins the two equal. An event of a kind the table does not list, or one that carries a field it does not list for its kind, is hidden
//! from a remote read (fail closed). A writer that emits a new kind or a new field adds it to the table first.

use serde_json::Value;
use std::collections::HashMap;
use std::sync::OnceLock;

pub(super) const TABLE: &str = r##"
# What a batch's cause may carry on any event it writes (the cause its caller gave, and the operation and publication).
@BATCH op request proposal action refused hold guard purge_request derived_walk owner_decision.tier owner_decision.via owner_decision.action owner_decision.by
# The value of a subject, as its writer builds it.
@FACT claim_metric claim_period claim_unit claim_value confidence context count entity:ref event_type fact kind notability valid_from valid_until value
@TAKE active claim holder kind resolved_at resolved_by resolved_outcome resolved_quality resolved_source resolved_unit resolved_value since_date source until_date weight
@LINK origin_field link_kind resolution_type assertion_tense context
@TRANS date_precision line_hash
# The pages a subject's label names, and the keys and lifetimes a move or a replacement names.
@LFACT row label.subject_slug:slug label.entity_slug:eslug
@LTAKE row label.slug:slug
@LLINK label.from:pair label.to:pair label.origin:pair
@FROM from_key:key from_lifetime:lifetime
@REPLACES replaces:key
@REPLACED replaced_by:key
@INPUTS inputs[].subject_key:key inputs[].event_key
@REPLAY cause request_id outcome
@RUN op run row
@BACKFILL version at_coverage_start

fact fact.asserted | @FACT | @BATCH @LFACT @REPLACES @BACKFILL
fact fact.revised | @FACT | @BATCH @LFACT @BACKFILL
fact fact.adopted,fact.transferred | @FACT | @BATCH @LFACT @FROM
fact fact.retracted,fact.superseded,fact.withdrawn,fact.purged | - | @BATCH @LFACT @REPLACED @REPLAY @BACKFILL
take take.asserted | @TAKE | @BATCH @LTAKE @REPLACES @BACKFILL
take take.revised,take.resolved,take.unresolved | @TAKE | @BATCH @LTAKE @BACKFILL
take take.transferred | @TAKE | @BATCH @LTAKE @FROM
take take.retracted,take.purged | - | @BATCH @LTAKE @REPLACED @REPLAY @BACKFILL
link link.asserted,link.revised | @LINK | @BATCH @LLINK
link link.transferred | @LINK | @BATCH @LLINK @FROM
link link.retracted | - | @BATCH @LLINK
link_transition link.transition_added,link.transition_revised | @TRANS | @BATCH label.from:pair label.to:pair
link_transition link.transition_removed | - | @BATCH label.from:pair label.to:pair

page page.published | revision_before revision_after snapshot counts:agg deleted | @BATCH @BACKFILL
page page.deleted,page.expired,page.restored,page.reverted,page.merged,page.view_changed,page.visibility_changed | revision_before revision_after hard materialized visible | @BATCH
page page.renamed | old_slug:slug new_slug:slug absorbed_lifetime:lifetime | @BATCH
page page.purged | - | @BATCH @REPLAY
page backfill | backfill_complete versions reasons coverage_start | op purge_epoch
page baseline | revision_after snapshot counts:agg deleted | op run
page reconcile | revision_after full_set counts:agg deleted absent | op drift prior_event uncertified_from absent

fact baseline | @FACT | @RUN label.subject_slug:slug label.entity_slug:eslug
take baseline | @TAKE | @RUN label.slug:slug
link baseline | @LINK | op run @LLINK
link_transition baseline | @TRANS | op run label.from:pair label.to:pair
fact reconcile | @FACT | op drift prior_event uncertified_from absent @LFACT
take reconcile | @TAKE | op drift prior_event uncertified_from absent @LTAKE
link reconcile | @LINK | op drift prior_event uncertified_from absent @LLINK
link_transition reconcile | @TRANS | op drift prior_event uncertified_from absent label.from:pair label.to:pair

# A tier change of one subject, or of a stream's subjects at once (the summary counts every subject of the stream, hidden ones too).
page trust.retiered | from to | @BATCH @INPUTS
fact trust.retiered | from to | @BATCH @INPUTS @LFACT
take trust.retiered | from to | @BATCH @INPUTS @LTAKE
page trust.retiered#summary | summary subjects:agg to:agg | op manifest
page,fact,take trust.contested | - | @BATCH
fact,take trust.held | value_hash | @BATCH
page,fact,take,link,link_transition derived.hidden | - | @BATCH row
page,fact,take,link,link_transition redaction.released | releases[].field releases[].purge_request releases[].released_hash | op released_by

coverage coverage.started,coverage.stopped | - | op run
coverage coverage.complete | - | op run certified pages unkeyable_slugs:slugs unbaselined_slugs:slugs
coverage coverage.restored | - | op restore_id archived_at purge_replay replays
"##;

/// What a field of a value or a cause is (the classes of the table).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Class {
    /// Plain content of the subject itself, read as it is.
    Own,
    /// A page lifetime (a uuid).
    Lifetime,
    /// A page reference (`L:<uuid>` or `S:<incarnation>:<slug>`).
    Ref,
    /// A subject key.
    Key,
    /// A slug in the event's own source.
    Slug,
    /// A slug in the event's own source, read also as a bare entity name.
    Eslug,
    /// A list of such slugs.
    Slugs,
    /// `[source id, slug]`.
    Pair,
    /// An aggregate over other subjects of the page: not read, and hidden from a remote caller by the served layer.
    Agg,
}

impl Class {
    fn parse(text: &str) -> Option<Class> {
        Some(match text {
            "own" => Class::Own,
            "lifetime" => Class::Lifetime,
            "ref" => Class::Ref,
            "key" => Class::Key,
            "slug" => Class::Slug,
            "eslug" => Class::Eslug,
            "slugs" => Class::Slugs,
            "pair" => Class::Pair,
            "agg" => Class::Agg,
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
}

/// Adds one field path (`a`, `a.b`, `a[].b`) to a field map.
fn add_field(map: &mut Fields, token: &str) {
    let mut halves = token.split(':');
    let path = halves.next().unwrap_or_default();
    let class = halves.next().unwrap_or("own");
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
        let cells: Vec<&str> = line.split('|').map(str::trim).collect();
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
            Some(&Field::Leaf(Class::Slug))
        );
        assert_eq!(
            renamed.value.get("new_slug"),
            Some(&Field::Leaf(Class::Slug))
        );
        assert_eq!(
            renamed.value.get("absorbed_lifetime"),
            Some(&Field::Leaf(Class::Lifetime))
        );
    }

    #[test]
    fn a_bulk_summary_is_its_own_variant_with_aggregate_totals() {
        let summary = json!({ "summary": true, "subjects": 3, "to": 2 });
        let shape = shape("page", "trust.retiered", Some(&summary)).unwrap();
        assert_eq!(shape.value.get("subjects"), Some(&Field::Leaf(Class::Agg)));
        assert!(shape.value.get("from").is_none());
        let single = self::shape(
            "page",
            "trust.retiered",
            Some(&json!({ "from": "a", "to": "b" })),
        )
        .unwrap();
        assert!(single.value.get("from").is_some() && single.value.get("subjects").is_none());
    }

    #[test]
    fn nested_fields_are_objects_and_lists_of_objects() {
        let fact = shape("fact", "fact.asserted", None).unwrap();
        let Some(Field::Object { list, fields }) = fact.cause.get("label") else {
            panic!("label is an object");
        };
        assert!(!list);
        assert_eq!(fields.get("subject_slug"), Some(&Field::Leaf(Class::Slug)));
        let retiered = shape("fact", "trust.retiered", None).unwrap();
        let Some(Field::Object { list, fields }) = retiered.cause.get("inputs") else {
            panic!("inputs is a list of objects");
        };
        assert!(list);
        assert_eq!(fields.get("subject_key"), Some(&Field::Leaf(Class::Key)));
    }

    #[test]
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
                    if token != "-" && !token.starts_with('@') && !token.contains(':') {
                        bare.push(format!("{token} in: {line}"));
                    }
                }
            }
        }
        assert!(bare.is_empty(), "{bare:#?}");
    }

    #[test]
    fn the_fields_that_commit_to_held_text_hide_the_event_and_a_bound_field_has_a_key_beside_it() {
        for kind in ["fact trust.held", "take trust.held"] {
            let held = shape(&kind.replace(" trust.held", ""), "trust.held", None).unwrap();
            let Some(Field::Leaf(class)) = held.value.get("value_hash") else {
                panic!("{kind}: value_hash is a leaf");
            };
            assert_eq!(format!("{class:?}"), "Hidden", "{kind}");
        }
        for (key, shape) in parse(TABLE) {
            for fields in [&shape.value, &shape.cause] {
                let mut objects = vec![fields];
                while let Some(at) = objects.pop() {
                    let has_key = at.values().any(|f| matches!(f, Field::Leaf(Class::Key)));
                    for (name, field) in at {
                        match field {
                            Field::Leaf(class) if format!("{class:?}") == "Bound" => {
                                assert!(has_key, "{key}: {name}");
                            }
                            Field::Object { fields, .. } => objects.push(fields),
                            Field::Leaf(_) => {}
                        }
                    }
                }
            }
        }
    }
}
