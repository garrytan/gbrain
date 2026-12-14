//! `searchKeywordPages` with `readable` and a slug handle: a chunk of a page the query's slug handle names takes the handle
//! score `(1 + rank) * factor` over the readable text (`buildKeywordReadableScoreStatement`, search/keyword-statement.ts),
//! so a page named by its handle keeps its direct-match score when its text is redacted for a remote caller.

mod common;

use common::TempDir;
use gbrain_store::chunks::{ChunkInput, UpsertChunksOptions};
use gbrain_store::keyword::KeywordOptions;
use gbrain_store::pages::{PageInput, PutPageOptions, ReadScope};
use gbrain_store::redb_kv::RedbKv;
use gbrain_store::{OpenOptions, Store, SystemEnv};
use serde_json::{Value, json};
use std::sync::Arc;

fn write(store: &Store, slug: &str, body: &str) -> u64 {
    let input: PageInput = serde_json::from_value(json!({
        "type": "note", "title": slug, "compiled_truth": body, "frontmatter": {},
    }))
    .unwrap();
    let options: PutPageOptions = serde_json::from_value(json!({"index": false})).unwrap();
    store.put_page(slug, &input, &options).unwrap();
    let chunk: ChunkInput = serde_json::from_value(json!({
        "chunk_index": 0, "chunk_text": body, "chunk_source": "compiled_truth",
    }))
    .unwrap();
    let options = UpsertChunksOptions {
        seal: true,
        ..UpsertChunksOptions::default()
    };
    store.upsert_chunks(slug, &[chunk], &options).unwrap();
    store.get_chunks(slug, &ReadScope::default()).unwrap()[0]["id"]
        .as_u64()
        .unwrap()
}

/// The score of each chunk (named first, then the plain match) over `texts`, under `query` with `handles`.
fn scores(store: &Store, query: &str, handles: &[&str], ids: [u64; 2], texts: [&str; 2], boosts: Value) -> [f64; 2] {
    let options: KeywordOptions = serde_json::from_value(json!({
        "readable": { "chunkIds": ids, "texts": texts },
        "handles": handles,
        "boosts": boosts,
    }))
    .unwrap();
    let rows = store.search_keyword_pages(query, &options).unwrap();
    let score = |id: u64| {
        rows.iter()
            .find(|r| r["chunk_id"].as_u64() == Some(id))
            .unwrap()["score"]
            .as_f64()
            .unwrap()
    };
    [score(ids[0]), score(ids[1])]
}

#[test]
fn a_page_a_slug_handle_names_scores_one_plus_its_rank_over_the_readable_text() {
    let dir = TempDir::new("keyword-readable-handles");
    let kv = Arc::new(RedbKv::open_path(&dir.path().join("records.redb")).unwrap());
    let store = Store::open_kv(kv, Arc::new(SystemEnv), OpenOptions::default()).unwrap();
    let named = write(&store, "people/zorblat-example", "public profile text");
    let mention = write(&store, "notes/zorblat-mention", "zorblat-example here");
    let ids = [named, mention];
    let texts = ["public profile text", "zorblat-example here"];
    let query = "zorblat-example";

    // The handle arm: the named page's text holds no match, so it scores (1 + 0) * 1, never 0; the plain match stays a text score below 1.
    let with = scores(&store, query, &[query], ids, texts, json!([]));
    assert_eq!(with[0], 1.0);
    assert!(with[1] > 0.0 && with[1] < 1.0, "{with:?}");

    // Without the query's handles a chunk is scored by its text match alone (the chunk statements have no handle arm).
    let without = scores(&store, query, &[], ids, texts, json!([]));
    assert!(without[0] < 0.001, "{without:?}");
    assert_eq!(without[1], with[1]);

    // The score keeps the factor: a boost of 1.5 on `people/` gives (1 + 0) * 1.5.
    let boosted = scores(&store, query, &[query], ids, texts, json!([["people/", 1.5]]));
    assert_eq!(boosted[0], 1.5);

    // A handle page whose readable text matches adds its rank to the 1, ahead of the same text on a page no handle names.
    let matching = scores(&store, query, &[query], ids, ["zorblat-example here", "zorblat-example here"], json!([]));
    assert!(matching[0] > 1.0 && matching[0] > matching[1], "{matching:?}");
    assert_eq!(matching[0], 1.0 + matching[1]);
}
