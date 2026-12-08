//! The meetings connector's page lookup and link extraction's attendance lookup (`meeting_pages.rs`). The three-arm
//! cases are test/engine-parity/meeting-pages.test.ts and attendance-pages.test.ts; these pin the lowest-id pick, the
//! live-page filter, the type filter and the `lower()` title and alias match.

mod common;

use common::{TempDir, open};
use gbrain_store::Store;
use gbrain_store::pages::{PageInput, PutPageOptions};
use serde_json::{Value, json};

fn args<T: serde::de::DeserializeOwned>(v: Value) -> T {
    serde_json::from_value(v).unwrap()
}

fn page(store: &Store, slug: &str, page_type: &str, title: &str, frontmatter: Value) {
    let input = json!({ "type": page_type, "title": title, "compiled_truth": format!("{title} body."), "timeline": "", "frontmatter": frontmatter });
    let options: PutPageOptions = args(json!({ "sourceId": "default" }));
    store
        .put_page(slug, &args::<PageInput>(input), &options)
        .unwrap();
}

#[test]
fn a_meeting_reads_its_lowest_id_live_page() {
    let dir = TempDir::new("meeting-pages-read");
    let store = open(&dir);
    page(
        &store,
        "meetings/b",
        "meeting",
        "B",
        json!({ "meeting_id": "m-1" }),
    );
    page(
        &store,
        "meetings/a",
        "meeting",
        "A",
        json!({ "meeting_id": "m-1" }),
    );
    page(
        &store,
        "meetings/n",
        "meeting",
        "N",
        json!({ "meeting_id": 42 }),
    );
    assert_eq!(
        store.read_meeting_page("default", "m-1").unwrap(),
        json!({ "slug": "meetings/b", "source_path": null })
    );
    assert_eq!(
        store.read_meeting_page("default", "42").unwrap()["slug"],
        json!("meetings/n")
    );
    assert_eq!(
        store.read_meeting_page("default", "m-2").unwrap(),
        Value::Null
    );
    assert_eq!(
        store.read_meeting_page("other", "m-1").unwrap(),
        Value::Null
    );
}

#[test]
fn attendance_matches_person_pages_by_slug_title_or_alias_ignoring_case() {
    let dir = TempDir::new("meeting-pages-attendance");
    let store = open(&dir);
    page(&store, "people/alice", "person", "Alice Example", json!({}));
    page(
        &store,
        "people/bob",
        "person",
        "Robert",
        json!({ "aliases": ["Bobby", 7] }),
    );
    page(&store, "people/sam-a", "person", "Sam", json!({}));
    page(&store, "people/sam-b", "person", "SAM", json!({}));
    page(&store, "people/sam-c", "person", "sam", json!({}));
    page(&store, "notes/erin", "note", "Erin", json!({}));
    let slugs = |list: &[&str]| list.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();
    let m = |s: &[&str], name: &str| {
        store
            .list_attendance_matches("default", &slugs(s), name, "", "", "")
            .unwrap()
            .iter()
            .map(|row| row["slug"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    assert_eq!(m(&["people/alice"], "nobody"), vec!["people/alice"]);
    assert_eq!(m(&[], "ALICE example"), vec!["people/alice"]);
    assert_eq!(m(&[], "bobby"), vec!["people/bob"]);
    assert_eq!(m(&[], "7"), vec!["people/bob"]);
    assert_eq!(
        m(&[], "sam"),
        vec!["people/sam-a", "people/sam-b", "people/sam-c"]
    );
    assert!(m(&[], "Erin").is_empty());
    assert!(
        store
            .list_attendance_matches(
                "other",
                &slugs(&["people/alice"]),
                "Alice Example",
                "",
                "",
                ""
            )
            .unwrap()
            .is_empty()
    );
}

fn rows(
    store: &Store,
    slugs: &[&str],
    name: &str,
    email: &str,
    prefix: &str,
    folded: &str,
) -> Value {
    let slugs: Vec<String> = slugs.iter().map(|s| (*s).to_owned()).collect();
    Value::Array(
        store
            .list_attendance_matches("default", &slugs, name, email, prefix, folded)
            .unwrap(),
    )
}

#[test]
fn attendance_rows_carry_why_a_page_matched_best_first() {
    let dir = TempDir::new("meeting-pages-attendance-rows");
    let store = open(&dir);
    page(
        &store,
        "people/zed",
        "person",
        "Zed One",
        json!({ "email": " MAILTO:Zed@Acme.Example ", "aliases": "Zeddy" }),
    );
    page(
        &store,
        "people/amy",
        "person",
        "Amy Two",
        json!({ "emails": ["a@b.example", null, 3] }),
    );
    page(&store, "people/sam-a", "person", "Sam Alpha", json!({}));
    page(
        &store,
        "people/sam-b",
        "person",
        "Sam Beta",
        json!({ "email": 7 }),
    );
    assert_eq!(
        rows(&store, &[], "Zed", "zed@acme.example", "", ""),
        json!([{ "slug": "people/zed", "by_email": true, "exact": false, "has_email": true }])
    );
    // A string `aliases` is a one-element array; the email order precedes the exact one precedes the slug.
    assert_eq!(
        rows(
            &store,
            &["people/amy"],
            "Zeddy",
            "zed@acme.example",
            "",
            "zeddy"
        ),
        json!([
            { "slug": "people/zed", "by_email": true, "exact": true, "has_email": true },
            { "slug": "people/amy", "by_email": false, "exact": true, "has_email": true }
        ])
    );
    // A single word prefix matches the folded title up to its first space.
    assert_eq!(
        rows(&store, &[], "Sam", "", "sam %", "sam"),
        json!([
            { "slug": "people/sam-a", "by_email": false, "exact": false, "has_email": false },
            { "slug": "people/sam-b", "by_email": false, "exact": false, "has_email": false }
        ])
    );
    assert_eq!(rows(&store, &[], "", "nobody@x.example", "", ""), json!([]));
}

#[test]
fn attendance_folds_accents_like_postgres_and_matches_page_aliases() {
    let dir = TempDir::new("meeting-pages-attendance-fold");
    let store = open(&dir);
    page(
        &store,
        "people/jose",
        "person",
        "José  Ex\u{e6}mple",
        json!({}),
    );
    page(
        &store,
        "people/zora",
        "person",
        "\u{17d}ora Ñandu\u{a0}Łuk",
        json!({ "aliases": ["Þor Straße"] }),
    );
    page(
        &store,
        "people/math",
        "person",
        "\u{1d400}lice Math",
        json!({}),
    );
    page(&store, "people/viaalias", "person", "Someone", json!({}));
    store
        .set_page_aliases("people/viaalias", "default", &["kris tester".to_owned()])
        .unwrap();
    let slug = |v: Value| {
        v.as_array()
            .unwrap()
            .iter()
            .map(|r| r["slug"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    assert_eq!(
        slug(rows(&store, &[], "Jose Example", "", "", "jose example")),
        Vec::<String>::new()
    );
    assert_eq!(
        slug(rows(&store, &[], "Jose Exaemple", "", "", "jose exaemple")),
        vec!["people/jose"]
    );
    assert_eq!(
        slug(rows(&store, &[], "Zora", "", "zora %", "zora")),
        vec!["people/zora"]
    );
    assert_eq!(
        slug(rows(&store, &[], "x", "", "", "thor strasse")),
        vec!["people/zora"]
    );
    assert_eq!(
        slug(rows(&store, &[], "x", "", "", "zora nandu luk")),
        vec!["people/zora"]
    );
    assert_eq!(
        slug(rows(&store, &[], "Alice Math", "", "", "alice math")),
        vec!["people/math"]
    );
    assert_eq!(
        slug(rows(&store, &[], "Kris Tester", "", "", "kris tester")),
        vec!["people/viaalias"]
    );
    // A path-shaped name has an empty fold: no title folds to it and no page alias is looked up.
    assert_eq!(
        slug(rows(&store, &[], "people/x", "", "", "")),
        Vec::<String>::new()
    );
}

/// The corpus `/var/tmp/ms/w2-direct.ts` ran on PGLite and Postgres with the SQL of `attendance-pages.ts`: each call's rows as
/// `slug:by_email exact has_email`.
#[test]
fn attendance_rows_equal_what_pglite_and_postgres_return() {
    let dir = TempDir::new("meeting-pages-attendance-corpus");
    let store = open(&dir);
    page(
        &store,
        "people/zed",
        "person",
        "Zed One",
        json!({ "email": " MAILTO:Zed@Acme.Example ", "aliases": "Zeddy" }),
    );
    page(
        &store,
        "people/amy",
        "person",
        "Amy Two",
        json!({ "emails": ["a@b.example", null, 3] }),
    );
    page(&store, "people/sam-a", "person", "Sam Alpha", json!({}));
    page(
        &store,
        "people/sam-b",
        "person",
        "Sam Beta",
        json!({ "email": 7 }),
    );
    page(&store, "people/jose", "person", "José  Exæmple", json!({}));
    page(
        &store,
        "people/zora",
        "person",
        "Žora Ñandu\u{a0}Łuk",
        json!({ "aliases": ["Þor Straße"] }),
    );
    page(
        &store,
        "people/math",
        "person",
        "\u{1d400}lice Math",
        json!({}),
    );
    page(&store, "people/viaalias", "person", "Someone", json!({}));
    store
        .set_page_aliases("people/viaalias", "default", &["kris tester".to_owned()])
        .unwrap();
    let call =
        |slugs: &[&str], name: &str, email: &str, prefix: &str, folded: &str| -> Vec<String> {
            rows(&store, slugs, name, email, prefix, folded)
                .as_array()
                .unwrap()
                .iter()
                .map(|r| {
                    let bit = |k: &str| r[k].as_bool().unwrap() as u8;
                    format!(
                        "{}:{}{}{}",
                        r["slug"].as_str().unwrap(),
                        bit("by_email"),
                        bit("exact"),
                        bit("has_email")
                    )
                })
                .collect()
        };
    assert_eq!(
        call(&[], "Zed", "zed@acme.example", "", ""),
        ["people/zed:101"]
    );
    assert_eq!(
        call(&["people/amy"], "Zeddy", "zed@acme.example", "", "zeddy"),
        ["people/zed:111", "people/amy:011"]
    );
    assert_eq!(
        call(&[], "Sam", "", "sam %", "sam"),
        ["people/sam-a:000", "people/sam-b:000"]
    );
    assert!(call(&[], "", "nobody@x.example", "", "").is_empty());
    assert!(call(&[], "Jose Example", "", "", "jose example").is_empty());
    assert_eq!(
        call(&[], "Jose Exaemple", "", "", "jose exaemple"),
        ["people/jose:010"]
    );
    assert_eq!(call(&[], "Zora", "", "zora %", "zora"), ["people/zora:000"]);
    assert_eq!(call(&[], "x", "", "", "thor strasse"), ["people/zora:010"]);
    assert_eq!(
        call(&[], "x", "", "", "zora nandu luk"),
        ["people/zora:010"]
    );
    assert_eq!(
        call(&[], "Alice Math", "", "", "alice math"),
        ["people/math:010"]
    );
    assert_eq!(
        call(&[], "Kris Tester", "", "", "kris tester"),
        ["people/viaalias:010"]
    );
    assert!(call(&["x"], "people/x", "", "", "").is_empty());
    assert_eq!(
        call(&[], "a", "", "a_%", "a"),
        ["people/amy:001", "people/math:000"]
    );
    assert_eq!(
        call(&[], "Sam", "", "%", "sam"),
        [
            "people/amy:001",
            "people/jose:000",
            "people/math:000",
            "people/sam-a:000"
        ]
    );
}
