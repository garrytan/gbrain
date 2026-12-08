//! A hard page delete removes every chronicle ledger row of the page. On Postgres the foreign key on `page_id` cascades, so
//! a row under another source id (the row's own `source_id` only has to name a stored source) goes with the page too.

mod common;

use common::{TempDir, open};
use gbrain_store::Store;
use gbrain_store::chronicle_ledger::ChronicleRowInput;
use gbrain_store::chronicle_state::ChronicleRowKey;
use gbrain_store::pages::PageInput;
use gbrain_store::sources::SourceInput;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

fn de<T: DeserializeOwned>(v: Value) -> T {
    serde_json::from_value(v).unwrap()
}

fn page(store: &Store, slug: &str) -> i64 {
    let input: PageInput = de(
        json!({ "type": "meeting", "title": slug, "compiled_truth": "body", "content_hash": "h" }),
    );
    store.put_page(slug, &input, &Default::default()).unwrap()["id"]
        .as_i64()
        .unwrap()
}

fn put_row(store: &Store, source: &str, page: i64) {
    let row: ChronicleRowInput = de(json!({
        "sourceId": source, "pageId": page, "contentHash": "h", "extractorVersion": 2, "slug": "p",
        "state": "pending", "reason": null, "trigger": "auto", "nextAttemptAt": null,
    }));
    assert!(store.upsert_chronicle_row(&row).unwrap());
}

fn has_row(store: &Store, source: &str, page: i64) -> bool {
    let key: ChronicleRowKey = de(
        json!({ "sourceId": source, "pageId": page, "contentHash": "h", "extractorVersion": 2 }),
    );
    store.read_chronicle_row(&key).unwrap().is_some()
}

#[test]
fn a_hard_page_delete_removes_the_pages_ledger_rows_under_every_source() {
    let dir = TempDir::new("chronicle-page-delete");
    let store = open(&dir);
    store
        .upsert_source(&SourceInput {
            id: "other".into(),
            ..SourceInput::default()
        })
        .unwrap();
    let doomed = page(&store, "doomed");
    let kept = page(&store, "kept");
    for (source, page) in [
        ("default", doomed),
        ("other", doomed),
        ("default", kept),
        ("other", kept),
    ] {
        put_row(&store, source, page);
    }

    store.delete_page("doomed", None).unwrap();

    assert!(
        !has_row(&store, "default", doomed),
        "the row under the page's own source goes"
    );
    assert!(
        !has_row(&store, "other", doomed),
        "the row under another source goes with the page"
    );
    assert!(
        has_row(&store, "default", kept),
        "another page keeps its rows"
    );
    assert!(
        has_row(&store, "other", kept),
        "another page keeps its rows"
    );
}
