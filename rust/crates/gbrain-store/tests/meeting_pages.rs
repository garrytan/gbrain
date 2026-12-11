//! The meetings connector's page lookup and link extraction's attendance lookup (`meeting_pages.rs`). The three-arm
//! cases are test/engine-parity/meeting-pages.test.ts and attendance-pages.test.ts; these pin the lowest-id pick, the
//! live-page filter, the type filter and the `lower()` title and alias match.

mod common;

use common::{TempDir, open};
use gbrain_store::Store;
use gbrain_store::meeting_pages::{AttendanceMatch, AttendanceMatchQuery};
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
    let query = |slugs: &[&str], name: &str, email: &str, first_prefix: &str, folded_name: &str| {
        AttendanceMatchQuery {
            slugs: slugs.iter().map(|slug| (*slug).to_owned()).collect(),
            name: name.to_owned(),
            email: email.to_owned(),
            first_prefix: first_prefix.to_owned(),
            folded_name: folded_name.to_owned(),
        }
    };
    let m = |s: &[&str], name: &str| {
        store
            .list_attendance_matches("default", &query(s, name, "", "", &name.to_lowercase()))
            .unwrap()
    };
    let slugs =
        |matches: Vec<AttendanceMatch>| matches.into_iter().map(|m| m.slug).collect::<Vec<_>>();
    assert_eq!(slugs(m(&["people/alice"], "nobody")), vec!["people/alice"]);
    assert_eq!(slugs(m(&[], "ALICE example")), vec!["people/alice"]);
    assert_eq!(slugs(m(&[], "bobby")), vec!["people/bob"]);
    assert_eq!(slugs(m(&[], "7")), vec!["people/bob"]);
    assert_eq!(
        slugs(m(&[], "sam")),
        vec!["people/sam-a", "people/sam-b", "people/sam-c"]
    );
    assert!(m(&[], "Erin").is_empty());
    assert!(
        store
            .list_attendance_matches(
                "other",
                &query(&["people/alice"], "Alice Example", "", "", "alice example")
            )
            .unwrap()
            .is_empty()
    );

    page(
        &store,
        "people/email",
        "person",
        "Not Alice",
        json!({ "email": "mailto:alice@example.com" }),
    );
    page(&store, "people/first-1", "person", "Alfred", json!({}));
    page(&store, "people/first-2", "person", "Alphonse", json!({}));
    page(&store, "people/first-3", "person", "Althea", json!({}));
    page(&store, "people/first-4", "person", "Alvin", json!({}));
    page(&store, "people/first-5", "person", "Alyssa", json!({}));
    let ranked = store
        .list_attendance_matches(
            "default",
            &query(
                &[],
                "Alice Example",
                "alice@example.com",
                "al%",
                "alice example",
            ),
        )
        .unwrap();
    assert_eq!(ranked.len(), 4);
    assert_eq!(ranked[0].slug, "people/email");
    assert!(ranked[0].by_email);
    assert!(!ranked[0].exact);
    assert_eq!(ranked[1].slug, "people/alice");
    assert!(!ranked[1].by_email);
    assert!(ranked[1].exact);
}
