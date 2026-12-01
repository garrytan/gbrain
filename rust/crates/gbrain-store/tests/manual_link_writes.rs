//! Managed link edits that insert rows (`manualLinkStore().insertTransitions` / `insertFenceLinks`,
//! link_queries/manual_links.rs). Postgres refuses a bad row's kind, date or endpoint with the
//! table's CHECK and foreign-key constraints and writes none of the statement's rows; so does
//! the store.

mod common;

use common::{TempDir, open};
use gbrain_store::link_queries::{ManualLinkRead, ManualLinkWrite};
use gbrain_store::pages::{PageInput, PutPageOptions};
use gbrain_store::{Store, StoreError};
use serde_json::{Value, json};

fn page(store: &Store, slug: &str) -> u64 {
    let input: PageInput = serde_json::from_value(json!({
        "type": "person", "title": slug, "compiled_truth": format!("{slug} body"),
    }))
    .unwrap();
    let options: PutPageOptions =
        serde_json::from_value(json!({"sourceId": "default", "index": false})).unwrap();
    store.put_page(slug, &input, &options).unwrap()["id"]
        .as_u64()
        .unwrap()
}

fn write(store: &Store, what: Value) -> Result<Value, StoreError> {
    store.manual_link_write(&serde_json::from_value::<ManualLinkWrite>(what).unwrap())
}

fn read(store: &Store, what: Value) -> Value {
    store
        .manual_link_rows(&serde_json::from_value::<ManualLinkRead>(what).unwrap())
        .unwrap()
}

fn transition(to: u64, kind: &str, on: &str) -> Value {
    json!({"to_page_id": to, "link_type": "works_at", "link_source": null, "kind": kind, "occurred_on": on})
}

fn insert_transitions(store: &Store, page_id: u64, rows: Vec<Value>) -> Result<Value, StoreError> {
    write(
        store,
        json!({"kind": "insert_transitions", "sourceId": "default", "pageId": page_id, "rows": rows}),
    )
}

fn statements(store: &Store, page_id: u64) -> Value {
    read(
        store,
        json!({"kind": "fence_transitions", "pageId": page_id}),
    )
}

fn fence_row(to: u64) -> Value {
    json!({"to_page_id": to, "link_type": "works_at", "context": "c", "link_source": "markdown"})
}

fn insert_fence_links(store: &Store, page_id: u64, rows: Vec<Value>) -> Result<Value, StoreError> {
    write(
        store,
        json!({"kind": "insert_fence_links", "pageId": page_id, "originField": "links_fence", "rows": rows}),
    )
}

#[test]
fn a_transition_batch_with_a_bad_row_writes_no_row() {
    let dir = TempDir::new("manual-transitions");
    let store = open(&dir);
    let from = page(&store, "people/ada");
    let to = page(&store, "companies/acme");

    let good = transition(to, "start", "2020-01-02");
    let cases = [
        (
            "kind",
            transition(to, "begin", "2020-01-03"),
            "kind must be one of",
        ),
        (
            "date",
            transition(to, "end", "2020-13-45"),
            "invalid input syntax for type date",
        ),
        (
            "to page",
            transition(to + 1000, "end", "2020-01-04"),
            "violates foreign key constraint",
        ),
    ];
    for (what, bad, message) in cases {
        let err = insert_transitions(&store, from, vec![good.clone(), bad]).unwrap_err();
        assert!(err.message.contains(message), "{what}: {}", err.message);
        assert_eq!(
            statements(&store, from),
            json!([]),
            "{what}: nothing is written"
        );
    }
    // The from and origin page is the statement's `$2`: it must exist.
    let err = insert_transitions(&store, from + 1000, vec![good.clone()]).unwrap_err();
    assert!(
        err.message.contains("violates foreign key constraint"),
        "{}",
        err.message
    );

    insert_transitions(&store, from, vec![good]).unwrap();
    assert_eq!(statements(&store, from).as_array().unwrap().len(), 1);
}

#[test]
fn a_fence_link_batch_needs_its_origin_page_and_writes_no_row_when_one_fails() {
    let dir = TempDir::new("manual-fence-links");
    let store = open(&dir);
    let from = page(&store, "people/ada");
    let to = page(&store, "companies/acme");

    let err = insert_fence_links(&store, from + 1000, vec![fence_row(to)]).unwrap_err();
    assert!(
        err.message.contains("violates foreign key constraint"),
        "{}",
        err.message
    );
    assert_eq!(
        read(
            &store,
            json!({"kind": "fence_edges", "pageId": from + 1000, "originField": "links_fence"})
        ),
        json!([]),
        "no orphan link for a page that does not exist"
    );

    let err =
        insert_fence_links(&store, from, vec![fence_row(to), fence_row(to + 1000)]).unwrap_err();
    assert!(
        err.message.contains("violates foreign key constraint"),
        "{}",
        err.message
    );
    assert_eq!(
        read(
            &store,
            json!({"kind": "fence_edges", "pageId": from, "originField": "links_fence"})
        ),
        json!([])
    );

    insert_fence_links(&store, from, vec![fence_row(to)]).unwrap();
    assert_eq!(
        read(
            &store,
            json!({"kind": "fence_edges", "pageId": from, "originField": "links_fence"})
        )
        .as_array()
        .unwrap()
        .len(),
        1
    );
}
