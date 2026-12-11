//! Writes and reads by a slug with capitals beside a page stored under that exact spelling (a
//! seed or a brain swapped from PGLite/Postgres keeps it). Each method matches what the SQL
//! engines do: the methods whose SQL compares `slug = $1` as sent (addTag, removeTag,
//! pruneFrontmatterTags, createVersion, deleteChunks, the derived-link origin read) match the
//! slug verbatim and never fall back to the normal form; upsertChunks, whose SQL runs
//! `validateSlug`, writes the normal form unless the caller's stored-slug scope (`exactSlug`)
//! names that exact spelling.

mod common;

use common::{TempDir, open};
use gbrain_store::Store;
use gbrain_store::chunks::{ChunkInput, GetChunksOptions, UpsertChunksOptions};
use gbrain_store::error::*;
use gbrain_store::link_queries::DerivedItem;
use gbrain_store::pages::{PageInput, PutPageOptions, ReadScope, TagsQuery, VersionsOptions};
use serde_json::{Value, json};

fn input(slug: &str) -> PageInput {
    serde_json::from_value(
        json!({"type": "note", "title": slug, "compiled_truth": format!("{slug} body")}),
    )
    .unwrap()
}

/// Writes `slug` exactly as sent (`exact_slug`, the seed's spelling) or in its normal form.
fn put(store: &Store, slug: &str, exact: bool) -> Value {
    let options: PutPageOptions =
        serde_json::from_value(json!({"index": false, "exactSlug": exact})).unwrap();
    store.put_page(slug, &input(slug), &options).unwrap()
}

fn chunk(text: &str) -> ChunkInput {
    serde_json::from_value(
        json!({"chunk_index": 0, "chunk_text": text, "chunk_source": "compiled_truth"}),
    )
    .unwrap()
}

fn upsert(store: &Store, slug: &str, text: &str, exact: bool) -> gbrain_store::Result<()> {
    let options: UpsertChunksOptions = serde_json::from_value(json!({"exactSlug": exact})).unwrap();
    store.upsert_chunks(slug, &[chunk(text)], &options)
}

/// The chunk texts stored on the page held under exactly `slug`.
fn chunk_texts(store: &Store, slug: &str) -> Vec<String> {
    let options = GetChunksOptions {
        include_unsealed: true,
        ..GetChunksOptions::default()
    };
    store
        .get_chunks_with(slug, &options)
        .unwrap()
        .iter()
        .map(|c| c["chunk_text"].as_str().unwrap().to_string())
        .collect()
}

/// The tags of the page held under exactly `slug`: a tag read matches the slug as sent.
fn tags(store: &Store, slug: &str) -> Vec<String> {
    store.get_tags(slug, &ReadScope::default()).unwrap()
}

fn origin(store: &Store, slug: &str, revision: &str) -> DerivedItem {
    let incarnation = store
        .get_source_by_id("default")
        .unwrap()
        .unwrap()
        .incarnation;
    serde_json::from_value(json!({
        "origin": {"slug": slug, "sourceId": "default", "expectedRevision": revision, "sourceIncarnation": incarnation},
        "producers": ["markdown"],
        "rows": [],
    }))
    .unwrap()
}

fn revision(page: &Value) -> String {
    page["knowledge_revision"].as_str().unwrap().to_string()
}

const LOWER: &str = "notes/lower-only";
const CAPITAL_OF_LOWER: &str = "Notes/Lower-Only";

#[test]
fn add_tag_by_a_capital_spelling_no_page_holds_is_not_found_and_tags_nothing() {
    let dir = TempDir::new("stored-slug-add-tag");
    let store = open(&dir);
    put(&store, LOWER, false);
    let err = store
        .add_tag(CAPITAL_OF_LOWER, "t", None)
        .expect_err("SQL's addTag throws not-found: no page is stored as Notes/Lower-Only");
    assert_eq!(err.code, PAGE_NOT_FOUND);
    assert_eq!(
        err.message,
        "addTag failed: page \"Notes/Lower-Only\" (source=default) not found"
    );
    assert!(
        tags(&store, LOWER).is_empty(),
        "the lowercase page gets no tag"
    );
}

#[test]
fn remove_tag_and_prune_by_a_capital_spelling_no_page_holds_change_nothing() {
    let dir = TempDir::new("stored-slug-remove-tag");
    let store = open(&dir);
    put(&store, LOWER, false);
    store.add_tag(LOWER, "manual", None).unwrap();
    store.add_tag_claimed(LOWER, "fm", None, true).unwrap();
    store.remove_tag(CAPITAL_OF_LOWER, "manual", None).unwrap();
    store
        .prune_frontmatter_tags(CAPITAL_OF_LOWER, &[], None)
        .unwrap();
    assert_eq!(
        tags(&store, LOWER),
        vec!["fm".to_string(), "manual".to_string()],
        "SQL's removeTag and pruneFrontmatterTags match the slug as sent and delete nothing"
    );
}

#[test]
fn create_version_by_a_capital_spelling_no_page_holds_is_not_found() {
    let dir = TempDir::new("stored-slug-create-version");
    let store = open(&dir);
    put(&store, LOWER, false);
    let err = store
        .create_version(CAPITAL_OF_LOWER, None)
        .expect_err("SQL's createVersion finds no page stored as Notes/Lower-Only");
    assert_eq!(err.code, PAGE_NOT_FOUND);
}

#[test]
fn delete_chunks_by_a_capital_spelling_no_page_holds_keeps_the_lowercase_chunks() {
    let dir = TempDir::new("stored-slug-delete-chunks");
    let store = open(&dir);
    put(&store, LOWER, false);
    upsert(&store, LOWER, "kept", false).unwrap();
    store.delete_chunks(CAPITAL_OF_LOWER, None).unwrap();
    assert_eq!(chunk_texts(&store, LOWER), vec!["kept".to_string()]);
}

#[test]
fn tags_and_versions_by_the_stored_capital_spelling_change_that_row() {
    let dir = TempDir::new("stored-slug-held-row");
    let store = open(&dir);
    put(&store, "Notes/Cap", true);
    put(&store, "notes/cap", false);
    store.add_tag("Notes/Cap", "held", None).unwrap();
    store.create_version("Notes/Cap", None).unwrap();
    store
        .upsert_chunks(
            "Notes/Cap",
            &[chunk("held")],
            &serde_json::from_value(json!({"exactSlug": true})).unwrap(),
        )
        .unwrap();
    store.delete_chunks("Notes/Cap", None).unwrap();
    assert_eq!(tags(&store, "Notes/Cap"), vec!["held".to_string()]);
    assert!(
        tags(&store, "notes/cap").is_empty(),
        "the normal-form twin is untouched"
    );
    assert!(chunk_texts(&store, "Notes/Cap").is_empty());
}

#[test]
fn tag_and_version_reads_match_the_slug_as_sent_with_no_scope() {
    // SQL's getTags and getVersions compare `slug = $1` as sent: a capital spelling reads the row
    // stored under it, never its lowercase twin, and a capital spelling no page holds reads nothing.
    let dir = TempDir::new("stored-slug-tag-version-reads");
    let store = open(&dir);
    put(&store, "Notes/Cap", true);
    put(&store, "notes/cap", false);
    put(&store, LOWER, false);
    store.add_tag("Notes/Cap", "held", None).unwrap();
    store.add_tag("notes/cap", "twin", None).unwrap();
    store.add_tag(LOWER, "lower", None).unwrap();
    store.create_version("Notes/Cap", None).unwrap();
    let query = TagsQuery::default();
    assert_eq!(
        store.get_tags_query("Notes/Cap", &query).unwrap(),
        vec!["held".to_string()]
    );
    assert_eq!(
        store.get_tags_query("notes/cap", &query).unwrap(),
        vec!["twin".to_string()]
    );
    assert!(
        store
            .get_tags_query(CAPITAL_OF_LOWER, &query)
            .unwrap()
            .is_empty()
    );
    let titles = |slug: &str| -> Vec<String> {
        store
            .get_versions(slug, &VersionsOptions::default())
            .unwrap()
            .iter()
            .map(|v| v["title"].as_str().unwrap().to_string())
            .collect()
    };
    assert_eq!(titles("Notes/Cap"), vec!["Notes/Cap".to_string()]);
    assert!(titles("notes/cap").is_empty(), "the twin has no version");
    store.create_version(LOWER, None).unwrap();
    assert!(titles(CAPITAL_OF_LOWER).is_empty());
}

#[test]
fn upsert_chunks_without_the_stored_slug_scope_writes_the_normal_form() {
    let dir = TempDir::new("stored-slug-upsert-chunks");
    let store = open(&dir);
    put(&store, "Notes/Cap", true);
    put(&store, "notes/cap", false);
    // SQL's upsertChunks runs validateSlug: with no stored-slug scope it writes notes/cap.
    upsert(&store, "Notes/Cap", "unscoped", false).unwrap();
    assert_eq!(
        chunk_texts(&store, "notes/cap"),
        vec!["unscoped".to_string()]
    );
    assert!(chunk_texts(&store, "Notes/Cap").is_empty());
    // Under the scope (`exactSlug`) it keeps the exact spelling and writes the row stored under it.
    upsert(&store, "Notes/Cap", "scoped", true).unwrap();
    assert_eq!(chunk_texts(&store, "Notes/Cap"), vec!["scoped".to_string()]);
    assert_eq!(
        chunk_texts(&store, "notes/cap"),
        vec!["unscoped".to_string()]
    );
}

#[test]
fn upsert_chunks_without_the_scope_never_writes_a_capital_only_row() {
    let dir = TempDir::new("stored-slug-upsert-capital-only");
    let store = open(&dir);
    put(&store, "Notes/Only-Cap", true);
    let err = upsert(&store, "Notes/Only-Cap", "x", false)
        .expect_err("unscoped SQL normalizes to notes/only-cap, which no page holds");
    assert_eq!(err.code, PAGE_NOT_FOUND);
    assert!(chunk_texts(&store, "Notes/Only-Cap").is_empty());
}

#[test]
fn a_derived_link_origin_is_read_by_its_slug_as_sent() {
    let dir = TempDir::new("stored-slug-publish");
    let store = open(&dir);
    let lower = put(&store, LOWER, false);
    let held = put(&store, "Notes/Cap", true);
    // SQL's replaceDerivedLinks reads the origin with `p.slug = $1` as sent: no page is stored as
    // Notes/Lower-Only, so the revision check sees none.
    let err = store
        .replace_derived_links(&[origin(&store, CAPITAL_OF_LOWER, &revision(&lower))])
        .expect_err("the lowercase page is not the origin Notes/Lower-Only");
    assert_eq!(err.code, REVISION_CONFLICT);
    // The row held under the exact spelling is that origin.
    store
        .replace_derived_links(&[origin(&store, "Notes/Cap", &revision(&held))])
        .unwrap();
}

#[test]
fn a_held_capital_page_key_is_not_a_stored_slug_scope_for_a_put() {
    use gbrain_store::transactions::PageKeyHint;
    let dir = TempDir::new("stored-slug-held-key");
    let store = open(&dir);
    put(&store, "Notes/Cap", true);
    let tx = store.begin_transaction(false).unwrap();
    let key = |slug: &str| PageKeyHint {
        source_id: "default".into(),
        slug: slug.into(),
        incarnation: None,
    };
    tx.hold_page_keys(&[key("Notes/Cap"), key("Notes/None")], false)
        .unwrap();
    // A put with no `exactSlug` stores the normal form, as validateSlug does with no scope set, whatever page keys
    // the transaction holds: a lock is not a claim, so locking a capital key first never creates or moves a capital row.
    let unscoped = |slug: &str| {
        let options: PutPageOptions = serde_json::from_value(json!({"index": false})).unwrap();
        tx.put_page(slug, &input(slug), &options).unwrap()["slug"]
            .as_str()
            .unwrap()
            .to_string()
    };
    assert_eq!(unscoped("Notes/Cap"), "notes/cap", "locked existing key");
    assert_eq!(unscoped("Notes/None"), "notes/none", "locked new key");
    tx.rollback_transaction().unwrap();
}
