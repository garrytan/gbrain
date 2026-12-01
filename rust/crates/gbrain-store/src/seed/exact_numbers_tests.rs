//! Goldens: the shadow seed keeps the number text Postgres stored in a jsonb column.
//!
//! Each expected string is what Postgres 16 printed for the same value (`jsonb::text`, `->>`),
//! captured from a scratch server. `1.50` keeps its trailing zero, a 20-digit integer keeps every
//! digit, and `1e2` prints as `100` (Postgres keeps the numeric value, not the spelling).

use crate::Store;
use crate::cli_reads::export::ExportPageKeyQuery;
use crate::cli_reads::pg_jsonb;
use crate::keys;
use crate::kv::scan_prefix;
use crate::purge_version_bodies::PurgeVersionBodyQuery;
use crate::seed::SeedRow;
use crate::test_support::store;

const SEED: &str = "seed-1";
const REV: &str = "11111111-1111-4111-8111-111111111111";

/// `'{"price":1.50,"count":1e2,"big":98765432109876543210,"title":"x"}'::jsonb::text`.
const FRONTMATTER: &str =
    r#"{"big": 98765432109876543210, "count": 100, "price": 1.50, "title": "x"}"#;
/// `'[1.50, 1e2, 98765432109876543210]'` as the seed reads it, and as Postgres prints it.
const RAW_IN: &str = "[1.50, 1e2, 98765432109876543210]";
const RAW_PG: &str = "[1.50, 100, 98765432109876543210]";
const TITLE: &str = "Alice Example";
const SLUG: &str = "people/alice-example";
const BODY: &str = "Alice builds widgets.";

fn row(pairs: &[(&str, &str)]) -> SeedRow {
    pairs
        .iter()
        .map(|(k, v)| ((*k).to_owned(), Some((*v).to_owned())))
        .collect()
}

fn seeded() -> Store {
    let s = store();
    let page = row(&[
        ("id", "7"),
        ("source_id", "default"),
        ("slug", SLUG),
        ("type", "person"),
        ("title", TITLE),
        ("compiled_truth", BODY),
        ("timeline", ""),
        ("frontmatter", FRONTMATTER),
        ("created_at", "2026-01-02 03:04:05+00"),
        ("updated_at", "2026-02-03 04:05:06+00"),
        ("knowledge_revision", REV),
        ("text_projection_revision", REV),
    ]);
    let version = row(&[
        ("id", "31"),
        ("page_id", "7"),
        ("compiled_truth", "Alice v1"),
        ("frontmatter", FRONTMATTER),
        ("snapshot_at", "2026-02-01 10:00:00+00"),
        ("content_hash", "h1"),
        ("knowledge_revision", REV),
        ("timeline", ""),
        ("title", TITLE),
        ("type", "person"),
        ("body_storage", "inline"),
    ]);
    let raw = row(&[
        ("id", "5"),
        ("page_id", "7"),
        ("source", "crustdata"),
        ("data", RAW_IN),
        ("fetched_at", "2026-03-05 06:07:08+00"),
    ]);
    for (relation, r) in [
        ("pages", page),
        ("page_versions", version),
        ("raw_data", raw),
    ] {
        let got = s.import_relation(SEED, relation, vec![r]).unwrap();
        assert_eq!(got.imported, 1, "{relation}");
    }
    s
}

/// The jsonb text of field `field` of the stored record at `key`, as the store's bytes hold it.
fn stored_text(s: &Store, key: &[u8], field: &str) -> String {
    let read = s.read().unwrap();
    let bytes = read.get(key).unwrap().expect("record");
    let record = pg_jsonb::parse(std::str::from_utf8(&bytes).unwrap()).expect("record json");
    record.get(field).expect(field).text()
}

#[test]
fn the_page_and_version_frontmatter_keep_the_postgres_digits() {
    let s = seeded();
    let page = stored_text(&s, &keys::page("default", SLUG), "frontmatter");
    assert_eq!(page, FRONTMATTER);
    let version = stored_text(&s, &keys::version(7, 31), "frontmatter");
    assert_eq!(version, FRONTMATTER);
}

#[test]
fn raw_data_keeps_the_postgres_digits() {
    let s = seeded();
    let read = s.read().unwrap();
    let mut texts = Vec::new();
    scan_prefix(&*read, &[keys::RAW_FILES], false, &mut |_, v| {
        if let Some(record) = std::str::from_utf8(v).ok().and_then(pg_jsonb::parse)
            && record
                .get("source")
                .is_some_and(|src| src.text() == r#""crustdata""#)
        {
            texts.push(record.get("data").expect("data").text());
        }
        true
    })
    .unwrap();
    assert_eq!(texts, vec![RAW_PG.to_owned()]);
}

#[test]
fn a_purge_needle_finds_the_version_by_its_postgres_digits() {
    let s = seeded();
    for needle in ["1.50", "98765432109876543210"] {
        let rows = s
            .list_purge_version_bodies(&PurgeVersionBodyQuery {
                source_id: "default".into(),
                page_ids: Vec::new(),
                after: 0,
                needle: needle.into(),
                escaped: needle.into(),
            })
            .unwrap();
        assert_eq!(rows.len(), 1, "needle {needle}");
        assert_eq!(rows[0]["id"], 31, "needle {needle}");
        assert_eq!(rows[0]["metadata"], true, "needle {needle}");
    }
}

#[test]
fn export_counts_the_bytes_postgres_counts() {
    let s = seeded();
    let keys = s
        .list_export_page_keys(&ExportPageKeyQuery {
            after_id: "0".into(),
            source_id: None,
            page_type: None,
            slug_prefix: None,
        })
        .unwrap();
    assert_eq!(keys.len(), 1);
    let want = BODY.len()
        + FRONTMATTER.len()
        + TITLE.len()
        + SLUG.len()
        + RAW_PG.len()
        + "crustdata".len();
    assert_eq!(keys[0].bytes, Some(i64::try_from(want).unwrap()));
}
