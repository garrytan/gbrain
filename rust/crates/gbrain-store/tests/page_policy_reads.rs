//! The six limited or single-page reads a remote caller's page policy must reach before they rank,
//! limit or answer: the prefix title match (limit 3), the prefix candidate list (limit and
//! `connection_count`), the seed title read (limit 2), the anchored pages (limit 10), the page
//! title and the page reference date. A page the policy hides never takes a place, never moves a
//! count and never answers.

mod common;

use common::{TempDir, open};
use gbrain_store::Store;
use gbrain_store::facts::PrivacyPolicy;
use gbrain_store::links::AddLinkOptions;
use gbrain_store::pages::{PageInput, PutPageOptions};
use gbrain_store::sources::SourceInput;
use serde_json::{Value, json};

fn put(store: &Store, source: &str, slug: &str, page: Value) {
    let input: PageInput = serde_json::from_value(page).unwrap();
    let opts: PutPageOptions = serde_json::from_value(json!({"sourceId": source})).unwrap();
    store.put_page(slug, &input, &opts).unwrap();
}

fn page(t: &str, title: &str, body: &str, fm: Value) -> Value {
    json!({"type": t, "title": title, "compiled_truth": body, "frontmatter": fm})
}

fn hidden() -> Value {
    json!({"visibility": "private"})
}

fn policy() -> PrivacyPolicy {
    PrivacyPolicy {
        honor_aliases: true,
        entity_privacy: true,
        ..Default::default()
    }
}

fn strings(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| s.to_string()).collect()
}

fn link(store: &Store, from: &str, to: &str) {
    let options: AddLinkOptions =
        serde_json::from_value(json!({"linkType": "works_at", "context": "c"})).unwrap();
    store.add_link(from, to, &options).unwrap();
}

fn open_with_other(dir: &TempDir) -> Store {
    let store = open(dir);
    store
        .upsert_source(&SourceInput {
            id: "other".into(),
            ..Default::default()
        })
        .unwrap();
    store
}

#[test]
fn the_prefix_title_read_skips_hidden_pages_before_its_limit_of_three() {
    let dir = TempDir::new("pp-title-matches");
    let store = open(&dir);
    // The hidden pages sort first by slug, so a limit applied before the policy would give them
    // all three places and answer nothing.
    for n in 0..4 {
        put(
            &store,
            "default",
            &format!("companies/acme-a{n}"),
            page("company", "Acme", "Acme.", hidden()),
        );
    }
    put(
        &store,
        "default",
        "companies/acme-z",
        page("company", "Acme", "Acme.", json!({})),
    );
    let read = |policy: Option<&PrivacyPolicy>| -> Vec<String> {
        store
            .read_prefix_title_matches("default", &strings(&["companies/acme-%"]), "Acme", policy)
            .unwrap()
            .into_iter()
            .map(|r| r.slug)
            .collect()
    };
    assert_eq!(read(Some(&policy())), strings(&["companies/acme-z"]));
    assert_eq!(read(None).len(), 3);
}

#[test]
fn the_seed_title_read_skips_hidden_pages_before_its_limit_of_two() {
    let dir = TempDir::new("pp-seed-title");
    let store = open(&dir);
    for n in 0..2 {
        put(
            &store,
            "default",
            &format!("companies/a{n}"),
            page("company", "Widget Co", "Widget.", hidden()),
        );
    }
    put(
        &store,
        "default",
        "companies/z",
        page("company", "Widget Co", "Widget.", json!({})),
    );
    let read = |policy: Option<&PrivacyPolicy>| {
        store
            .read_seed_title_slugs("default", &strings(&["company"]), "widget co", policy)
            .unwrap()
    };
    assert_eq!(read(Some(&policy())), strings(&["companies/z"]));
    assert_eq!(read(None).len(), 2);
}

#[test]
fn the_prefix_candidate_read_applies_the_policy_before_the_limit_and_counts_only_readable_links() {
    let dir = TempDir::new("pp-candidates");
    let store = open_with_other(&dir);
    for n in 0..10 {
        put(
            &store,
            "default",
            &format!("people/alice-{n:02}"),
            page("person", "Alice", "Alice.", json!({})),
        );
    }
    // A hidden candidate with more links and chunks than any readable one ranks first when the
    // policy comes after the limit, and takes a place.
    put(
        &store,
        "default",
        "people/alice-hidden",
        page("person", "Alice", "Alice.", hidden()),
    );
    put(
        &store,
        "default",
        "notes/ally",
        page("note", "Ally", "Ally.", json!({})),
    );
    link(&store, "notes/ally", "people/alice-hidden");
    let read = |policy: Option<&PrivacyPolicy>, sources: Option<&[String]>| -> Vec<(String, i64)> {
        store
            .read_prefix_candidates(
                "default",
                &strings(&["people/alice-%"]),
                10,
                policy,
                sources,
            )
            .unwrap()
            .into_iter()
            .map(|r| (r.slug, r.connection_count))
            .collect()
    };
    let readable = read(Some(&policy()), None);
    assert_eq!(readable.len(), 10);
    assert!(
        readable
            .iter()
            .all(|(slug, _)| slug != "people/alice-hidden")
    );
    assert_eq!(read(None, None)[0].0, "people/alice-hidden");

    // A link to or from a page the policy hides, or one outside the granted sources, adds no
    // count and moves no order.
    put(
        &store,
        "default",
        "notes/hush",
        page("note", "Hush", "Hush.", hidden()),
    );
    put(
        &store,
        "other",
        "notes/elsewhere",
        page("note", "Elsewhere", "Elsewhere.", json!({})),
    );
    let before = read(Some(&policy()), Some(&strings(&["default"])));
    link(&store, "notes/hush", "people/alice-05");
    link(&store, "people/alice-05", "notes/hush");
    assert_eq!(read(Some(&policy()), Some(&strings(&["default"]))), before);
    // The unfiltered count does see the links.
    let plain = read(None, None);
    let count = |rows: &[(String, i64)], slug: &str| rows.iter().find(|r| r.0 == slug).unwrap().1;
    assert!(count(&plain, "people/alice-05") > count(&before, "people/alice-05"));

    // A readable link from a granted source counts; the same link counts for no source outside it.
    link(&store, "notes/ally", "people/alice-03");
    let granted = read(Some(&policy()), Some(&strings(&["default"])));
    assert_eq!(
        count(&granted, "people/alice-03"),
        count(&before, "people/alice-03") + 1
    );
    let none_granted = read(Some(&policy()), Some(&strings(&["other"])));
    assert_eq!(
        count(&none_granted, "people/alice-03"),
        count(&before, "people/alice-03")
    );
    // The granted sources alone narrow the count, with no page policy: the same count as under
    // a policy that hides nothing here, and fewer than the unscoped one.
    let sources_only = read(None, Some(&strings(&["other"])));
    assert_eq!(
        count(&sources_only, "people/alice-03"),
        count(&none_granted, "people/alice-03")
    );
    assert!(count(&read(None, None), "people/alice-03") > count(&sources_only, "people/alice-03"));
}

/// A link counts for a prefix candidate only when the page that authored it (the link's origin) is absent, or is live,
/// readable under the policy and in a granted source: a private or out-of-grant origin moves no count.
#[test]
fn the_prefix_candidate_count_skips_a_link_whose_origin_page_the_caller_may_not_read() {
    let dir = TempDir::new("pp-candidate-origins");
    let store = open_with_other(&dir);
    put(
        &store,
        "default",
        "companies/acme-example",
        page("company", "Acme Example", "Acme.", json!({})),
    );
    for (source, slug, fm) in [
        ("default", "notes/alice-example-open", json!({})),
        ("default", "notes/dana-member-open", json!({})),
        ("default", "notes/eve", hidden()),
        ("other", "notes/carol-example-away", json!({})),
    ] {
        put(&store, source, slug, page("note", slug, "Note.", fm));
    }
    let from_open = |origin: Option<(&str, &str)>| {
        let options: AddLinkOptions = serde_json::from_value(json!({
            "linkType": "mentions", "linkSource": "markdown", "context": "c",
            "originSlug": origin.map(|o| o.1), "originSourceId": origin.map(|o| o.0),
        }))
        .unwrap();
        store
            .add_link(
                "notes/alice-example-open",
                "companies/acme-example",
                &options,
            )
            .unwrap();
    };
    // The page's own content chunks count too: the count the links add is judged against this one.
    let chunks = store
        .read_prefix_candidates(
            "default",
            &strings(&["companies/acme-example"]),
            10,
            None,
            None,
        )
        .unwrap()[0]
        .connection_count;
    from_open(None);
    from_open(Some(("default", "notes/dana-member-open")));
    from_open(Some(("default", "notes/eve")));
    from_open(Some(("other", "notes/carol-example-away")));
    let count = |policy: Option<&PrivacyPolicy>, sources: Option<&[String]>| -> i64 {
        store
            .read_prefix_candidates(
                "default",
                &strings(&["companies/acme-example"]),
                10,
                policy,
                sources,
            )
            .unwrap()[0]
            .connection_count
    };
    let default_only = strings(&["default"]);
    let both = strings(&["default", "other"]);
    assert_eq!(
        count(None, None) - chunks,
        4,
        "an unscoped read counts every link"
    );
    assert_eq!(
        count(Some(&policy()), None) - chunks,
        3,
        "a private origin moves no count"
    );
    assert_eq!(
        count(Some(&policy()), Some(&default_only)) - chunks,
        2,
        "an origin outside the granted sources moves no count"
    );
    assert_eq!(count(Some(&policy()), Some(&both)) - chunks, 3);
    assert_eq!(
        count(None, Some(&default_only)) - chunks,
        3,
        "the grant alone also judges the origin, with no page policy"
    );
}

#[test]
fn the_anchored_page_read_drops_hidden_pages_before_its_limit_and_hides_a_hidden_entity() {
    let dir = TempDir::new("pp-anchored");
    let store = open(&dir);
    put(
        &store,
        "default",
        "people/bob-example",
        page("person", "Bob Example", "Bob.", json!({})),
    );
    put(
        &store,
        "default",
        "people/hush-example",
        page("person", "Hush Example", "Hush.", hidden()),
    );
    // Two readable older mentions against ten newer hidden ones.
    for n in 0..2 {
        put(
            &store,
            "default",
            &format!("notes/old-{n}"),
            page("note", "Old", "Bob Example was here.", json!({})),
        );
    }
    for n in 0..10 {
        put(
            &store,
            "default",
            &format!("notes/new-{n:02}"),
            page("note", "New", "Bob Example was here.", hidden()),
        );
    }
    // A readable page that names the hidden entity must not come back for it.
    put(
        &store,
        "default",
        "notes/names-hush",
        page(
            "note",
            "Names",
            "Hush Example and hush-example were here.",
            json!({}),
        ),
    );
    let read = |slug: &str, policy: Option<&PrivacyPolicy>| {
        store
            .read_entity_anchored_pages("default", slug, policy, None)
            .unwrap()
    };
    let readable = read("people/bob-example", Some(&policy()));
    let mut slugs: Vec<&str> = readable.pages.iter().map(|p| p.slug.as_str()).collect();
    slugs.sort();
    assert_eq!(slugs, ["notes/old-0", "notes/old-1"]);
    assert!(readable.entity.is_some());
    assert_eq!(read("people/bob-example", None).pages.len(), 10);

    // A hidden entity answers exactly like a missing one.
    let hush = read("people/hush-example", Some(&policy()));
    let missing = read("people/missing", Some(&policy()));
    assert!(hush.entity.is_none() && hush.pages.is_empty());
    assert!(missing.entity.is_none() && missing.pages.is_empty());
    assert!(read("people/hush-example", None).entity.is_some());
}

/// A ranking link qualifies a page as anchored to an entity only when the page that authored it (the link's origin) is
/// absent, or is readable under the policy: a link authored by a private page is evidence the caller may not see.
#[test]
fn the_anchored_page_read_skips_a_link_whose_origin_page_the_caller_may_not_read() {
    let dir = TempDir::new("pp-anchored-origins");
    let store = open_with_other(&dir);
    put(
        &store,
        "default",
        "companies/acme-example",
        page("company", "Acme Example", "Acme.", json!({})),
    );
    for (slug, fm) in [
        ("notes/alice-example-open", json!({})),
        ("notes/bob-example-open", json!({})),
        ("notes/carol-example-via-eve", json!({})),
        ("notes/dana-member-open", json!({})),
        ("notes/dana-member-via-away", json!({})),
        ("notes/eve", hidden()),
    ] {
        // None of these names the entity, so a link is the only thing that anchors them.
        put(&store, "default", slug, page("note", slug, "A note.", fm));
    }
    put(
        &store,
        "other",
        "notes/carol-example-away",
        page(
            "note",
            "Carol Example Away",
            "A page of another source.",
            json!({}),
        ),
    );
    for (from, origin) in [
        ("notes/alice-example-open", None),
        (
            "notes/bob-example-open",
            Some(("default", "notes/dana-member-open")),
        ),
        (
            "notes/carol-example-via-eve",
            Some(("default", "notes/eve")),
        ),
        (
            "notes/dana-member-via-away",
            Some(("other", "notes/carol-example-away")),
        ),
    ] {
        let options: AddLinkOptions = serde_json::from_value(json!({
            "linkType": "mentions", "linkSource": "markdown", "context": "c",
            "originSlug": origin.map(|o| o.1), "originSourceId": origin.map(|o| o.0),
        }))
        .unwrap();
        store
            .add_link(from, "companies/acme-example", &options)
            .unwrap();
    }
    let slugs = |policy: Option<&PrivacyPolicy>, grant: Option<&[String]>| -> Vec<String> {
        let mut found: Vec<String> = store
            .read_entity_anchored_pages("default", "companies/acme-example", policy, grant)
            .unwrap()
            .pages
            .into_iter()
            .map(|p| p.slug)
            .collect();
        found.sort();
        found
    };
    let default_only = strings(&["default"]);
    let both = strings(&["default", "other"]);
    assert_eq!(
        slugs(None, None),
        strings(&[
            "notes/alice-example-open",
            "notes/bob-example-open",
            "notes/carol-example-via-eve",
            "notes/dana-member-via-away"
        ]),
        "a local read keeps every anchor"
    );
    assert_eq!(
        slugs(Some(&policy()), None),
        strings(&[
            "notes/alice-example-open",
            "notes/bob-example-open",
            "notes/dana-member-via-away"
        ]),
        "a link a private page authored anchors nothing for a caller"
    );
    assert_eq!(
        slugs(Some(&policy()), Some(&default_only)),
        strings(&["notes/alice-example-open", "notes/bob-example-open"]),
        "a link a page outside the granted sources authored anchors nothing"
    );
    assert_eq!(
        slugs(Some(&policy()), Some(&both)),
        strings(&[
            "notes/alice-example-open",
            "notes/bob-example-open",
            "notes/dana-member-via-away"
        ])
    );
}

#[test]
fn the_page_title_and_reference_date_answer_only_a_live_page_the_policy_admits() {
    let dir = TempDir::new("pp-title-date");
    let store = open(&dir);
    put(
        &store,
        "default",
        "notes/open",
        page("note", "Open", "Open.", json!({})),
    );
    put(
        &store,
        "default",
        "notes/hush",
        page("note", "Hush", "Hush.", hidden()),
    );
    put(
        &store,
        "default",
        "notes/gone",
        page("note", "Gone", "Gone.", json!({})),
    );
    store
        .soft_delete_page("notes/gone", Some("default"))
        .unwrap();
    let p = policy();
    let title = |slug: &str, policy: Option<&PrivacyPolicy>| {
        store.read_page_title("default", slug, policy).unwrap()
    };
    let date = |slug: &str, policy: Option<&PrivacyPolicy>| {
        store
            .read_page_reference_date("default", slug, policy)
            .unwrap()
    };
    assert_eq!(title("notes/open", Some(&p)).as_deref(), Some("Open"));
    assert_eq!(title("notes/hush", Some(&p)), None);
    assert_eq!(title("notes/gone", Some(&p)), None);
    assert_eq!(title("notes/missing", Some(&p)), None);
    assert_eq!(title("notes/hush", None).as_deref(), Some("Hush"));
    assert_eq!(title("notes/gone", None).as_deref(), Some("Gone"));
    assert!(date("notes/open", Some(&p)).is_some());
    assert_eq!(date("notes/hush", Some(&p)), None);
    assert_eq!(date("notes/gone", Some(&p)), None);
    assert!(date("notes/hush", None).is_some());
}
