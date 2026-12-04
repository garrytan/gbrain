//! `sources.name` is `UNIQUE` (src/schema.sql): Postgres refuses a second source with a name another source holds,
//! archived or not, comparing bytes (C collation). The two topology writes that set a name (`insertSource`,
//! `updateSourceRoot` with a name) must refuse the same way, with Postgres's message, and leave the store unchanged.

mod common;

use common::{TempDir, open};
use gbrain_store::Store;
use gbrain_store::error::CONSTRAINT_VIOLATION;
use gbrain_store::persistence::TopologyWrite;
use gbrain_store::sources::SourceInput;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

const PG_MESSAGE: &str = "duplicate key value violates unique constraint \"sources_name_key\"";

fn de<T: DeserializeOwned>(v: Value) -> T {
    serde_json::from_value(v).unwrap()
}

fn source(store: &Store, id: &str, name: &str) {
    let input: SourceInput =
        de(json!({ "id": id, "name": name, "config": { "federated": false } }));
    store.upsert_source(&input).unwrap();
}

/// Every source record, plus each named source's row with its config and incarnation.
fn state(store: &Store, ids: &[&str]) -> Value {
    let rows: Vec<Value> = ids
        .iter()
        .map(|id| serde_json::to_value(store.get_source_by_id(id).unwrap()).unwrap())
        .collect();
    json!({
        "records": serde_json::to_value(store.list_source_records().unwrap()).unwrap(),
        "rows": rows,
    })
}

fn insert_write(id: &str, name: &str) -> TopologyWrite {
    de(json!({
        "kind": "insert_source",
        "id": id,
        "name": name,
        "localPath": null,
        "config": {},
        "incarnation": "00000000-0000-4000-8000-000000000001",
    }))
}

fn root_write(id: &str, name: Option<&str>) -> TopologyWrite {
    de(
        json!({ "kind": "update_source_root", "id": id, "localPath": "/srv/checkout", "name": name, "config": {} }),
    )
}

fn assert_name_refused(store: &Store, write: &TopologyWrite, ids: &[&str]) {
    let before = state(store, ids);
    let err = store.topology_write(write).unwrap_err();
    assert_eq!(err.code, CONSTRAINT_VIOLATION, "{write:?}: {}", err.message);
    assert_eq!(err.message, PG_MESSAGE, "{write:?}");
    assert_eq!(state(store, ids), before, "{write:?} changed the store");
}

#[test]
fn insert_source_refuses_a_name_another_source_holds_archived_or_not() {
    let dir = TempDir::new("topology-source-name-insert");
    let store = open(&dir);
    source(&store, "wiki", "notes");
    source(&store, "old", "attic");
    store
        .topology_write(&de(
            json!({ "kind": "archive_source", "id": "old", "config": {} }),
        ))
        .unwrap();
    let ids = ["default", "wiki", "old", "essays"];

    assert_name_refused(&store, &insert_write("essays", "notes"), &ids);
    assert_name_refused(&store, &insert_write("essays", "attic"), &ids);
    assert_name_refused(&store, &insert_write("essays", "default"), &ids);

    // The compare is byte-exact, as Postgres's unique index is: another case is another name.
    store
        .topology_write(&insert_write("essays", "Notes"))
        .unwrap();
    assert_eq!(
        store
            .get_source_by_id("essays")
            .unwrap()
            .unwrap()
            .name
            .as_deref(),
        Some("Notes")
    );
}

#[test]
fn update_source_root_refuses_a_name_another_source_holds_but_keeps_its_own() {
    let dir = TempDir::new("topology-source-name-root");
    let store = open(&dir);
    source(&store, "wiki", "notes");
    source(&store, "essays", "essays");
    let ids = ["default", "wiki", "essays"];

    assert_name_refused(&store, &root_write("essays", Some("notes")), &ids);
    assert_name_refused(&store, &root_write("essays", Some("default")), &ids);

    // Keeping its own name, or giving no name, is not a clash.
    store
        .topology_write(&root_write("essays", Some("essays")))
        .unwrap();
    store.topology_write(&root_write("wiki", None)).unwrap();
    let essays = store.get_source_by_id("essays").unwrap().unwrap();
    assert_eq!(essays.name.as_deref(), Some("essays"));
    assert_eq!(essays.local_path.as_deref(), Some("/srv/checkout"));
    assert_eq!(
        store
            .get_source_by_id("wiki")
            .unwrap()
            .unwrap()
            .name
            .as_deref(),
        Some("notes")
    );
}
