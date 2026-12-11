//! `listLexicalContestCandidates` reads only the entity's facts (the `BY_ENTITY` index), not every fact of the source
//! with its embedding, and answers exactly as the whole-source filter it replaced.

use super::contest::LexicalContestQuery;
use super::{FACT_ROWS_READ, InsertFactsArgs, source_rows};
use serde_json::{Value, json};

const OTHER_ROWS: usize = 60;

#[test]
fn lexical_contest_reads_only_the_entitys_facts_and_answers_as_the_source_filter() {
    let store = crate::test_support::store();
    let mut rows: Vec<Value> = (0..OTHER_ROWS)
        .map(|i| json!({ "fact": format!("other {i}"), "entity_slug": "people/bob-example", "visibility": "world", "source": "t" }))
        .collect();
    for (i, (entity, kind, visibility)) in [
        ("people/alice-example", "fact", "world"),
        ("people/alice-example", "fact", "world"),
        ("people/alice-example", "preference", "world"),
        ("people/alice-example", "fact", "private"),
        ("people/alice-example-2", "fact", "world"),
    ]
    .into_iter()
    .enumerate()
    {
        rows.push(json!({ "fact": format!("alice {i}"), "entity_slug": entity, "kind": kind, "visibility": visibility, "source": "t" }));
    }
    store
        .insert_facts(
            &serde_json::from_value::<InsertFactsArgs>(
                json!({ "sourceId": "default", "rows": rows }),
            )
            .unwrap(),
        )
        .unwrap();
    let q = LexicalContestQuery {
        source_id: "default".into(),
        entity_slug: "people/alice-example".into(),
        kind: "fact".into(),
        visibility: "world".into(),
        page_slug: None,
        writer: "nobody".into(),
    };

    let before = FACT_ROWS_READ.with(|n| n.get());
    let got = store.list_lexical_contest_candidates(&q).unwrap();
    let used = FACT_ROWS_READ.with(|n| n.get()) - before;

    let read = store.read().unwrap();
    let mut want: Vec<_> = source_rows(&*read, "default")
        .unwrap()
        .into_iter()
        .filter(|r| {
            r.entity_slug.as_deref() == Some("people/alice-example")
                && r.kind == "fact"
                && r.visibility == "world"
                && !r.on_owned_memory_page()
        })
        .collect();
    want.sort_by_key(|r| std::cmp::Reverse(r.id));
    let want: Vec<Value> = want
        .iter()
        .map(|r| json!({ "id": r.id, "fact": r.fact, "trust_tier": r.tier().as_str() }))
        .collect();
    assert_eq!(got.len(), 2);
    assert_eq!(
        serde_json::to_string(&got).unwrap(),
        serde_json::to_string(&want).unwrap()
    );
    assert!(used <= 4, "read {used} fact rows for an entity with 4");
}
