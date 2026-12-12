//! The page purge guard and the hash the engine member now supplies. The TypeScript `putPage` member sends the SQL
//! engines' content hash (`contentHash`) with every page, where the store used to compute its own. A brain written
//! before that holds its page tombstones under the store's hash, so the guard also refuses a page whose store-computed
//! hash is tombstoned. The same cases on the three engines are in test/engine-parity/edge-inputs.test.ts.
//!
//! The store's hash and the SQL engines' differ for text with a lone surrogate half (the addon turns it into U+FFFD
//! before the store sees it, and the SQL engines hash the lone half) and for tags in a different order (UTF-8 bytes
//! here, UTF-16 code units there). Here the hash the member supplies is any text that is not the store's hash.

mod common;

use common::{TempDir, open};
use gbrain_store::Store;
use gbrain_store::facts::purge_ledger::PURGED_CONTENT;
use gbrain_store::pages::{PageInput, PutPageOptions, content_hash};
use serde_json::{Value, json};

const SUPPLIED: &str = "5a11d0c0ffee5a11d0c0ffee5a11d0c0ffee5a11d0c0ffee5a11d0c0ffee5a11";

fn input(extra: Value) -> PageInput {
    let mut base = json!({ "type": "note", "title": "Purged", "compiled_truth": "body" });
    base.as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    serde_json::from_value(base).unwrap()
}

fn write(store: &Store, slug: &str, page: &PageInput) -> gbrain_store::Result<Value> {
    let options: PutPageOptions = serde_json::from_value(json!({})).unwrap();
    store.put_page(slug, page, &options)
}

/// Purges `slug` under the hash the store computed before the member supplied its own, then writes the same content
/// again with `supplied` as its hash. Returns the refusal's code, or `None` when the page was written.
fn rewrite_after_purge(name: &str, extra: Value, supplied: Option<&str>) -> Option<String> {
    let dir = TempDir::new(name);
    let store = open(&dir);
    let slug = "notes/purged";
    let old = content_hash(&input(extra.clone()));
    store
        .record_page_purge("default", &[old], slug, None)
        .unwrap();
    let mut again = input(extra);
    again.content_hash = supplied.map(str::to_owned);
    again.content_hash_from_engine = supplied.is_some();
    match write(&store, slug, &again) {
        Ok(_) => None,
        Err(e) => {
            assert!(e.message.starts_with("purged_content:"), "{}", e.message);
            Some(e.code.to_string())
        }
    }
}

#[test]
fn a_page_with_a_replacement_character_purged_under_the_store_hash_is_refused_with_the_supplied_hash()
 {
    // What a lone surrogate half became on the way into the store.
    let code = rewrite_after_purge(
        "legacy-hash-fffd",
        json!({ "compiled_truth": "lone half \u{fffd} here" }),
        Some(SUPPLIED),
    );
    assert_eq!(code.as_deref(), Some(PURGED_CONTENT));
}

#[test]
fn a_page_with_tags_in_byte_order_purged_under_the_store_hash_is_refused_with_the_supplied_hash() {
    let code = rewrite_after_purge(
        "legacy-hash-tags",
        json!({ "tags": ["\u{ff21}", "\u{1f600}"] }),
        Some(SUPPLIED),
    );
    assert_eq!(code.as_deref(), Some(PURGED_CONTENT));
}

#[test]
fn a_plain_page_purged_under_its_hash_is_refused_whether_the_hash_is_supplied_or_computed() {
    let plain = input(json!({}));
    assert_eq!(
        rewrite_after_purge(
            "legacy-hash-plain-supplied",
            json!({}),
            Some(&content_hash(&plain))
        )
        .as_deref(),
        Some(PURGED_CONTENT)
    );
    assert_eq!(
        rewrite_after_purge("legacy-hash-plain-none", json!({}), None).as_deref(),
        Some(PURGED_CONTENT)
    );
}

#[test]
fn a_page_whose_neither_hash_is_tombstoned_is_written() {
    let dir = TempDir::new("legacy-hash-clean");
    let store = open(&dir);
    store
        .record_page_purge("default", &["unrelated".to_string()], "notes/other", None)
        .unwrap();
    let mut page = input(json!({ "tags": ["\u{ff21}", "\u{1f600}"] }));
    page.content_hash = Some(SUPPLIED.to_string());
    page.content_hash_from_engine = true;
    assert!(write(&store, "notes/purged", &page).is_ok());
}

#[test]
fn the_supplied_hash_is_still_refused_when_it_is_the_one_tombstoned() {
    let dir = TempDir::new("legacy-hash-supplied");
    let store = open(&dir);
    store
        .record_page_purge("default", &[SUPPLIED.to_string()], "notes/purged", None)
        .unwrap();
    let mut page = input(json!({ "tags": ["\u{ff21}", "\u{1f600}"] }));
    page.content_hash = Some(SUPPLIED.to_string());
    assert_eq!(
        write(&store, "notes/purged", &page).unwrap_err().code,
        PURGED_CONTENT
    );
}

#[test]
fn the_legacy_hash_is_checked_in_the_source_the_page_is_written_to() {
    let dir = TempDir::new("legacy-hash-source");
    let store = open(&dir);
    let source: gbrain_store::sources::SourceInput =
        serde_json::from_value(json!({ "id": "other", "name": "other", "config": {} })).unwrap();
    store.upsert_source(&source).unwrap();
    let extra = json!({ "tags": ["\u{ff21}", "\u{1f600}"] });
    // Tombstoned in `other` only: a write to the default source is not refused.
    store
        .record_page_purge(
            "other",
            &[content_hash(&input(extra.clone()))],
            "notes/purged",
            None,
        )
        .unwrap();
    let mut page = input(extra);
    page.content_hash = Some(SUPPLIED.to_string());
    page.content_hash_from_engine = true;
    assert!(write(&store, "notes/purged", &page).is_ok());
    let options: PutPageOptions = serde_json::from_value(json!({ "sourceId": "other" })).unwrap();
    assert_eq!(
        store
            .put_page("notes/purged", &page, &options)
            .unwrap_err()
            .code,
        PURGED_CONTENT
    );
}

#[test]
fn a_page_with_its_own_hash_is_not_refused_for_the_store_hash_of_a_page_without_the_tags() {
    // The importer hashes the page with its tags, then writes the page without them (the tags are added after), so the
    // store's hash over that write is the hash of the same page with no tags. Purging a page that really had no tags
    // must not refuse this different page, whose hash the caller chose.
    let dir = TempDir::new("legacy-hash-own-hash");
    let store = open(&dir);
    let untagged = input(json!({}));
    store
        .record_page_purge("default", &[content_hash(&untagged)], "notes/purged", None)
        .unwrap();
    let mut tagged_write = input(json!({}));
    tagged_write.content_hash = Some(SUPPLIED.to_string());
    assert!(write(&store, "notes/purged", &tagged_write).is_ok());
}

#[test]
fn a_page_purged_with_a_negative_zero_in_its_frontmatter_is_refused_when_the_engine_normalized_it()
{
    // The engine member turns -0 into 0 (as JSON does on the SQL engines) and lists where the -0 was, so the store can
    // still hash the page the way it did before and find a purge recorded then.
    let dir = TempDir::new("legacy-hash-negative-zero");
    let store = open(&dir);
    let before = input(json!({ "frontmatter": { "zero": -0.0, "list": [1, -0.0] } }));
    store
        .record_page_purge("default", &[content_hash(&before)], "notes/purged", None)
        .unwrap();
    let mut again = input(json!({
        "frontmatter": { "zero": 0, "list": [1, 0] },
        "negative_zero_paths": [["zero"], ["list", 1]],
    }));
    again.content_hash = Some(SUPPLIED.to_string());
    again.content_hash_from_engine = true;
    assert_eq!(
        write(&store, "notes/purged", &again).unwrap_err().code,
        PURGED_CONTENT
    );
}
