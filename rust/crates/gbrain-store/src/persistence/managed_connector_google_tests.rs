//! The Google connector sync's statements (`managed_connector_google.rs`, row 70a): each case writes the pages and loops
//! as the store keeps them and checks what the Postgres text of the name answers
//! (src/core/engine-sql/managed-connector-statements.ts).

use crate::Store;
use crate::env::iso;
use crate::facts::loops::OpenLoopUpsert;
use crate::pages::{PageInput, PutPageOptions};
use crate::test_support::store;
use serde_json::{Value, json};

const DAY_US: i64 = 86_400_000_000;

fn rows(s: &Store, name: &str, params: Value) -> Vec<Value> {
    s.sync_store_rows(name, params.as_array().unwrap())
        .unwrap()
        .as_array()
        .unwrap()
        .clone()
}

/// Puts a live page of `page_type` on `default` with the frontmatter `fm`, at its slug as the source path.
fn page(s: &Store, slug: &str, page_type: &str, fm: Value) {
    let input = PageInput {
        page_type: page_type.into(),
        title: slug.into(),
        compiled_truth: "body".into(),
        frontmatter: fm.as_object().cloned(),
        source_path: Some(format!("{slug}.md")),
        ..PageInput::default()
    };
    let options = PutPageOptions {
        index: Some(false),
        ..PutPageOptions::default()
    };
    s.put_page(slug, &input, &options).unwrap();
}

fn now_us() -> i64 {
    let since = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap();
    i64::try_from(since.as_micros()).unwrap()
}

/// Upserts a loop on `default`; `fields` overrides the defaults (camelCase, as `upsertOpenLoop` takes them).
fn open_loop(s: &Store, key: &str, fields: Value) -> i64 {
    let mut input = json!({
        "sourceId": "default", "dedupKey": key, "loopType": "unanswered_inbound", "summary": key, "evidence": [],
        "detector": "deterministic_thread",
    });
    for (k, v) in fields.as_object().unwrap() {
        input[k] = v.clone();
    }
    let input: OpenLoopUpsert = serde_json::from_value(input).unwrap();
    s.upsert_open_loop(&input).unwrap().id
}

#[test]
fn the_page_lookups_read_live_pages_of_the_source_by_frontmatter_key() {
    let s = store();
    page(
        &s,
        "people/ann",
        "person",
        json!({ "google_contact_id": "people/c1" }),
    );
    page(
        &s,
        "people/bob",
        "person",
        json!({ "google_contact_id": "people/c2" }),
    );
    s.soft_delete_page("people/bob", Some("default")).unwrap();
    page(
        &s,
        "calendar/2026/e1",
        "calendar-event",
        json!({ "event_id": "e1", "start": "2026-06-14T10:00:00Z" }),
    );
    page(&s, "notes/e1", "note", json!({ "event_id": "e1" }));
    page(
        &s,
        "calendar/2026/e2",
        "calendar-event",
        json!({ "summary": "no id" }),
    );
    page(&s, "emails/2026/t1", "email", json!({ "thread_id": "t1" }));

    let contact = |id: &str| rows(&s, "google_contact_page_path", json!(["default", id]));
    assert_eq!(
        contact("people/c1"),
        vec![json!({ "source_path": "people/ann.md" })]
    );
    assert!(
        contact("people/c2").is_empty(),
        "a deleted page is not found"
    );
    assert!(
        rows(
            &s,
            "google_contact_page_path",
            json!(["other", "people/c1"])
        )
        .is_empty()
    );

    let event = |id: &str| rows(&s, "google_event_page_path", json!(["default", id]));
    assert_eq!(
        event("e1"),
        vec![json!({ "source_path": "calendar/2026/e1.md" })]
    );
    assert!(event("e9").is_empty());

    assert_eq!(
        rows(&s, "google_calendar_pages", json!(["default"])),
        vec![
            json!({ "source_path": "calendar/2026/e1.md", "event_id": "e1", "start_iso": "2026-06-14T10:00:00Z" })
        ],
        "only calendar pages with an event id"
    );
    let emails = rows(&s, "google_email_pages", json!(["default"]));
    assert_eq!(emails.len(), 1);
    assert_eq!(emails[0]["slug"], "emails/2026/t1");
    assert_eq!(emails[0]["source_path"], "emails/2026/t1.md");
    assert_eq!(emails[0]["frontmatter"]["thread_id"], "t1");

    assert_eq!(
        rows(&s, "live_page_labels", json!(["default", "people/ann"])),
        vec![json!({ "type": "person", "frontmatter": { "google_contact_id": "people/c1" } })]
    );
    assert!(rows(&s, "live_page_labels", json!(["default", "people/bob"])).is_empty());
    assert_eq!(
        rows(
            &s,
            "live_page_slugs_by_path",
            json!(["default", "people/ann.md"])
        ),
        vec![json!({ "slug": "people/ann" })]
    );
    assert!(
        rows(
            &s,
            "live_page_slugs_by_path",
            json!(["default", "people/bob.md"])
        )
        .is_empty()
    );
}

#[test]
fn the_grace_backfill_reads_recent_email_threads_with_no_open_reply_owed_loop() {
    let s = store();
    let email = |slug: &str, thread: &str, date: &str| {
        page(
            &s,
            slug,
            "email",
            json!({ "thread_id": thread, "date": date }),
        );
    };
    email("emails/a", "ta", "2026-06-10T00:00:00Z");
    email("emails/b", "tb", "2026-06-12T00:00:00Z");
    email("emails/c", "tc", "2026-06-12T00:00:00Z");
    email("emails/d", "td", "2026-06-13T00:00:00Z");
    page(
        &s,
        "notes/e",
        "note",
        json!({ "thread_id": "te", "date": "2026-06-13T00:00:00Z" }),
    );
    page(
        &s,
        "emails/f",
        "email",
        json!({ "date": "2026-06-13T00:00:00Z" }),
    );
    let at = "2026-06-12T00:00:00Z";
    // tc has an open reply-owed loop; td has only a closed one and a commitment.
    open_loop(&s, "c", json!({ "threadId": "tc", "lastActivityAt": at }));
    let closed = open_loop(&s, "d", json!({ "threadId": "td", "lastActivityAt": at }));
    s.close_open_loop(Some("default"), closed, "done", "user")
        .unwrap();
    open_loop(
        &s,
        "d2",
        json!({ "threadId": "td", "loopType": "commitment_owed_by_me", "detector": "llm_extract", "lastActivityAt": at }),
    );
    assert_eq!(
        rows(
            &s,
            "google_grace_backfill_pages",
            json!(["default", "2026-06-11T00:00:00.000Z"])
        ),
        vec![
            json!({ "slug": "emails/b", "thread_id": "tb" }),
            json!({ "slug": "emails/d", "thread_id": "td" })
        ]
    );
}

#[test]
fn the_sender_backfill_takes_each_senders_newest_open_inbound_loop_with_its_count() {
    let s = store();
    let inbound = |key: &str, email: &str, thread: &str, at: &str| {
        open_loop(
            &s,
            key,
            json!({ "counterpartyEmail": email, "threadId": thread, "pageSlug": format!("emails/{thread}"), "lastActivityAt": at }),
        )
    };
    inbound("b1", "b@example.com", "tb1", "2026-06-10T00:00:00Z");
    inbound("b2", "b@example.com", "tb2", "2026-06-12T00:00:00Z");
    inbound("b3", "b@example.com", "tb3", "2026-06-11T00:00:00Z");
    inbound("a1", "a@example.com", "ta1", "2026-06-09T00:00:00Z");
    // Excluded: closed, outbound, no thread, no email.
    let closed = inbound("a2", "a@example.com", "ta2", "2026-06-13T00:00:00Z");
    s.close_open_loop(Some("default"), closed, "done", "user")
        .unwrap();
    open_loop(
        &s,
        "a3",
        json!({ "counterpartyEmail": "a@example.com", "threadId": "ta3", "loopType": "unanswered_outbound",
            "lastActivityAt": "2026-06-14T00:00:00Z" }),
    );
    open_loop(
        &s,
        "a4",
        json!({ "counterpartyEmail": "a@example.com", "lastActivityAt": "2026-06-14T00:00:00Z" }),
    );
    open_loop(
        &s,
        "x1",
        json!({ "threadId": "tx", "lastActivityAt": "2026-06-14T00:00:00Z" }),
    );
    let found = rows(&s, "google_sender_backfill_threads", json!(["default"]));
    assert_eq!(found.len(), 2, "{found:?}");
    assert_eq!(
        (
            found[0]["thread_id"].clone(),
            found[0]["page_slug"].clone(),
            found[0]["n"].clone()
        ),
        (json!("ta1"), json!("emails/ta1"), json!(1))
    );
    assert_eq!(
        (found[1]["thread_id"].clone(), found[1]["n"].clone()),
        (json!("tb2"), json!(3))
    );
    assert!(
        found[1]["last_activity_at"]
            .as_str()
            .unwrap()
            .starts_with("2026-06-12T00:00:00")
    );
    assert!(rows(&s, "google_sender_backfill_threads", json!(["other"])).is_empty());
}

#[test]
fn the_staleness_pass_closes_only_overdue_or_quiet_open_extracted_loops() {
    let s = store();
    let now = now_us();
    let ago = |days: i64| iso(now - days * DAY_US);
    let extracted = |key: &str, last: i64, due: Option<i64>| {
        open_loop(
            &s,
            key,
            json!({ "loopType": "commitment_owed_by_me", "detector": "llm_extract", "lastActivityAt": ago(last),
                "dueAt": due.map(ago) }),
        )
    };
    let quiet = extracted("quiet", 100, None);
    let overdue = extracted("overdue", 20, Some(20));
    extracted("overdue-but-active", 2, Some(20));
    extracted("due-soon", 20, Some(2));
    extracted("fresh", 30, None);
    open_loop(&s, "deterministic", json!({ "lastActivityAt": ago(100) }));
    let closed = extracted("closed", 100, None);
    s.close_open_loop(Some("default"), closed, "done", "user")
        .unwrap();

    let ids = |found: Value| -> Vec<i64> {
        found
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["id"].as_i64().unwrap())
            .collect()
    };
    assert_eq!(
        ids(s
            .sync_store_write("stale_extracted_loops", &[json!("default")])
            .unwrap()),
        vec![quiet, overdue]
    );
    assert!(
        ids(s
            .sync_store_write("stale_extracted_loops", &[json!("default")])
            .unwrap())
        .is_empty(),
        "a second pass closes none"
    );
    let listed = s
        .list_open_loops(&serde_json::from_value(json!({ "status": "stale" })).unwrap())
        .unwrap();
    let mut stale: Vec<(String, Value)> = listed
        .iter()
        .map(|r| {
            (
                r["dedup_key"].as_str().unwrap().to_owned(),
                r["closed_by"].clone(),
            )
        })
        .collect();
    stale.sort_by(|a, b| a.0.cmp(&b.0));
    assert_eq!(
        stale,
        vec![
            ("overdue".to_owned(), json!("staleness")),
            ("quiet".to_owned(), json!("staleness"))
        ]
    );
}
