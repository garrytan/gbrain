//! `listPassAdmittedReceipts` (`persistence/pass_receipts.rs`): the failed, conflicted or
//! cancelled requests of one source whose intent names one pass, in admission order.

use gbrain_store::env::{Env, uuid_from_bytes};
use gbrain_store::kv::Kv;
use gbrain_store::persistence::{ClaimStamp, WriteCompletion, WriteRequestInsert};
use gbrain_store::redb_kv::RedbKv;
use gbrain_store::sources::SourceInput;
use gbrain_store::{OpenOptions, Store};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};

const START: i64 = 1_800_000_000_000_000;

struct Clock {
    now: AtomicI64,
    ids: AtomicU64,
}

impl Env for Clock {
    fn now_micros(&self) -> i64 {
        self.now.fetch_add(1_000, Ordering::SeqCst)
    }
    fn new_uuid(&self) -> String {
        let n = self.ids.fetch_add(1, Ordering::SeqCst);
        let mut bytes = [0u8; 16];
        bytes[8..].copy_from_slice(&n.to_be_bytes());
        uuid_from_bytes(bytes)
    }
}

fn brain(name: &str) -> Store {
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("pass-receipts-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let kv: Arc<dyn Kv> = Arc::new(RedbKv::open_path(&dir.join("records.redb")).unwrap());
    let clock = Arc::new(Clock {
        now: AtomicI64::new(START),
        ids: AtomicU64::new(1),
    });
    Store::open_kv(kv, clock, OpenOptions::default()).unwrap()
}

/// Admits a request of `source` carrying `intent`, then settles it in `state` with `message`.
fn request(s: &Store, source: &str, n: u64, intent: Value, state: &str, message: &str) {
    let incarnation = s.read_source_membership(source).unwrap().unwrap()["incarnation"]
        .as_str()
        .unwrap()
        .to_string();
    let insert: WriteRequestInsert = serde_json::from_value(json!({
        "principalKind": "local_cli", "principalId": "w",
        "requestId": format!("b0000000-0000-4000-8000-{n:012}"),
        "operation": "put_page", "sourceId": source, "sourceIncarnation": incarnation, "pageId": null,
        "slug": "notes/a", "worktreeId": null, "topologyGeneration": null, "digest": format!("d{n}"), "intent": intent,
        "authority": {}, "intentBytes": 0, "terminalReservation": 0, "targetKind": "page",
        "protocolVersion": 1, "admitterVersion": "v", "admitterHostId": null, "counterKeys": [],
        "clientRequestId": null, "state": "queued", "deferredRefreshId": null,
    }))
    .unwrap();
    let id = s.insert_write_request(&insert).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    s.stamp_write_claim(&ClaimStamp {
        id: id.clone(),
        token: "c0000000-0000-4000-8000-0000000000c1".into(),
        lease_ms: 60_000.0,
        phase_json: None,
    })
    .unwrap()
    .unwrap();
    let done: WriteCompletion = serde_json::from_value(json!({
        "id": id, "state": state, "outcome": null,
        "errorCode": if state == "committed" { Value::Null } else { json!("invalid_frontmatter") },
        "errorMessage": if state == "committed" { Value::Null } else { json!(message) },
        "consumerVersion": "v", "consumerHostId": null, "errorDetail": null, "resultBytes": 0,
        "counterKeys": [], "intentBytes": 0, "retainedBytes": 0, "terminalReservation": 0, "probePurges": false,
    }))
    .unwrap();
    s.complete_write_row(&done).unwrap().unwrap();
}

#[test]
fn pass_receipts_name_the_failed_requests_of_one_source_and_pass_in_admission_order() {
    let s = brain("one-pass");
    for id in ["alpha", "beta"] {
        s.upsert_source(&SourceInput {
            id: id.into(),
            ..Default::default()
        })
        .unwrap();
    }
    let pass = "00000000-0000-4000-8000-000000000001";
    request(&s, "alpha", 1, json!({ "passId": pass }), "failed", "first");
    request(
        &s,
        "alpha",
        2,
        json!({ "passId": pass }),
        "conflict",
        "second",
    );
    request(
        &s,
        "alpha",
        3,
        json!({ "passId": pass }),
        "cancelled",
        "third",
    );
    // Not named by the filter: a committed request, another pass, another source, no pass.
    request(&s, "alpha", 4, json!({ "passId": pass }), "committed", "x");
    request(&s, "alpha", 5, json!({ "passId": "other" }), "failed", "x");
    request(&s, "beta", 6, json!({ "passId": pass }), "failed", "x");
    request(&s, "alpha", 7, json!({}), "failed", "x");

    let rows = s.list_pass_admitted_receipts("alpha", pass).unwrap();
    let got: Vec<(&str, &str)> = rows
        .as_array()
        .unwrap()
        .iter()
        .map(|r| {
            (
                r["source_id"].as_str().unwrap(),
                r["error_message"].as_str().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        got,
        vec![("alpha", "first"), ("alpha", "second"), ("alpha", "third")]
    );
    assert_eq!(rows[0]["error_code"], "invalid_frontmatter");
    assert_eq!(rows[0]["error_detail"], Value::Null);
    assert!(
        s.list_pass_admitted_receipts("alpha", "none")
            .unwrap()
            .as_array()
            .unwrap()
            .is_empty()
    );
}
