//! The duplicate-import check's reads: `listImportOriginDirs`, `sampleImportedDirSlugs` and
//! `sampleDefaultHashTwinSlugs`, matched to the statements the SQL engines run
//! (`src/core/engine-sql/sources.ts`).

mod common;

use common::{TempDir, open};
use gbrain_store::Store;
use gbrain_store::import_members::PageOriginRefresh;
use gbrain_store::pages::{PageInput, PutPageOptions};
use gbrain_store::sources::{SourceInput, SourceSyncStampOptions};
use serde_json::json;

fn source(store: &Store, id: &str, local_path: Option<&str>) {
    let input: SourceInput = serde_json::from_value(json!({
        "id": id, "name": id, "local_path": local_path, "config": {},
    }))
    .unwrap();
    store.upsert_source(&input).unwrap();
}

/// A page with `body` as its text, written to `source_id`, with `uri` as its recorded origin when given.
fn page(store: &Store, source_id: &str, slug: &str, body: &str, uri: Option<&str>) {
    let input: PageInput =
        serde_json::from_value(json!({"type": "note", "title": slug, "compiled_truth": body}))
            .unwrap();
    let options: PutPageOptions = serde_json::from_value(json!({"sourceId": source_id})).unwrap();
    store.put_page(slug, &input, &options).unwrap();
    if let Some(uri) = uri {
        let refresh = PageOriginRefresh {
            source_id: source_id.to_string(),
            source_path: format!("{slug}.md"),
            source_uri: Some(uri.to_string()),
        };
        store.refresh_page_origin(slug, &refresh).unwrap();
    }
}

fn dirs(store: &Store, exclude: &str) -> Vec<(String, String, Option<String>)> {
    store
        .list_import_origin_dirs(exclude)
        .unwrap()
        .into_iter()
        .map(|r| (r.source_id, r.dir_uri, r.local_path))
        .collect()
}

fn sample(rows: Vec<gbrain_store::sources::SlugSampleRow>) -> (Vec<u64>, Vec<String>) {
    (
        rows.iter().map(|r| r.total).collect(),
        rows.into_iter().map(|r| r.slug).collect(),
    )
}

#[test]
fn an_empty_brain_has_no_origin_directories_and_no_samples() {
    let dir = TempDir::new("dup-empty");
    let store = open(&dir);
    assert!(dirs(&store, "fresh").is_empty());
    assert!(
        store
            .sample_imported_dir_slugs("old", &["file:///x".to_string()])
            .unwrap()
            .is_empty()
    );
    assert!(
        store
            .sample_default_hash_twin_slugs("fresh")
            .unwrap()
            .is_empty()
    );
}

#[test]
fn origin_directories_come_from_live_file_pages_of_live_sources_other_than_the_excluded_one() {
    let dir = TempDir::new("dup-dirs");
    let store = open(&dir);
    source(&store, "old", Some("/w/old"));
    source(&store, "fresh", Some("/w/fresh"));
    source(&store, "retired", None);
    page(&store, "old", "n/b", "b", Some("file:///w/notes/b.md"));
    page(&store, "old", "n/a", "a", Some("file:///w/notes/a.md"));
    page(
        &store,
        "old",
        "n/sub",
        "s",
        Some("file:///w/notes/sub/s.md"),
    );
    page(&store, "old", "n/win", "w", Some("file:///w/notes\\win.md"));
    page(
        &store,
        "old",
        "n/trail",
        "t",
        Some("file:///w/notes/trail/"),
    );
    page(&store, "old", "n/bare", "x", Some("file://bare"));
    page(
        &store,
        "old",
        "n/web",
        "h",
        Some("https://example.com/h.md"),
    );
    page(&store, "old", "n/none", "n", None);
    page(&store, "old", "n/gone", "g", Some("file:///w/gone/g.md"));
    store.soft_delete_page("n/gone", Some("old")).unwrap();
    page(
        &store,
        "retired",
        "r/a",
        "r",
        Some("file:///w/retired/r.md"),
    );
    assert!(store.set_source_archived("retired", true).unwrap());
    page(&store, "fresh", "f/a", "f", Some("file:///w/fresh/f.md"));
    page(
        &store,
        "default",
        "d/a",
        "d",
        Some("file:///w/default/d.md"),
    );
    let want = |source: &str, dir_uri: &str, path: Option<&str>| {
        (
            source.to_string(),
            dir_uri.to_string(),
            path.map(str::to_string),
        )
    };
    assert_eq!(
        dirs(&store, "fresh"),
        vec![
            want("default", "file:///w/default", None),
            // `file://bare`: the last separator is the second slash of the scheme, so `bare` is stripped as a file part.
            want("old", "file:/", Some("/w/old")),
            want("old", "file:///w/notes", Some("/w/old")),
            want("old", "file:///w/notes/sub", Some("/w/old")),
            want("old", "file:///w/notes/trail/", Some("/w/old")),
        ]
    );
    // The excluded source's own pages never come back; an unknown source excludes nothing.
    assert_eq!(dirs(&store, "old").len(), 2);
    assert_eq!(dirs(&store, "no-such").len(), 6);
}

#[test]
fn a_sample_holds_five_slugs_in_byte_order_and_the_full_count() {
    let dir = TempDir::new("dup-sample");
    let store = open(&dir);
    source(&store, "old", None);
    for slug in ["n/g", "n/c", "n/a", "n/f", "n/b", "n/e", "n/d"] {
        page(
            &store,
            "old",
            slug,
            slug,
            Some(&format!("file:///w/notes/{}.md", &slug[2..])),
        );
    }
    page(
        &store,
        "old",
        "n/gone",
        "x",
        Some("file:///w/notes/gone.md"),
    );
    store.soft_delete_page("n/gone", Some("old")).unwrap();
    page(
        &store,
        "old",
        "n/elsewhere",
        "y",
        Some("file:///w/other/y.md"),
    );
    let wanted = vec!["file:///w/notes".to_string()];
    assert_eq!(
        sample(store.sample_imported_dir_slugs("old", &wanted).unwrap()),
        (
            vec![7; 5],
            ["n/a", "n/b", "n/c", "n/d", "n/e"]
                .map(String::from)
                .to_vec()
        )
    );
    // Several directories pool into one sample; a directory nobody holds adds nothing.
    let both = vec![
        "file:///w/other".to_string(),
        "file:///w/notes".to_string(),
        "file:///w/empty".to_string(),
    ];
    assert_eq!(
        sample(store.sample_imported_dir_slugs("old", &both).unwrap()).0,
        vec![8; 5]
    );
    assert!(
        store
            .sample_imported_dir_slugs("old", &["file:///w/empty".to_string()])
            .unwrap()
            .is_empty()
    );
    assert!(
        store
            .sample_imported_dir_slugs("other-source", &wanted)
            .unwrap()
            .is_empty()
    );
}

#[test]
fn default_twins_need_an_unsynced_default_a_missing_origin_and_the_same_hash() {
    let dir = TempDir::new("dup-twins");
    let store = open(&dir);
    source(&store, "fresh", Some("/w/fresh"));
    for slug in ["p/f", "p/b", "p/d", "p/a", "p/e", "p/c"] {
        page(&store, "default", slug, slug, None);
        page(&store, "fresh", slug, slug, None);
    }
    // Same slug, different text; same text, different slug; a default page with an origin; a deleted twin.
    page(&store, "default", "q/changed", "one", None);
    page(&store, "fresh", "q/changed", "two", None);
    page(&store, "default", "q/other", "same", None);
    page(&store, "fresh", "q/moved", "same", None);
    page(
        &store,
        "default",
        "q/origin",
        "o",
        Some("file:///w/default/o.md"),
    );
    page(&store, "fresh", "q/origin", "o", None);
    page(&store, "default", "q/dead", "d", None);
    page(&store, "fresh", "q/dead", "d", None);
    store.soft_delete_page("q/dead", Some("fresh")).unwrap();
    assert_eq!(
        sample(store.sample_default_hash_twin_slugs("fresh").unwrap()),
        (
            vec![6; 5],
            ["p/a", "p/b", "p/c", "p/d", "p/e"]
                .map(String::from)
                .to_vec()
        )
    );
    // A deleted default page is no twin either.
    store.soft_delete_page("p/a", Some("default")).unwrap();
    assert_eq!(
        sample(store.sample_default_hash_twin_slugs("fresh").unwrap()).0,
        vec![5; 5]
    );
    // Once `default` has synced (a stamp, or a git commit) it is a real source: no twins.
    assert!(
        store
            .mark_source_synced("default", &SourceSyncStampOptions::default())
            .unwrap()
    );
    assert!(
        store
            .sample_default_hash_twin_slugs("fresh")
            .unwrap()
            .is_empty()
    );
}

#[test]
fn a_default_source_that_is_archived_or_has_a_commit_has_no_twins() {
    let dir = TempDir::new("dup-twins-gates");
    let store = open(&dir);
    source(&store, "fresh", None);
    page(&store, "default", "p/a", "a", None);
    page(&store, "fresh", "p/a", "a", None);
    assert_eq!(
        store.sample_default_hash_twin_slugs("fresh").unwrap().len(),
        1
    );
    assert!(store.set_source_archived("default", true).unwrap());
    assert!(
        store
            .sample_default_hash_twin_slugs("fresh")
            .unwrap()
            .is_empty()
    );
    assert!(store.set_source_archived("default", false).unwrap());
    assert_eq!(
        store.sample_default_hash_twin_slugs("fresh").unwrap().len(),
        1
    );
    store
        .advance_source_commit("default", "abc123", None)
        .unwrap();
    assert!(
        store
            .sample_default_hash_twin_slugs("fresh")
            .unwrap()
            .is_empty()
    );
}
