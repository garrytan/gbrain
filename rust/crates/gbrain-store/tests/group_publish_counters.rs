//! The recovery counters of the group publish store: a key named twice moves a counter once, as the
//! statement's `WHERE key = ANY($keys)` does (`RECORD_RECOVERIES_SQL`, `CLEAR_RECOVERIES_SQL` in
//! `src/core/engine-sql/group-publish-store.ts`).

mod common;

use common::{TempDir, open};
use gbrain_store::Store;
use gbrain_store::persistence::{GroupWrite, WriteCompletion, WriteRequestInsert};
use serde_json::{Value, json};

const REQ: &str = "b0000000-0000-4000-8000-0000000000b1";
const TOKEN: &str = "c0000000-0000-4000-8000-0000000000c1";
const HOST: &str = "d0000000-0000-4000-8000-0000000000d1";

/// A request that holds a claim: queued, then stamped running under `TOKEN`.
fn running_request(store: &Store) -> String {
    // The counter row exists once it is locked.
    store.lock_persistence_counters(&["brain".into()]).unwrap();
    let incarnation =
        store.read_source_membership("default").unwrap().unwrap()["incarnation"].clone();
    let input: WriteRequestInsert = serde_json::from_value(json!({
        "principalKind": "local_cli", "principalId": "parity-writer", "requestId": REQ,
        "operation": "put_page", "sourceId": "default", "sourceIncarnation": incarnation,
        "pageId": null, "slug": "notes/a", "worktreeId": null, "topologyGeneration": null,
        "digest": "digest", "intent": { "kind": "put_page" }, "authority": {}, "intentBytes": 10,
        "terminalReservation": 4096, "targetKind": "page", "protocolVersion": 1,
        "admitterVersion": "v-test", "admitterHostId": null, "counterKeys": ["brain"],
        "clientRequestId": null, "state": "queued", "deferredRefreshId": null,
    }))
    .unwrap();
    let id = store.insert_write_request(&input).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let stamp = serde_json::from_value(
        json!({ "id": id, "token": TOKEN, "leaseMs": 60000.0, "phaseJson": null }),
    )
    .unwrap();
    store.stamp_write_claim(&stamp).unwrap().unwrap();
    id
}

fn group(what: Value) -> GroupWrite {
    serde_json::from_value(what).unwrap()
}

fn recovery_bytes(store: &Store) -> i64 {
    store.lock_persistence_counters(&["brain".into()]).unwrap()[0]["recovery_bytes"]
        .as_i64()
        .unwrap()
}

fn record(store: &Store, id: &str, keys: &[&str]) -> Value {
    store
        .group_write(&group(json!({
            "kind": "record_recoveries", "total": 10, "counterKeys": keys,
            "members": [{ "id": id, "token": TOKEN, "record": { "why": "x" }, "bytes": 10 }],
        })))
        .unwrap()
}

#[test]
fn a_counter_key_named_twice_reserves_the_recovery_bytes_once() {
    let dir = TempDir::new("group-recovery-reserve");
    let store = open(&dir);
    let id = running_request(&store);
    assert_eq!(record(&store, &id, &["brain", "brain"]), json!([id]));
    assert_eq!(recovery_bytes(&store), 10);
}

#[test]
fn missing_or_empty_counter_keys_do_not_record_a_recovery() {
    let dir = TempDir::new("group-recovery-counter-set");
    let store = open(&dir);
    let id = running_request(&store);
    assert_eq!(record(&store, &id, &["brain", "missing"]), json!([]));
    assert_eq!(record(&store, &id, &[]), json!([]));
    assert_eq!(recovery_bytes(&store), 0);
}

#[test]
fn a_counter_key_named_twice_frees_the_recovery_bytes_once() {
    let dir = TempDir::new("group-recovery-clear");
    let store = open(&dir);
    let id = running_request(&store);
    record(&store, &id, &["brain"]);
    assert_eq!(recovery_bytes(&store), 10);
    let done: WriteCompletion = serde_json::from_value(json!({
        "id": id, "state": "failed", "outcome": {}, "errorCode": null, "errorMessage": null,
        "consumerVersion": "v-consumer", "consumerHostId": HOST, "errorDetail": null,
        "resultBytes": 100, "counterKeys": ["brain"], "intentBytes": 10, "retainedBytes": 0,
        "terminalReservation": 4096, "probePurges": true,
    }))
    .unwrap();
    store.complete_write_row(&done).unwrap().unwrap();
    let cleared = store
        .group_write(&group(json!({
            "kind": "clear_recoveries", "counterKeys": ["brain", "brain"], "worktreeId": null,
            "resolved": [{ "id": id, "record": { "why": "x" } }],
        })))
        .unwrap();
    assert_eq!(cleared, json!([id]));
    assert_eq!(recovery_bytes(&store), 0);
}
