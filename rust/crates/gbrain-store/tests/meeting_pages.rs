//! The meetings connector's page lookup and link extraction's attendance lookup (`meeting_pages.rs`). The three-arm
//! cases are test/engine-parity/meeting-pages.test.ts and attendance-pages.test.ts; these pin the lowest-id pick, the
//! live-page filter, the type filter and the `lower()` title and alias match.

mod common;

use common::{TempDir, open};
use gbrain_store::Store;
use gbrain_store::meeting_pages::{AttendanceMatchInput, AttendanceMatchRow};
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
fn attendance_matches_report_structured_slug_title_alias_prefix_and_email_evidence() {
    let dir = TempDir::new("meeting-pages-attendance");
    let store = open(&dir);
    page(&store, "people/alice", "person", "Alice Example", json!({ "email": "alice@example.com" }));
    page(
        &store,
        "people/bob",
        "person",
        "Robert",
        json!({ "aliases": ["Bobby", 7], "emails": ["mailto:bob@example.com"] }),
    );
    page(&store, "people/sam-a", "person", "Sam", json!({}));
    page(&store, "people/sam-b", "person", "SAM", json!({}));
    page(&store, "people/sam-c", "person", "sam", json!({}));
    page(&store, "people/sam-email", "person", "Sam Duplicate", json!({ "email": "sam@example.com" }));
    page(&store, "notes/erin", "note", "Erin", json!({}));
    let slugs = |list: &[&str]| list.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();
    let m = |s: &[&str], name: &str, email: &str, first_prefix: &str, folded_name: &str| {
        store.list_attendance_matches("default", &slugs(s), name, &AttendanceMatchInput {
            email: email.to_owned(),
            first_prefix: first_prefix.to_owned(),
            folded_name: folded_name.to_owned(),
        }).unwrap()
    };
    let row = |slug: &str, by_email, exact, has_email| AttendanceMatchRow {
        slug: slug.to_owned(), by_email, exact, has_email,
    };

    assert_eq!(m(&["people/alice"], "nobody", "", "", "nobody"), vec![row("people/alice", false, true, true)]);
    assert_eq!(m(&[], "ALICE example", "", "", "alice example"), vec![row("people/alice", false, true, true)]);
    assert_eq!(m(&[], "bobby", "", "", "bobby"), vec![row("people/bob", false, true, true)]);
    assert_eq!(m(&[], "7", "", "", "7"), vec![row("people/bob", false, true, true)]);
    assert_eq!(m(&[], "sam", "", "sam %", "sam"), vec![
        row("people/sam-a", false, true, false),
        row("people/sam-b", false, true, false),
        row("people/sam-c", false, true, false),
        row("people/sam-email", false, false, true),
    ]);
    assert_eq!(m(&[], "Sam", "sam@example.com", "sam %", "sam"), vec![
        row("people/sam-email", true, false, true),
        row("people/sam-a", false, true, false),
        row("people/sam-b", false, true, false),
        row("people/sam-c", false, true, false),
    ]);
    assert!(m(&[], "Erin", "", "", "erin").is_empty());
    assert!(store.list_attendance_matches("other", &slugs(&["people/alice"]), "Alice Example", &AttendanceMatchInput {
        email: "alice@example.com".to_owned(), first_prefix: "".to_owned(), folded_name: "alice example".to_owned(),
    }).unwrap().is_empty());
}
