//! `topology_changes.terminal_bytes` carries `CHECK (terminal_bytes >= 0)`. Settling a retire request
//! must refuse a negative count as the insert already does, and keep the record as it was.

mod common;

use common::{TempDir, open};
use gbrain_store::error::CONSTRAINT_VIOLATION;
use gbrain_store::persistence::{TopologyChangeInsert, TopologyWrite};
use serde_json::json;

const WRITER: &str = "e0000000-0000-4000-8000-0000000000e1";
const REQUEST: &str = "b0000000-0000-4000-8000-0000000000b1";

fn change() -> TopologyChangeInsert {
    TopologyChangeInsert {
        principal_id: WRITER.into(),
        request_id: REQUEST.into(),
        digest: "sha256:retire".into(),
        operation: "remove".into(),
        source_id: "default".into(),
        source_incarnation: None,
        worktree_ids: Vec::new(),
        state: "recovering".into(),
        recovery: None,
        recovery_bytes: 0,
        intent_bytes: 0,
        terminal_bytes: 4096,
        outcome: None,
    }
}

fn settle(id: &str, terminal_bytes: i64) -> TopologyWrite {
    serde_json::from_value(json!({
        "kind": "settle_retire", "id": id, "state": "committed",
        "outcome": { "done": true }, "terminalBytes": terminal_bytes,
    }))
    .unwrap()
}

#[test]
fn settling_a_retire_request_with_negative_terminal_bytes_is_refused_and_keeps_the_record() {
    let dir = TempDir::new("topology-settle-bytes");
    let store = open(&dir);
    let id = store.insert_topology_change(&change()).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();

    let err = store.topology_write(&settle(&id, -5)).unwrap_err();
    assert_eq!(err.code, CONSTRAINT_VIOLATION);
    assert!(
        err.message.contains("terminal_bytes must not be negative"),
        "{}",
        err.message
    );
    let row = store
        .read_topology_change(WRITER, REQUEST)
        .unwrap()
        .unwrap();
    assert_eq!(
        (row["state"].as_str(), row["terminal_bytes"].as_i64()),
        (Some("recovering"), Some(4096))
    );

    // A count of zero or more settles, as before.
    let row = store.topology_write(&settle(&id, 0)).unwrap();
    assert_eq!(
        (row["state"].as_str(), row["terminal_bytes"].as_i64()),
        (Some("committed"), Some(0))
    );
}
