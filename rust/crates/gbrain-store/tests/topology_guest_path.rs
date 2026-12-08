//! A guest source is database-only: `gbrain_guard_guest_records` refuses a local path on a source with a guest row. The two
//! topology writes that set a path on an existing source (`updateSourceRoot`, `setSourcePath`) must refuse the same way.

mod common;

use common::{TempDir, open};
use gbrain_store::Store;
use gbrain_store::error::CONSTRAINT_VIOLATION;
use gbrain_store::persistence::TopologyWrite;
use gbrain_store::sources::SourceInput;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

fn de<T: DeserializeOwned>(v: Value) -> T {
    serde_json::from_value(v).unwrap()
}

fn source(store: &Store, id: &str) {
    let input: SourceInput = de(json!({ "id": id, "name": id }));
    store.upsert_source(&input).unwrap();
}

fn local_path(store: &Store, id: &str) -> Option<String> {
    store.get_source_by_id(id).unwrap().unwrap().local_path
}

fn root_write(id: &str) -> TopologyWrite {
    de(
        json!({ "kind": "update_source_root", "id": id, "localPath": "/srv/checkout", "name": null, "config": {} }),
    )
}

fn path_write(id: &str) -> TopologyWrite {
    de(json!({ "kind": "set_source_local_path", "id": id, "localPath": "/srv/checkout" }))
}

#[test]
fn a_guest_source_takes_no_local_path_from_either_topology_write() {
    let dir = TempDir::new("topology-guest-path");
    let store = open(&dir);
    source(&store, "guest");
    source(&store, "plain");
    store
        .upsert_guest_source("guest", &["w".to_owned()], "unknown")
        .unwrap();

    for write in [root_write("guest"), path_write("guest")] {
        let err = store.topology_write(&write).unwrap_err();
        assert_eq!(err.code, CONSTRAINT_VIOLATION, "{write:?}");
        assert!(
            err.message.contains("guest_source_database_only"),
            "{}",
            err.message
        );
        assert_eq!(
            local_path(&store, "guest"),
            None,
            "{write:?} stored nothing"
        );
    }

    // A source with no guest row takes the path, as before.
    store.topology_write(&root_write("plain")).unwrap();
    assert_eq!(
        local_path(&store, "plain").as_deref(),
        Some("/srv/checkout")
    );
}
