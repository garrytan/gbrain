//! The managed connector sync's named statements (`runSyncStatement`, row 70): the source row, the lease, the page-purge
//! probe, the managed-connector checkpoint and retry-pointer rows, the pending ledger's request read, the connector state
//! row and its lease-guarded upsert, and the strict-source probe, matched to the Postgres text each name replaces
//! (src/core/engine-sql/managed-connector-statements.ts).

mod memory_env;

use gbrain_store::Store;
use gbrain_store::jobs::LockAcquire;
use gbrain_store::persistence::WriteRequestInsert;
use gbrain_store::sources::SourceInput;
use memory_env::{Brain, T0, brain};
use serde_json::{Value, json};

const SEC: i64 = 1_000_000;
const LOCK: &str = "gbrain-sync:work";
const TOKEN_A: &str = "00000000-0000-4000-8000-0000000000a1";
const TOKEN_B: &str = "00000000-0000-4000-8000-0000000000b2";

fn rows(store: &Store, name: &str, params: Value) -> Vec<Value> {
    store
        .sync_store_rows(name, params.as_array().unwrap())
        .unwrap()
        .as_array()
        .unwrap()
        .clone()
}

fn write(store: &Store, name: &str, params: Value) -> Vec<Value> {
    store
        .sync_store_write(name, params.as_array().unwrap())
        .unwrap()
        .as_array()
        .unwrap()
        .clone()
}

fn source(store: &Store, id: &str, config: Value) {
    let input: SourceInput = serde_json::from_value(
        json!({ "id": id, "name": id, "local_path": "/tmp/checkout", "config": config }),
    )
    .unwrap();
    store.upsert_source(&input).unwrap();
}

fn incarnation(store: &Store, id: &str) -> String {
    rows(store, "connector_source_row", json!([id]))[0]["incarnation"]
        .as_str()
        .unwrap()
        .to_string()
}

/// Takes cycle lock `LOCK` for `token` with a `ttl_minutes` lease and answers the fence the handle carries.
fn acquire(b: &Brain, token: &str, ttl_minutes: f64) -> String {
    let lease = LockAcquire {
        fence: None,
        holder_pid: 1,
        holder_host: Some("host-1".into()),
        acquisition_token: token.into(),
        ttl_minutes,
        steal_grace_seconds: 0.0,
    };
    let got = b.acquire_cycle_lock(LOCK, &lease).unwrap().unwrap();
    got["fence"].as_str().unwrap().to_string()
}

fn state_put(store: &Store, state: Value, lease: Option<(&str, &str)>) -> Vec<Value> {
    let (id, token, fence) = match lease {
        Some((token, fence)) => (json!(LOCK), json!(token), json!(fence)),
        None => (Value::Null, Value::Null, Value::Null),
    };
    write(
        store,
        "connector_state_put",
        json!([
            "managed-connector-state",
            "work:inc",
            json!([state]).to_string(),
            id,
            token,
            fence
        ]),
    )
}

fn state_row(store: &Store) -> Vec<Value> {
    rows(
        store,
        "connector_state_row",
        json!(["managed-connector-state", "work:inc"]),
    )
}

#[test]
fn the_connector_source_row_answers_its_columns_and_a_missing_source_no_row() {
    let b = brain("connector-source-row");
    source(&b, "work", json!({ "connector": "github" }));
    let found = rows(&b, "connector_source_row", json!(["work"]));
    assert_eq!(found.len(), 1);
    assert_eq!(found[0]["archived"], json!(false));
    assert_eq!(found[0]["local_path"], json!("/tmp/checkout"));
    assert_eq!(found[0]["config"], json!({ "connector": "github" }));
    assert!(
        found[0]["incarnation"]
            .as_str()
            .is_some_and(|s| s.len() == 36)
    );
    assert!(rows(&b, "connector_source_row", json!(["nope"])).is_empty());
}

#[test]
fn the_lease_answers_the_live_lock_of_this_token_and_fence_only() {
    let b = brain("connector-lease");
    let fence = acquire(&b, TOKEN_A, 1.0);
    assert_eq!(fence, format!("{}.000000", T0 / SEC));
    assert_eq!(
        rows(&b, "connector_lease", json!([LOCK, TOKEN_A, fence])),
        vec![json!({ "id": LOCK })]
    );
    // The token compares as a UUID: an upper-case spelling is the same token.
    assert_eq!(
        rows(
            &b,
            "connector_lease",
            json!([LOCK, TOKEN_A.to_uppercase(), fence])
        )
        .len(),
        1
    );
    // Another token, another fence, another lock: no row.
    assert!(rows(&b, "connector_lease", json!([LOCK, TOKEN_B, fence])).is_empty());
    assert!(rows(&b, "connector_lease", json!([LOCK, TOKEN_A, "1.000000"])).is_empty());
    assert!(
        rows(
            &b,
            "connector_lease",
            json!(["gbrain-sync:other", TOKEN_A, fence])
        )
        .is_empty()
    );
    // A token that is not a UUID is refused, as the `::uuid` cast refuses it.
    assert!(
        b.sync_store_rows(
            "connector_lease",
            &[json!(LOCK), json!("nope"), json!(fence)]
        )
        .is_err()
    );
}

#[test]
fn an_expired_lease_answers_no_row() {
    let b = brain("connector-lease-expired");
    let fence = acquire(&b, TOKEN_A, 1.0);
    b.clock.advance(61 * SEC);
    assert!(rows(&b, "connector_lease", json!([LOCK, TOKEN_A, fence])).is_empty());
}

#[test]
fn a_stolen_lease_answers_no_row_for_the_old_fence() {
    let b = brain("connector-lease-stolen");
    let old = acquire(&b, TOKEN_A, 1.0);
    b.clock.advance(61 * SEC);
    // The lease expired, so the next run takes it with a new acquire time and therefore a new fence.
    let new = acquire(&b, TOKEN_A, 1.0);
    assert_ne!(old, new);
    assert!(rows(&b, "connector_lease", json!([LOCK, TOKEN_A, old])).is_empty());
    assert_eq!(
        rows(&b, "connector_lease", json!([LOCK, TOKEN_A, new])).len(),
        1
    );
}

#[test]
fn the_page_purge_probe_answers_one_row_only_for_a_source_with_a_tombstone() {
    let b = brain("connector-purges");
    source(&b, "work", json!({}));
    source(&b, "other", json!({}));
    assert!(rows(&b, "source_has_page_purges", json!(["work"])).is_empty());
    b.record_page_purge("work", &["h1".to_string()], "notes/a", None)
        .unwrap();
    assert_eq!(
        rows(&b, "source_has_page_purges", json!(["work"])),
        vec![json!({ "?column?": 1 })]
    );
    assert!(rows(&b, "source_has_page_purges", json!(["other"])).is_empty());
}

#[test]
fn the_connector_checkpoints_answer_the_named_keys_with_their_update_time() {
    let b = brain("connector-checkpoints");
    let put = |op: &str, key: &str, value: Value| {
        write(
            &b,
            "checkpoint_put_first",
            json!([op, key, value.to_string()]),
        );
    };
    put("managed-connector", "k1", json!({ "cursor": 1 }));
    b.clock.advance(SEC / 2);
    put("managed-connector", "k2", json!({ "cursor": 2 }));
    put("managed-connector", "k3", json!({ "cursor": 3 }));
    put("other-op", "k1", json!({ "cursor": 9 }));
    let mut found = rows(
        &b,
        "connector_checkpoints",
        json!([["k1", "k2", "missing"]]),
    );
    found.sort_by_key(|r| r["fingerprint"].as_str().unwrap().to_string());
    assert_eq!(
        found,
        vec![
            json!({ "fingerprint": "k1", "completed_keys": [{ "cursor": 1 }], "at": (T0 / SEC) as f64 }),
            json!({ "fingerprint": "k2", "completed_keys": [{ "cursor": 2 }], "at": (T0 / SEC) as f64 + 0.5 }),
        ]
    );
    assert!(rows(&b, "connector_checkpoints", json!([[]])).is_empty());
}

#[test]
fn the_retry_pointers_answer_this_principals_approvals_for_the_named_keys() {
    let b = brain("connector-retry-pointers");
    let put = |fingerprint: &str, key: &str, id: &str, kind: &str| {
        let pointer = json!({ "checkpointKey": key, "principalId": id, "principalKind": kind });
        write(
            &b,
            "checkpoint_put_first",
            json!(["managed-connector-retry", fingerprint, pointer.to_string()]),
        );
        pointer
    };
    let mine = put("r1", "k1", "writer", "local_cli");
    put("r2", "k1", "someone-else", "local_cli");
    put("r3", "k1", "writer", "oauth");
    put("r4", "k9", "writer", "local_cli");
    assert_eq!(
        rows(
            &b,
            "connector_retry_pointers",
            json!([["k1", "k2"], "writer", "local_cli"])
        ),
        vec![json!({ "completed_keys": [mine] })]
    );
    assert!(
        rows(
            &b,
            "connector_retry_pointers",
            json!([["k2"], "writer", "local_cli"])
        )
        .is_empty()
    );
}

#[test]
fn the_request_read_answers_the_request_within_its_source_incarnation_only() {
    let b = brain("connector-request");
    source(&b, "work", json!({}));
    let inc = incarnation(&b, "work");
    let request = "e0000000-0000-4000-8000-0000000000e1";
    let insert: WriteRequestInsert = serde_json::from_value(json!({
        "principalKind": "local_cli", "principalId": "writer", "requestId": request,
        "operation": "put_page", "sourceId": "work", "sourceIncarnation": inc,
        "pageId": null, "slug": "notes/a", "worktreeId": null, "topologyGeneration": null,
        "digest": "digest", "intent": {}, "authority": {}, "intentBytes": 10,
        "terminalReservation": 4096, "targetKind": "page", "protocolVersion": 1,
        "admitterVersion": "v-test", "admitterHostId": null,
        "counterKeys": ["principal:local_cli:writer", "brain"],
        "clientRequestId": null, "state": "queued", "deferredRefreshId": null,
    }))
    .unwrap();
    let inserted = b.insert_write_request(&insert).unwrap();
    let found = rows(
        &b,
        "request_by_request_source",
        json!([request, "work", inc]),
    );
    assert_eq!(found.len(), 1);
    assert_eq!(found[0]["id"], inserted["id"]);
    assert_eq!(found[0]["request_id"], json!(request));
    assert_eq!(found[0]["state"], json!("queued"));
    // The ids compare as UUIDs: upper-case spellings find the same row.
    assert_eq!(
        rows(
            &b,
            "request_by_request_source",
            json!([request.to_uppercase(), "work", inc.to_uppercase()])
        )
        .len(),
        1
    );
    // Another source or another incarnation: no row.
    assert!(
        rows(
            &b,
            "request_by_request_source",
            json!([request, "other", inc])
        )
        .is_empty()
    );
    assert!(
        rows(
            &b,
            "request_by_request_source",
            json!([request, "work", "00000000-0000-4000-8000-000000000000"])
        )
        .is_empty()
    );
    // A request id that is not a UUID is refused (`invalid`, where Postgres raises 22P02).
    assert!(
        b.sync_store_rows(
            "request_by_request_source",
            &[json!("nope"), json!("work"), json!(inc)]
        )
        .is_err()
    );
}

#[test]
fn the_strict_probe_answers_whether_the_source_is_canonical_git() {
    let b = brain("connector-canonical");
    source(&b, "strict", json!({ "canonical": "git" }));
    source(&b, "loose", json!({ "canonical": "db" }));
    source(&b, "plain", json!({}));
    for name in ["source_canonical_git", "source_canonical_git_shared"] {
        assert_eq!(
            rows(&b, name, json!(["strict"])),
            vec![json!({ "strict": true })]
        );
        assert_eq!(
            rows(&b, name, json!(["loose"])),
            vec![json!({ "strict": false })]
        );
        assert_eq!(
            rows(&b, name, json!(["plain"])),
            vec![json!({ "strict": false })]
        );
        assert!(rows(&b, name, json!(["nope"])).is_empty());
    }
}

#[test]
fn the_state_put_without_a_lease_writes_and_the_state_row_reads_it() {
    let b = brain("connector-state-no-lease");
    assert!(state_row(&b).is_empty());
    assert_eq!(
        state_put(&b, json!({ "cursor": "a" }), None),
        vec![json!({ "op": "managed-connector-state" })]
    );
    assert_eq!(
        state_row(&b),
        vec![json!({ "completed_keys": [{ "cursor": "a" }] })]
    );
    // A second put replaces the state (ON CONFLICT DO UPDATE).
    state_put(&b, json!({ "cursor": "b" }), None);
    assert_eq!(
        state_row(&b),
        vec![json!({ "completed_keys": [{ "cursor": "b" }] })]
    );
}

#[test]
fn the_state_put_under_a_live_lease_writes() {
    let b = brain("connector-state-live");
    let fence = acquire(&b, TOKEN_A, 1.0);
    assert_eq!(
        state_put(&b, json!({ "cursor": "a" }), Some((TOKEN_A, &fence))),
        vec![json!({ "op": "managed-connector-state" })]
    );
    assert_eq!(
        state_row(&b),
        vec![json!({ "completed_keys": [{ "cursor": "a" }] })]
    );
}

#[test]
fn the_state_put_under_an_expired_lease_writes_nothing() {
    let b = brain("connector-state-expired");
    let fence = acquire(&b, TOKEN_A, 1.0);
    state_put(&b, json!({ "cursor": "kept" }), Some((TOKEN_A, &fence)));
    let before = state_row(&b);
    b.clock.advance(61 * SEC);
    assert!(state_put(&b, json!({ "cursor": "late" }), Some((TOKEN_A, &fence))).is_empty());
    assert_eq!(state_row(&b), before);
}

#[test]
fn the_state_put_under_a_stolen_lease_keeps_the_old_row_byte_for_byte() {
    let b = brain("connector-state-stolen");
    let old = acquire(&b, TOKEN_A, 1.0);
    state_put(
        &b,
        json!({ "cursor": "kept", "n": [1, 2] }),
        Some((TOKEN_A, &old)),
    );
    let before = state_row(&b);
    b.clock.advance(61 * SEC);
    let new = acquire(&b, TOKEN_B, 1.0);
    assert!(state_put(&b, json!({ "cursor": "stale" }), Some((TOKEN_A, &old))).is_empty());
    // The old token with the new fence is not the lease either.
    assert!(state_put(&b, json!({ "cursor": "stale" }), Some((TOKEN_A, &new))).is_empty());
    assert_eq!(state_row(&b), before);
    // The kept row in jsonb key order (shorter keys first), as Postgres stores it.
    assert_eq!(
        serde_json::to_string(&state_row(&b)).unwrap(),
        r#"[{"completed_keys":[{"n":[1,2],"cursor":"kept"}]}]"#
    );
    // The thief's own handle writes.
    assert_eq!(
        state_put(&b, json!({ "cursor": "new" }), Some((TOKEN_B, &new))).len(),
        1
    );
}

#[test]
fn the_state_put_with_a_lock_id_and_no_token_writes_nothing() {
    let b = brain("connector-state-null-token");
    acquire(&b, TOKEN_A, 1.0);
    let got = write(
        &b,
        "connector_state_put",
        json!([
            "managed-connector-state",
            "work:inc",
            json!([{ "cursor": "a" }]).to_string(),
            LOCK,
            null,
            null
        ]),
    );
    assert!(got.is_empty());
    assert!(state_row(&b).is_empty());
}
