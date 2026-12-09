//! The meetings connector's page lookup and link extraction's attendance lookup (`meeting_pages.rs`). The three-arm
//! cases are test/engine-parity/meeting-pages.test.ts and attendance-pages.test.ts; these pin the lowest-id pick, the
//! live-page filter, the type filter and the `lower()` title and alias match.

mod common;

use common::{TempDir, open};
use gbrain_store::Store;
use gbrain_store::meeting_pages::{AttendanceInput, attendance_fold};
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
fn attendance_matches_rank_email_then_exact_then_slug() {
    let dir = TempDir::new("meeting-pages-attendance");
    let store = open(&dir);
    page(&store, "people/alice", "person", "Alice Example", json!({}));
    page(
        &store,
        "people/bob",
        "person",
        "Robert",
        json!({ "aliases": ["Bobby", 7, null], "email": " MAILTO:Bob@Example.com " }),
    );
    page(
        &store,
        "people/jose",
        "person",
        "Jos\u{e9}  \u{d8}rsted",
        json!({ "emails": ["jose@example.com"] }),
    );
    page(&store, "people/sam-a", "person", "Sam Alpha", json!({}));
    page(&store, "people/sam-b", "person", "SAM", json!({}));
    page(&store, "notes/erin", "note", "Erin", json!({}));
    let m = |slugs: &[&str], name: &str, email: &str, prefix: &str, folded: &str| {
        let lookup: AttendanceInput = serde_json::from_value(json!({
            "slugs": slugs, "lookupName": name, "email": email, "firstPrefix": prefix, "foldedName": folded,
        }))
        .unwrap();
        store
            .list_attendance_matches("default", &lookup)
            .unwrap()
            .into_iter()
            .map(|r| (r.slug, r.by_email, r.exact, r.has_email))
            .collect::<Vec<_>>()
    };
    let row = |slug: &str, by_email: bool, exact: bool, has_email: bool| {
        (slug.to_owned(), by_email, exact, has_email)
    };
    assert_eq!(
        m(&["people/alice"], "nobody", "", "", "nobody"),
        vec![row("people/alice", false, true, false)]
    );
    assert_eq!(
        m(&[], "ALICE example", "", "", "alice example"),
        vec![row("people/alice", false, true, false)]
    );
    assert_eq!(
        m(&[], "7", "", "", "7"),
        vec![row("people/bob", false, true, true)]
    );
    assert_eq!(
        m(&[], "", "bob@example.com", "", ""),
        vec![row("people/bob", true, false, true)]
    );
    assert_eq!(
        m(&[], "jose orsted", "", "", "jose orsted"),
        vec![row("people/jose", false, true, true)]
    );
    assert_eq!(
        m(&[], "sam", "", "sam %", "sam"),
        vec![
            row("people/sam-b", false, true, false),
            row("people/sam-a", false, false, false)
        ]
    );
    assert!(m(&[], "Erin", "", "", "erin").is_empty());
    assert_eq!(
        attendance_fold(" Stra\u{df}e \t \u{152}uvre "),
        "strasse oeuvre"
    );
}
