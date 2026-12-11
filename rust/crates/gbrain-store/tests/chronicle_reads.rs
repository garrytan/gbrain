//! `readChronicleBackfillBatch` (`src/core/engine-sql/chronicle-reads.ts`) skips what the SQL skips beyond retired
//! pages: a quarantined page, a page awaiting rederive (`needs_rederive`), and a page of an archived source. The
//! batch's own unit tests live in `src/chronicle_reads.rs`; this case needs the rederive markers and the sources, which
//! another planned crate owns, so it runs here against the public store API.

mod common;

use common::{TempDir, open};
use gbrain_store::Store;
use gbrain_store::chronicle_reads::ChronicleBackfillBatchQuery;
use gbrain_store::generations::needs_rederive::MarkRederiveArgs;
use gbrain_store::pages::{PageInput, PutPageOptions};
use gbrain_store::sources::SourceInput;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

fn de<T: DeserializeOwned>(v: Value) -> T {
    serde_json::from_value(v).unwrap()
}

fn put(store: &Store, slug: &str, page: Value, options: &PutPageOptions) -> i64 {
    let input: PageInput = de(page);
    store.put_page(slug, &input, options).unwrap()["id"]
        .as_i64()
        .unwrap()
}

fn meeting(slug: &str) -> Value {
    json!({ "type": "meeting", "title": slug, "compiled_truth": "body" })
}

fn batch(store: &Store, extra: Value) -> Vec<Value> {
    let mut q = json!({
        "types": ["meeting"], "slugPatterns": ["cal/%"], "extractorVersion": 2, "afterId": 0,
        "pageBatch": 500, "maxAttempts": 5,
    });
    for (k, v) in extra.as_object().unwrap() {
        q[k] = v.clone();
    }
    let q: ChronicleBackfillBatchQuery = de(q);
    match store.read_chronicle_backfill_batch(&q).unwrap() {
        Value::Array(rows) => rows,
        other => panic!("not an array: {other}"),
    }
}

fn slugs(rows: &[Value]) -> Vec<&str> {
    rows.iter().map(|r| r["slug"].as_str().unwrap()).collect()
}

/// The batch skips what the SQL skips beyond retired pages: a quarantined page, a page awaiting rederive, and a
/// page of an archived source.
#[test]
fn the_batch_skips_quarantined_rederive_and_archived_pages() {
    let dir = TempDir::new("chronicle-reads-exclusions");
    let store = open(&dir);
    let default = PutPageOptions::default();
    put(&store, "meetings/kept", meeting("meetings/kept"), &default);
    put(
        &store,
        "meetings/quarantined",
        json!({ "type": "meeting", "title": "q", "compiled_truth": "body", "frontmatter": { "quarantine": null } }),
        &default,
    );
    let marked = put(
        &store,
        "meetings/rederive",
        meeting("meetings/rederive"),
        &default,
    );
    let args: MarkRederiveArgs = de(json!({
        "table": "pages", "ids": [marked.to_string()], "sourceId": "default", "requestId": null,
        "reason": "test", "hiddenNow": [],
    }));
    store.mark_needs_rederive(&args).unwrap();
    let side: SourceInput = de(json!({ "id": "side", "config": {} }));
    store.upsert_source(&side).unwrap();
    let on_side = PutPageOptions {
        source_id: Some("side".into()),
        ..PutPageOptions::default()
    };
    put(&store, "meetings/archived", meeting("a"), &on_side);
    assert_eq!(
        slugs(&batch(&store, json!({}))),
        ["meetings/kept", "meetings/archived"]
    );
    store.archive_source("side", 24).unwrap();
    assert_eq!(slugs(&batch(&store, json!({}))), ["meetings/kept"]);
    assert!(batch(&store, json!({ "sourceId": "side" })).is_empty());
}
