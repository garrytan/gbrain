//! Every SQL write that stores an owner-only source config, or deletes an owner-only source, runs
//! `gbrain_owner_only_source_changed` (`BEFORE INSERT OR UPDATE OF config OR DELETE ON sources`), which
//! holds the brain: later reads treat the brain as having held owner-only data even when no owner-only
//! source is left. The topology writers and the incarnation delete must hold the same way.

use crate::owner_only_marks::held;
use crate::persistence::TopologyWrite;
use crate::sources::SourceInput;
use crate::test_support::store;
use serde_json::{Value, json};

const INCARNATION: &str = "d0000000-0000-4000-8000-0000000000d1";

fn run(store: &crate::Store, write: Value) {
    let write: TopologyWrite = serde_json::from_value(write).unwrap();
    store.topology_write(&write).unwrap();
}

fn plain(store: &crate::Store, id: &str) {
    store
        .upsert_source(&SourceInput {
            id: id.into(),
            ..SourceInput::default()
        })
        .unwrap();
}

fn is_held(store: &crate::Store) -> bool {
    held(&*store.read().unwrap()).unwrap()
}

#[test]
fn a_topology_insert_of_an_owner_only_source_holds_the_brain() {
    let store = store();
    assert!(!is_held(&store));
    run(
        &store,
        json!({ "kind": "insert_source", "id": "texts", "name": "texts", "localPath": null,
                "config": { "kind": "imessage" }, "incarnation": INCARNATION }),
    );
    assert!(is_held(&store));
}

#[test]
fn a_topology_insert_of_an_open_source_does_not_hold() {
    let store = store();
    run(
        &store,
        json!({ "kind": "insert_source", "id": "open", "name": "open", "localPath": null,
                "config": { "owner_only": false }, "incarnation": INCARNATION }),
    );
    assert!(!is_held(&store));
}

#[test]
fn a_config_replace_to_owner_only_holds_even_when_the_flag_is_cleared_again() {
    for kind in ["update_source_root", "archive_source", "restore_source"] {
        let store = store();
        plain(&store, "notes");
        let write = |config: Value| {
            let mut w = json!({ "kind": kind, "id": "notes", "config": config });
            if kind == "update_source_root" {
                w["localPath"] = json!("/srv/checkout");
                w["name"] = Value::Null;
            }
            w
        };
        run(&store, write(json!({ "owner_only": true })));
        assert!(is_held(&store), "{kind} holds");
        run(&store, write(json!({})));
        assert!(is_held(&store), "{kind}: clearing the flag keeps the hold");
    }
}

#[test]
fn a_config_replace_that_is_not_owner_only_does_not_hold() {
    let store = store();
    plain(&store, "notes");
    run(
        &store,
        json!({ "kind": "archive_source", "id": "notes", "config": { "owner_only": "false" } }),
    );
    assert!(!is_held(&store));
}

#[test]
fn deleting_the_last_empty_owner_only_incarnation_holds_a_brain_that_was_not_held() {
    let store = store();
    store
        .upsert_source(&SourceInput {
            id: "texts".into(),
            config: serde_json::from_value(json!({ "kind": "imessage" })).unwrap(),
            ..SourceInput::default()
        })
        .unwrap();
    // A seeded brain: the source is stored and the hold is not.
    store
        .write(|tx| tx.delete(&crate::keys::meta("owner_only_mark/held")))
        .unwrap();
    assert!(!is_held(&store));
    let incarnation = store
        .get_source_by_id("texts")
        .unwrap()
        .unwrap()
        .incarnation;
    run(
        &store,
        json!({ "kind": "delete_source_incarnation", "sourceId": "texts", "incarnation": incarnation }),
    );
    assert!(store.get_source_by_id("texts").unwrap().is_none());
    assert!(is_held(&store));
}
