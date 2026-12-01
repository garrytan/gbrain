//! Numbers in a seeded frontmatter print the digits Postgres prints.
//!
//! Postgres stores a `jsonb` number as `numeric`, so `frontmatter::text` and `frontmatter ->> key`
//! keep the digits of the literal (`1.50`, `1.0`, a 21-digit integer). Each expected text below
//! is what PGLite printed for `'<literal>'::jsonb::text`. The reads here use only calls the store
//! had before it kept those digits, so the same file shows the old prints were different.

use super::*;
use crate::cli_reads::export::ExportPageKeyQuery;
use crate::page_ops::SourceOption;
use crate::pages::{PageInput, PutPageOptions};
use crate::purge_version_bodies::PurgeVersionBodyQuery;
use crate::test_support::store;
use serde_json::{Map, Value};

const SEED: &str = "seed-1";
const REV: &str = "11111111-1111-4111-8111-111111111111";

/// Each pair is a JSON literal and the text PGLite prints for it as `jsonb`.
const GOLDENS: &[(&str, &str)] = &[
    ("1.50", "1.50"),
    ("1e2", "100"),
    ("-0", "0"),
    ("-0.0", "0.0"),
    ("12345678901234567890", "12345678901234567890"),
    ("123456789012345678901", "123456789012345678901"),
    ("-9223372036854775809", "-9223372036854775809"),
    ("1.0", "1.0"),
    ("4815162342.0", "4815162342.0"),
];

fn row(pairs: &[(&str, &str)]) -> SeedRow {
    pairs
        .iter()
        .map(|(k, v)| ((*k).to_owned(), Some((*v).to_owned())))
        .collect()
}

fn import(s: &Store, relation: &str, rows: Vec<SeedRow>) {
    let count = rows.len() as u64;
    let r = s.import_relation(SEED, relation, rows).unwrap();
    assert_eq!(r.imported, count, "{relation}");
}

fn page_row(id: &str, slug: &str, frontmatter: &str) -> SeedRow {
    row(&[
        ("id", id),
        ("source_id", "default"),
        ("slug", slug),
        ("type", "person"),
        ("title", "Alice Example"),
        ("compiled_truth", "Alice builds widgets."),
        ("timeline", ""),
        ("frontmatter", frontmatter),
        ("created_at", "2026-01-02 03:04:05+00"),
        ("updated_at", "2026-02-03 04:05:06+00"),
        ("knowledge_revision", REV),
        ("text_projection_revision", REV),
    ])
}

fn version_row(id: &str, page_id: &str, frontmatter: &str) -> SeedRow {
    row(&[
        ("id", id),
        ("page_id", page_id),
        ("compiled_truth", "Alice v1"),
        ("frontmatter", frontmatter),
        ("snapshot_at", "2026-02-01 10:00:00+00"),
        ("knowledge_revision", REV),
        ("timeline", ""),
        ("title", "Alice Example"),
        ("type", "person"),
        ("body_storage", "inline"),
    ])
}

/// The `frontmatter ->> 'id'` of every live page in the default source whose id reads as `id`.
fn holders(s: &Store, id: &str) -> Vec<(String, Option<String>)> {
    s.read_live_identity_holders("default", &[id.to_owned()], &[])
        .unwrap()
        .into_iter()
        .map(|h| (h.slug, h.fm_id))
        .collect()
}

fn one(slug: &str, id: &str) -> Vec<(String, Option<String>)> {
    vec![(slug.to_owned(), Some(id.to_owned()))]
}

#[test]
fn frontmatter_arrow_prints_the_digits_postgres_prints() {
    let s = store();
    let rows = GOLDENS
        .iter()
        .enumerate()
        .map(|(i, (literal, _))| {
            page_row(
                &(i + 1).to_string(),
                &format!("people/n{i}"),
                &format!(r#"{{"id": {literal}}}"#),
            )
        })
        .collect();
    import(&s, "pages", rows);
    let wrong: Vec<_> = GOLDENS
        .iter()
        .enumerate()
        .filter(|(i, (_, text))| holders(&s, text) != one(&format!("people/n{i}"), text))
        .map(|(_, (literal, _))| *literal)
        .collect();
    assert_eq!(wrong, Vec::<&str>::new());
}

#[test]
fn nested_numbers_keep_their_digits() {
    let s = store();
    import(
        &s,
        "pages",
        vec![page_row(
            "1",
            "people/a",
            r#"{"id": {"a":[1.50,{"b":1e2}]}}"#,
        )],
    );
    let text = r#"{"a": [1.50, {"b": 100}]}"#;
    assert_eq!(holders(&s, text), one("people/a", text));
}

#[test]
fn export_bytes_count_the_kept_digits() {
    let s = store();
    import(
        &s,
        "pages",
        vec![
            page_row("1", "people/a", r#"{"n": 1.50}"#),
            page_row("2", "people/b", r#"{"n": 1.5}"#),
        ],
    );
    let keys = s
        .list_export_page_keys(&ExportPageKeyQuery {
            after_id: "0".into(),
            source_id: None,
            page_type: None,
            slug_prefix: None,
        })
        .unwrap();
    let bytes = |slug: &str| keys.iter().find(|k| k.slug == slug).unwrap().bytes.unwrap();
    assert_eq!(bytes("people/a") - bytes("people/b"), 1);
}

#[test]
fn version_frontmatter_matches_on_its_kept_digits() {
    let s = store();
    import(&s, "pages", vec![page_row("7", "people/a", "{}")]);
    import(
        &s,
        "page_versions",
        vec![version_row("31", "7", r#"{"amount": 1.50}"#)],
    );
    let found = |needle: &str| {
        s.list_purge_version_bodies(&PurgeVersionBodyQuery {
            source_id: "default".into(),
            page_ids: Vec::new(),
            after: 0,
            needle: needle.into(),
            escaped: needle.into(),
        })
        .unwrap()
        .len()
    };
    assert_eq!(found("1.50"), 1);
    assert_eq!(found("1.5}"), 0);
}

#[test]
fn a_write_prints_the_digits_it_sent() {
    let s = store();
    import(
        &s,
        "pages",
        vec![page_row("1", "people/a", r#"{"id": 1.50}"#)],
    );
    assert_eq!(holders(&s, "1.50"), one("people/a", "1.50"));
    let mut frontmatter = Map::new();
    frontmatter.insert("id".into(), Value::from(1.5));
    let input = PageInput {
        page_type: "person".into(),
        title: "Alice Example".into(),
        compiled_truth: "Alice builds widgets.".into(),
        frontmatter: Some(frontmatter),
        ..PageInput::default()
    };
    s.put_page("people/a", &input, &PutPageOptions::default())
        .unwrap();
    assert_eq!(holders(&s, "1.50"), Vec::new());
    assert_eq!(holders(&s, "1.5"), one("people/a", "1.5"));
}

#[test]
fn a_revert_keeps_the_version_digits() {
    let s = store();
    import(&s, "pages", vec![page_row("7", "people/a", r#"{"id": 2}"#)]);
    import(
        &s,
        "page_versions",
        vec![version_row("31", "7", r#"{"id": 1.50}"#)],
    );
    s.revert_to_version("people/a", 31, &SourceOption::default())
        .unwrap();
    assert_eq!(holders(&s, "1.50"), one("people/a", "1.50"));
}

#[test]
fn a_canonical_frontmatter_stores_the_record_as_before() {
    let s = store();
    import(
        &s,
        "pages",
        vec![page_row("1", "people/a", r#"{"id": 1.5, "n": [1, "x"]}"#)],
    );
    import(
        &s,
        "page_versions",
        vec![version_row("31", "1", r#"{"id": 1.5}"#)],
    );
    let read = s.read().unwrap();
    let page = crate::pages::read_page(&*read, "default", "people/a")
        .unwrap()
        .unwrap();
    let stored = serde_json::to_value(&page).unwrap();
    assert!(stored.get("frontmatter_text").is_none(), "{stored}");
    let versions = crate::pages::versions_of(&*read, page.id).unwrap();
    let version = serde_json::to_value(&versions[0]).unwrap();
    assert!(version.get("frontmatter_text").is_none(), "{version}");
}
