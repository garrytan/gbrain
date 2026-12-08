//! The search-ranking page reads (cli_reads/search_reads_pages.rs): what each answers from the
//! store's page records.

mod common;

use common::{TempDir, open};
use gbrain_store::Store;
use gbrain_store::cli_reads::search_reads_pages::{LivePageRef, PageTwinQuery};
use gbrain_store::facts::PrivacyPolicy;
use gbrain_store::pages::{PageInput, PutPageOptions};
use gbrain_store::sources::{SourceInput, SourceSyncStampOptions};
use serde_json::{Value, json};

fn source(store: &Store, id: &str) {
    store
        .upsert_source(&SourceInput {
            id: id.into(),
            name: Some(id.into()),
            ..SourceInput::default()
        })
        .unwrap();
}

fn page(store: &Store, source_id: &str, slug: &str, page_type: &str, frontmatter: Value) -> u64 {
    let input = PageInput {
        page_type: page_type.into(),
        title: slug.into(),
        compiled_truth: format!("body of {slug}"),
        frontmatter: frontmatter.as_object().cloned(),
        ..PageInput::default()
    };
    let options = PutPageOptions {
        source_id: Some(source_id.into()),
        ..PutPageOptions::default()
    };
    store.put_page(slug, &input, &options).unwrap()["id"]
        .as_u64()
        .unwrap()
}

fn live_ref(source_id: &str, slug: &str) -> LivePageRef {
    LivePageRef {
        source_id: source_id.into(),
        slug: slug.into(),
    }
}

#[test]
fn slugs_ending_in_match_the_whole_slug_or_a_literal_suffix_after_a_slash() {
    let dir = TempDir::new("search-pages-slugs");
    let store = open(&dir);
    source(&store, "other");
    for slug in [
        "people/widget",
        "companies/widget",
        "notes/widget",
        "widget",
        "notes/a-b",
        "notes/gone",
        "notes/xwidget",
    ] {
        page(&store, "default", slug, "note", json!({}));
    }
    page(&store, "other", "notes/solo", "note", json!({}));
    store
        .soft_delete_page("notes/gone", Some("default"))
        .unwrap();

    // Four match; the two oldest come back.
    assert_eq!(
        store.slugs_ending_in("default", "widget").unwrap(),
        ["people/widget", "companies/widget"]
    );
    assert!(store.slugs_ending_in("default", "a%b").unwrap().is_empty());
    assert!(store.slugs_ending_in("default", "a_b").unwrap().is_empty());
    assert!(
        store
            .slugs_ending_in("default", "WIDGET")
            .unwrap()
            .is_empty()
    );
    assert!(store.slugs_ending_in("default", "gone").unwrap().is_empty());
    assert!(store.slugs_ending_in("default", "solo").unwrap().is_empty());
    assert!(store.slugs_ending_in("oth", "solo").unwrap().is_empty());
    assert_eq!(
        store.slugs_ending_in("other", "solo").unwrap(),
        ["notes/solo"]
    );
}

#[test]
fn generated_pages_in_reads_deleted_and_other_source_pages_by_id() {
    let dir = TempDir::new("search-pages-generated");
    let store = open(&dir);
    source(&store, "other");
    let dream = page(
        &store,
        "default",
        "notes/dream",
        "note",
        json!({ "dream_generated": true }),
    );
    let text = page(
        &store,
        "default",
        "notes/text",
        "note",
        json!({ "dream_generated": "true" }),
    );
    let nested = page(
        &store,
        "default",
        "notes/nested",
        "note",
        json!({ "meta": { "dream_generated": true } }),
    );
    let receipt = page(
        &store,
        "default",
        "notes/receipt",
        "extract_receipt",
        json!({}),
    );
    let other = page(
        &store,
        "other",
        "notes/dream",
        "note",
        json!({ "dream_generated": true }),
    );
    let human = page(&store, "default", "notes/human", "note", json!({}));
    store
        .soft_delete_page("notes/receipt", Some("default"))
        .unwrap();

    let ids = [human, other, receipt, nested, text, dream, dream];
    let ids: Vec<i64> = ids.iter().map(|&id| id as i64).collect();
    let rows = store.generated_pages_in(&ids).unwrap();
    let found: Vec<u64> = rows.iter().map(|r| r.id).collect();
    assert_eq!(found, [dream, text, receipt, other]);
    assert_eq!(
        rows[0].compiled_truth.as_deref(),
        Some("body of notes/dream")
    );
    assert_eq!(
        Value::Object(rows[1].frontmatter.clone()),
        json!({ "dream_generated": "true" })
    );
    assert!(store.generated_pages_in(&[]).unwrap().is_empty());
    assert!(
        store
            .generated_pages_in(&[0, -1, i64::from(i32::MAX)])
            .unwrap()
            .is_empty()
    );
    let err = store
        .generated_pages_in(&[dream as i64, i64::from(i32::MAX) + 1])
        .unwrap_err();
    assert_eq!(err.code, "invalid_argument");
}

#[test]
fn live_page_ids_at_give_each_live_page_once_matching_source_and_slug() {
    let dir = TempDir::new("search-pages-live");
    let store = open(&dir);
    source(&store, "other");
    let a = page(&store, "default", "notes/a", "note", json!({}));
    let other_a = page(&store, "other", "notes/a", "note", json!({}));
    page(&store, "default", "notes/gone", "note", json!({}));
    page(&store, "other", "notes/only-other", "note", json!({}));
    store
        .soft_delete_page("notes/gone", Some("default"))
        .unwrap();

    let refs = [
        live_ref("other", "notes/a"),
        live_ref("default", "notes/a"),
        live_ref("default", "notes/a"),
        live_ref("default", "notes/gone"),
        live_ref("default", "notes/only-other"),
        live_ref("missing", "notes/a"),
    ];
    assert_eq!(store.live_page_ids_at(&refs).unwrap(), [a, other_a]);
    assert!(store.live_page_ids_at(&[]).unwrap().is_empty());
}

fn twin_page(store: &Store, source_id: &str, slug: &str, frontmatter: Value) -> u64 {
    let input = PageInput {
        page_type: "note".into(),
        title: slug.into(),
        compiled_truth: format!("body of {slug} in {source_id}"),
        frontmatter: frontmatter.as_object().cloned(),
        source_path: Some(format!("{slug}.md")),
        source_uri: Some(format!("file:///work/{source_id}/{slug}.md")),
        ..PageInput::default()
    };
    let options = PutPageOptions {
        source_id: Some(source_id.into()),
        ..PutPageOptions::default()
    };
    store.put_page(slug, &input, &options).unwrap()["id"]
        .as_u64()
        .unwrap()
}

fn twin_query(slug: &str, source_ids: Option<&[&str]>, hide_private: bool) -> PageTwinQuery {
    PageTwinQuery {
        slug: slug.into(),
        source_ids: source_ids.map(|ids| ids.iter().map(|s| s.to_string()).collect()),
        exclude_private: hide_private.then(twin_privacy_policy),
    }
}

fn twin_privacy_policy() -> PrivacyPolicy {
    PrivacyPolicy {
        honor_aliases: true,
        entity_privacy: true,
        ..Default::default()
    }
}

fn candidate_sources(store: &Store, query: &PageTwinQuery) -> Vec<String> {
    store
        .read_page_twin_candidates(query)
        .unwrap()
        .into_iter()
        .map(|row| row.source_id)
        .collect()
}

#[test]
fn page_twin_candidates_are_the_live_pages_of_a_slug_in_live_sources_by_source_id() {
    let dir = TempDir::new("search-pages-twin-candidates");
    let store = open(&dir);
    for id in ["notes", "old", "empty"] {
        source(&store, id);
    }
    store
        .upsert_source(&SourceInput {
            id: "synced".into(),
            local_path: Some("/work/synced".into()),
            ..SourceInput::default()
        })
        .unwrap();
    let default_id = twin_page(&store, "default", "people/alice", json!({}));
    let notes_id = twin_page(&store, "notes", "people/alice", json!({}));
    twin_page(&store, "old", "people/alice", json!({}));
    twin_page(&store, "synced", "people/alice", json!({}));
    twin_page(&store, "default", "people/ghost", json!({}));
    twin_page(&store, "notes", "people/ghost", json!({}));
    store
        .soft_delete_page("people/ghost", Some("default"))
        .unwrap();
    store.set_source_archived("old", true).unwrap();
    store
        .mark_source_synced("synced", &SourceSyncStampOptions::default())
        .unwrap();

    // Every live source, by source id; the archived `old` and the sources with no such page are left out.
    assert_eq!(
        candidate_sources(&store, &twin_query("people/alice", None, false)),
        ["default", "notes", "synced"]
    );
    assert_eq!(
        candidate_sources(
            &store,
            &twin_query("people/alice", Some(&["notes", "default", "old"]), false)
        ),
        ["default", "notes"]
    );
    assert!(candidate_sources(&store, &twin_query("people/alice", Some(&[]), false)).is_empty());
    assert!(candidate_sources(&store, &twin_query("people/missing", None, false)).is_empty());
    assert!(candidate_sources(&store, &twin_query("people/al\0ice", None, false)).is_empty());
    // A soft-deleted page is not a candidate; its live twin is.
    assert_eq!(
        candidate_sources(&store, &twin_query("people/ghost", None, false)),
        ["notes"]
    );

    let rows = store
        .read_page_twin_candidates(&twin_query("people/alice", None, false))
        .unwrap();
    assert_eq!(rows[0].id, default_id);
    assert_eq!(rows[1].id, notes_id);
    assert_eq!(rows[0].source_path.as_deref(), Some("people/alice.md"));
    assert_eq!(
        rows[0].source_uri.as_deref(),
        Some("file:///work/default/people/alice.md")
    );
    // Only the synced source carries a local path and a sync stamp.
    assert!(
        rows[0].local_path.is_none()
            && rows[0].last_sync_at.is_none()
            && rows[0].last_commit.is_none()
    );
    assert_eq!(rows[2].local_path.as_deref(), Some("/work/synced"));
    assert!(rows[2].last_sync_at.is_some());
    assert!(rows[2].updated_at.ends_with('Z'));
}

#[test]
fn page_twin_candidates_leave_out_private_pages_only_under_a_policy() {
    let dir = TempDir::new("search-pages-twin-private");
    let store = open(&dir);
    source(&store, "notes");
    twin_page(&store, "default", "people/hush", json!({}));
    twin_page(
        &store,
        "notes",
        "people/hush",
        json!({"visibility": "private"}),
    );

    assert_eq!(
        candidate_sources(&store, &twin_query("people/hush", None, false)),
        ["default", "notes"]
    );
    assert_eq!(
        candidate_sources(&store, &twin_query("people/hush", None, true)),
        ["default"]
    );
    assert_eq!(
        candidate_sources(&store, &twin_query("people/hush", Some(&["notes"]), true)),
        Vec::<String>::new()
    );
}

#[test]
fn page_twin_meta_answers_each_page_once_by_id_deleted_pages_included() {
    let dir = TempDir::new("search-pages-twin-meta");
    let store = open(&dir);
    source(&store, "notes");
    let a = twin_page(&store, "default", "people/alice", json!({}));
    let b = twin_page(&store, "notes", "people/alice", json!({}));
    let gone = twin_page(&store, "default", "people/ghost", json!({}));
    store
        .soft_delete_page("people/ghost", Some("default"))
        .unwrap();

    let ids = |wanted: &[i64]| -> Vec<u64> {
        store
            .read_page_twin_meta(wanted)
            .unwrap()
            .into_iter()
            .map(|row| row.id)
            .collect()
    };
    assert_eq!(
        ids(&[b as i64, a as i64, a as i64, gone as i64]),
        [a, b, gone]
    );
    assert!(ids(&[]).is_empty());
    assert!(ids(&[0, -4, 2_000_000_000]).is_empty());
    let rows = store.read_page_twin_meta(&[a as i64, b as i64]).unwrap();
    assert_eq!(rows[1].source_id, "notes");
    assert_eq!(
        rows[1].source_uri.as_deref(),
        Some("file:///work/notes/people/alice.md")
    );
}
