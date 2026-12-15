//! Numbers in a seeded frontmatter print the digits Postgres prints.
//!
//! Postgres stores a `jsonb` number as `numeric`, so `frontmatter::text` and `frontmatter ->> key`
//! keep the digits of the literal (`1.50`, a 21-digit integer). Each expected text below
//! is what PGLite printed for `'<literal>'::jsonb::text`. The reads here use only calls the store
//! had before it kept those digits, so the same file shows the old prints were different.

use super::*;
use crate::cli_reads::export::ExportPageKeyQuery;
use crate::page_ops::SourceOption;
use crate::pages::{PageInput, PutPageOptions};
use crate::purge_version_bodies::PurgeVersionBodyQuery;
use crate::test_support::store as test_store;
use serde_json::{Map, Value};

fn configured_native_store() -> Store {
    let store = test_store();
    store
        .configure_seed_fingerprint_context(SEED, "native-v1")
        .unwrap();
    store
}

const SEED: &str = "seed-1";
const REV: &str = "11111111-1111-4111-8111-111111111111";

/// Each pair is a JSON literal and the text PGLite prints for it as `jsonb`. Not here, as a named
/// limit of `jsonb_exact.rs`: a number Postgres spells the way serde_json spells a double (`1.0`,
/// `4815162342.0`) and a negative zero (`-0`, `-0.0`) print as the value does, since a stored
/// record cannot tell Postgres's spelling from serde's.
const GOLDENS: &[(&str, &str)] = &[
    ("1.50", "1.50"),
    ("1e2", "100"),
    ("12345678901234567890", "12345678901234567890"),
    ("123456789012345678901", "123456789012345678901"),
    ("-9223372036854775809", "-9223372036854775809"),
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
    let s = configured_native_store();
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
    let s = configured_native_store();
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
    let s = configured_native_store();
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
    let s = configured_native_store();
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
    let s = configured_native_store();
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
    let s = configured_native_store();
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
    let s = configured_native_store();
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

fn revision(s: &Store, slug: &str) -> String {
    let read = s.read().unwrap();
    crate::pages::read_page(&*read, "default", slug)
        .unwrap()
        .unwrap()
        .knowledge_revision
}

fn same_body_version(id: &str, page_id: &str, frontmatter: &str) -> SeedRow {
    let mut version = version_row(id, page_id, frontmatter);
    version.insert(
        "compiled_truth".into(),
        Some("Alice builds widgets.".into()),
    );
    version
}

fn put_frontmatter(s: &Store, slug: &str, frontmatter: Map<String, Value>) {
    let input = PageInput {
        page_type: "person".into(),
        title: "Alice Example".into(),
        compiled_truth: "Alice builds widgets.".into(),
        frontmatter: Some(frontmatter),
        ..PageInput::default()
    };
    s.put_page(slug, &input, &PutPageOptions::default())
        .unwrap();
}

/// `1e20` is the `f64` that `100000000000000000001` rounds to, so only the kept digits tell the
/// two apart; `numeric` equality does.
#[test]
fn a_write_of_a_number_that_rounds_alike_is_a_change() {
    let s = configured_native_store();
    import(
        &s,
        "pages",
        vec![
            page_row("1", "people/a", r#"{"id": 100000000000000000001}"#),
            page_row("2", "people/b", r#"{"id": 1.50}"#),
        ],
    );
    let (a, b) = (revision(&s, "people/a"), revision(&s, "people/b"));
    let mut rounded = Map::new();
    rounded.insert("id".into(), Value::from(1e20));
    put_frontmatter(&s, "people/a", rounded);
    assert_ne!(revision(&s, "people/a"), a, "a different numeric value");
    let mut unscaled = Map::new();
    unscaled.insert("id".into(), Value::from(1.5));
    put_frontmatter(&s, "people/b", unscaled);
    assert_eq!(revision(&s, "people/b"), b, "1.5 is the numeric 1.50");
}

#[test]
fn a_revert_to_a_number_that_rounds_alike_is_a_change() {
    let s = configured_native_store();
    import(
        &s,
        "pages",
        vec![
            page_row("7", "people/a", r#"{"id": 100000000000000000001}"#),
            page_row("8", "people/b", r#"{"id": 100000000000000000001}"#),
        ],
    );
    import(
        &s,
        "page_versions",
        vec![
            same_body_version("31", "7", r#"{"id": 100000000000000000002}"#),
            same_body_version("32", "8", r#"{"id": 100000000000000000001.00}"#),
        ],
    );
    let (a, b) = (revision(&s, "people/a"), revision(&s, "people/b"));
    s.revert_to_version("people/a", 31, &SourceOption::default())
        .unwrap();
    s.revert_to_version("people/b", 32, &SourceOption::default())
        .unwrap();
    assert_ne!(revision(&s, "people/a"), a, "a different numeric value");
    assert_eq!(revision(&s, "people/b"), b, "the same numeric value");
    let id = "100000000000000000002";
    assert_eq!(holders(&s, id), one("people/a", id));
}

/// `createPageVersion` inserts `JSON.stringify` of the page it read, so the snapshot holds the
/// `f64` digits, and a revert to it brings those back.
#[test]
fn a_new_version_holds_the_digits_of_the_value() {
    let s = configured_native_store();
    import(
        &s,
        "pages",
        vec![page_row("7", "people/a", r#"{"id": 1.50}"#)],
    );
    let version = s.create_version("people/a", None).unwrap();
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
    assert_eq!((found("1.50"), found("1.5}")), (0, 1));
    let version_id = version["id"].as_i64().expect("version id");
    s.revert_to_version("people/a", version_id, &SourceOption::default())
        .unwrap();
    assert_eq!(holders(&s, "1.5"), one("people/a", "1.5"));
}

#[test]
fn a_duplicate_lookup_matches_the_kept_id() {
    let s = configured_native_store();
    import(
        &s,
        "pages",
        vec![page_row("1", "people/a", r#"{"id": 1.50}"#)],
    );
    let found = s
        .find_duplicate_page(
            "default",
            &crate::page_ops::DuplicateQuery {
                hash: "no-such-hash".into(),
                frontmatter_id: Some("1.50".into()),
                exclude_slug: None,
            },
        )
        .unwrap();
    assert_eq!(
        found
            .and_then(|v| v["slug"].as_str().map(str::to_owned))
            .as_deref(),
        Some("people/a")
    );
}

/// `frontmatter - keys` and `frontmatter || entries` edit the stored `jsonb`, so the numbers they
/// leave alone keep their digits.
#[test]
fn an_in_place_edit_keeps_the_untouched_digits() {
    let s = configured_native_store();
    let mut atom = page_row("2", "atoms/b", r#"{"id": 2.50, "n": 1}"#);
    atom.insert("type".into(), Some("atom".into()));
    import(
        &s,
        "pages",
        vec![
            page_row("1", "people/a", r#"{"id": 1.50, "drop": "x"}"#),
            atom,
        ],
    );
    s.remove_page_frontmatter_keys("default", 1, &["drop".to_owned()])
        .unwrap();
    assert_eq!(holders(&s, "1.50"), one("people/a", "1.50"));
    let mut entries = Map::new();
    entries.insert("n".into(), Value::from(2));
    s.stamp_page_frontmatter(&crate::trust::derivation::FrontmatterStampSpec {
        match_kind: "atom_source_hash".into(),
        source_id: "default".into(),
        slugs: vec!["atoms/b".into()],
        entries,
    })
    .unwrap();
    assert_eq!(holders(&s, "2.50"), one("atoms/b", "2.50"));
    let read = s.read().unwrap();
    let page = crate::pages::read_page(&*read, "default", "atoms/b")
        .unwrap()
        .unwrap();
    assert_eq!(page.frontmatter.field_text("n").as_deref(), Some("2"));
}

/// Postgres compares `jsonb` numbers by value, so `1` and `1.0` are one number.
#[test]
fn a_write_of_the_same_number_in_another_form_is_not_a_change() {
    let s = configured_native_store();
    import(&s, "pages", vec![page_row("1", "people/a", r#"{"n": 1}"#)]);
    let before = revision(&s, "people/a");
    let mut frontmatter = Map::new();
    frontmatter.insert("n".into(), Value::from(1.0));
    put_frontmatter(&s, "people/a", frontmatter);
    assert_eq!(revision(&s, "people/a"), before);
}

/// `frontmatter || entries` replaces the stamped number: a value that rounds alike is a new
/// revision, a scale-only change is written without one.
#[test]
fn a_stamp_writes_the_number_it_sends() {
    let s = configured_native_store();
    let atom = |id: &str, slug: &str, frontmatter: &str| {
        let mut row = page_row(id, slug, frontmatter);
        row.insert("type".into(), Some("atom".into()));
        row
    };
    import(
        &s,
        "pages",
        vec![
            atom("1", "atoms/a", r#"{"id": 100000000000000000001}"#),
            atom("2", "atoms/b", r#"{"id": 1.50}"#),
        ],
    );
    let (a, b) = (revision(&s, "atoms/a"), revision(&s, "atoms/b"));
    let stamp = |slug: &str, id: f64| {
        let mut entries = Map::new();
        entries.insert("id".into(), Value::from(id));
        s.stamp_page_frontmatter(&crate::trust::derivation::FrontmatterStampSpec {
            match_kind: "atom_source_hash".into(),
            source_id: "default".into(),
            slugs: vec![slug.into()],
            entries,
        })
        .unwrap();
    };
    stamp("atoms/a", 1e20);
    stamp("atoms/b", 1.5);
    assert_ne!(revision(&s, "atoms/a"), a, "a different numeric value");
    assert_eq!(revision(&s, "atoms/b"), b, "1.5 is the numeric 1.50");
    let id = "100000000000000000000";
    assert_eq!(holders(&s, id), one("atoms/a", id));
    assert_eq!(holders(&s, "1.5"), one("atoms/b", "1.5"));
}

/// Ordinary stored SQL frontmatter takes PageRecord's real serializer and decoder on every
/// write/read. JS putPage cannot supply the scale or integer digits in this seed text.
#[test]
fn ordinary_frontmatter_keeps_exact_digits_through_page_record_and_sibling_text() {
    use crate::cli_reads::entities::SiblingCandidateQuery;
    use crate::pages::{read_page, write_page};
    let s = configured_native_store();
    let raw = r#"{"price":1.50,"big":98765432109876543210,"identity":{"price":1.50,"big":98765432109876543210,"nested":[1.50,{},"caf\u00e9"]}}"#;
    // Same import_relation path as the Postgres shadow seed; no test-only raw KV insertion.
    import(
        &s,
        "pages",
        vec![page_row("1", "people/exact-ordinary", raw)],
    );
    s.write(|tx| {
        let page = read_page(tx, "default", "people/exact-ordinary")?.unwrap();
        write_page(tx, &page)
    })
    .unwrap();
    let read = s.read().unwrap();
    let page = read_page(&*read, "default", "people/exact-ordinary")
        .unwrap()
        .unwrap();
    assert_eq!(
        page.frontmatter.field_text("price").as_deref(),
        Some("1.50")
    );
    assert_eq!(
        page.frontmatter.field_text("big").as_deref(),
        Some("98765432109876543210")
    );
    drop(read);
    let rows = s
        .read_identity_sibling_candidates(
            "default",
            &SiblingCandidateQuery {
                types: vec!["person".into()],
                subject: "alice example".into(),
                limit: 1,
                ..SiblingCandidateQuery::default()
            },
        )
        .unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(
        rows[0].identity.as_deref(),
        Some("{\"big\": 98765432109876543210, \"price\": 1.50, \"nested\": [1.50, {}, \"café\"]}")
    );
}

#[test]
fn postgres_maximum_float_text_imports_and_reads_after_reopen() {
    let dir = std::path::PathBuf::from(format!(
        "/var/tmp/p8-floatrt-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let s = Store::open_dir(&dir, crate::OpenOptions::default()).unwrap();
    s.configure_seed_fingerprint_context("seed-1", "native-v1")
        .unwrap();
    let digits = format!("{}{}", "17976931348623157", "0".repeat(292));
    let fm = format!(r#"{{"identity":{},"price":1.50}}"#, digits);
    import(&s, "pages", vec![page_row("1", "people/max-float", &fm)]);
    drop(s);
    let s = Store::open_dir(&dir, crate::OpenOptions::default()).unwrap();
    let read = s.read().unwrap();
    let page = crate::pages::read_page(&*read, "default", "people/max-float")
        .unwrap()
        .unwrap();
    assert_eq!(page.frontmatter.field_text("identity"), Some(digits));
    assert_eq!(
        page.frontmatter.field_text("price").as_deref(),
        Some("1.50")
    );
    drop(read);
    drop(s);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn ordinary_wide_float_keeps_its_bits_after_page_record_reopen() {
    let dir = std::path::PathBuf::from(format!(
        "/var/tmp/p8-floatrt-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let s = Store::open_dir(&dir, crate::OpenOptions::default()).unwrap();
    s.configure_seed_fingerprint_context("seed-1", "native-v1")
        .unwrap();
    let mut fm = Map::new();
    let value = 29149138723805094000.0_f64;
    fm.insert("value".into(), Value::from(value));
    put_frontmatter(&s, "people/wide-float", fm);
    drop(s);
    let s = Store::open_dir(&dir, crate::OpenOptions::default()).unwrap();
    let read = s.read().unwrap();
    let page = crate::pages::read_page(&*read, "default", "people/wide-float")
        .unwrap()
        .unwrap();
    assert_eq!(
        page.frontmatter["value"].as_f64().unwrap().to_bits(),
        value.to_bits()
    );
    drop(read);
    drop(s);
    std::fs::remove_dir_all(dir).unwrap();
}
