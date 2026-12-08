//! Fail-first checks for the A1 batch split: identity rotation after a failed `FORMAT` write, the lock order of
//! finish and restore against a bound seed call, publication under the shared lock, the sequence ceiling, and the
//! carried values a native record cannot keep apart.
use super::*;
use std::sync::Arc;
use std::sync::mpsc::{RecvTimeoutError, channel};
use std::time::{Duration, Instant};

fn temp_root(name: &str) -> std::path::PathBuf {
    let root = std::env::temp_dir().join(format!("gbrain-batch-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    root
}

fn stored_format(s: &Store) -> StoredFormat {
    get_json(&*s.read().unwrap(), &keys::meta("format"))
        .unwrap()
        .unwrap()
}

#[test]
fn a_second_finish_refuses_before_rotating_again_while_format_lags_the_record() {
    let root = temp_root("rotate");
    let dir = root.join("brain");
    let s = Store::open_dir(&dir, Default::default()).unwrap();
    let original = s.brain_id();
    put_one(&s, "persistence_brain", brain_row_u5(&s));
    let blocker = dir.join("FORMAT.tmp");
    std::fs::create_dir_all(blocker.join("inner")).unwrap();
    assert!(code(s.carry_managed_finish(SEED, RUN, None)).starts_with("store_io"));
    assert_eq!(stored_format(&s).brain_id, U5);
    assert_eq!(format_brain_id(&dir), original);

    let mut brain = brain_row_u5(&s);
    brain.insert("brain_id".into(), Some(U6.into()));
    put_one(&s, "persistence_brain", brain);
    let e = code(s.carry_managed_finish(SEED, RUN, None));
    assert!(e.starts_with("store_io"), "{e}");
    let stored = stored_format(&s);
    assert_eq!(
        (stored.brain_id.as_str(), stored.rotated_from.as_deref()),
        (U5, Some(original.as_str())),
        "the second finish must not rotate past the id FORMAT still names"
    );
    std::fs::remove_dir_all(&blocker).unwrap();
    drop(s);
    let reopened = Store::open_dir(&dir, Default::default()).expect("the brain reopens");
    assert_eq!(reopened.brain_id(), U5);
    drop(reopened);
    let _ = std::fs::remove_dir_all(root);
}

/// Thread A holds a bound transaction (the writer) and then makes a seed call, which publishes under
/// `PUBLISH_FORMAT`. Thread B runs `unbound` on the same store first. Writer first, then the lock: A must finish.
fn bound_seed_finishes_beside(unbound: impl FnOnce(&Store) + Send + 'static) {
    let s = Arc::new(store());
    let tx = s.begin_transaction(false).unwrap();
    let other = s.clone();
    let (done_b, recv_b) = channel();
    std::thread::spawn(move || {
        unbound(&other);
        let _ = done_b.send(());
    });
    // Give B time to reach the writer; with the inverted order it waits there holding the lock.
    let started = Instant::now();
    while started.elapsed() < Duration::from_millis(500) {
        if crate::seed::PUBLISH_FORMAT.try_lock().is_err() {
            break;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    std::thread::sleep(Duration::from_millis(50));
    let (done_a, recv_a) = channel();
    std::thread::spawn(move || {
        let result = tx.seed_owner_only_held(SEED).map(|_| ());
        let committed = result.and_then(|_| tx.commit_transaction().map(|_| ()));
        let _ = done_a.send(committed);
    });
    match recv_a.recv_timeout(Duration::from_secs(5)) {
        Ok(result) => result.unwrap(),
        Err(RecvTimeoutError::Timeout) => {
            panic!("deadlock: the bound seed call waited on PUBLISH_FORMAT behind a writer waiter")
        }
        Err(e) => panic!("{e:?}"),
    }
    recv_b
        .recv_timeout(Duration::from_secs(5))
        .expect("the unbound call ends once the transaction commits");
}

#[test]
fn a_bound_seed_call_and_an_unbound_finish_take_the_writer_before_the_format_lock() {
    bound_seed_finishes_beside(|s| {
        let _ = s.carry_managed_finish(SEED, RUN, None);
    });
}

#[test]
fn a_bound_seed_call_and_an_unbound_restore_take_the_writer_before_the_format_lock() {
    bound_seed_finishes_beside(|s| {
        let plan = serde_json::from_value(json!({
            "restore_id": "batch-lock-order",
            "sources": [{"id":"default", "local_path":null, "rebased_path":null}],
            "settings": []
        }))
        .unwrap();
        let _ = s.restore_quarantine(&plan);
    });
}

/// `call` on a fresh store must wait while another thread holds `PUBLISH_FORMAT`, then succeed once it is free.
fn waits_for_the_format_lock(name: &str, call: impl FnOnce(&Store) -> Result<()> + Send + 'static) {
    let s = store();
    let guard = crate::seed::PUBLISH_FORMAT
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let (send, recv) = channel();
    let worker = std::thread::spawn(move || {
        let _ = send.send(call(&s));
    });
    let early = recv.recv_timeout(Duration::from_secs(1));
    drop(guard);
    assert!(
        matches!(early, Err(RecvTimeoutError::Timeout)),
        "{name} published FORMAT without the shared lock: {early:?}"
    );
    recv.recv_timeout(Duration::from_secs(5)).unwrap().unwrap();
    worker.join().unwrap();
}

#[test]
fn carry_rows_delete_and_clear_publish_under_the_shared_format_lock() {
    waits_for_the_format_lock("rows", |s| {
        put(s, "persistence_worktrees", vec![worktree_row(s, U1)]).map(|_| ())
    });
    waits_for_the_format_lock("delete", |s| {
        s.carry_managed_delete(SEED, RUN, "persistence_worktrees", &[])
            .map(|_| ())
    });
    waits_for_the_format_lock("clear", |s| {
        s.carry_managed_clear(SEED, RUN, "persistence_worktrees")
            .map(|_| ())
    });
}

#[test]
fn the_request_sequence_stops_at_the_bigserial_maximum() {
    let s = store();
    s.write(|tx| crate::journal::raise_request_sequence(tx, i64::MAX as u64))
        .unwrap();
    let e = s.write(crate::journal::next_sequence).unwrap_err();
    assert_eq!(e.code, INVALID_STATE, "{e:?}");
    assert!(e.message.contains("reached maximum value"), "{e:?}");

    let s = store();
    ensure_brain(&s);
    let e = code(s.carry_managed_finish_with_floor(SEED, RUN, None, Some("9223372036854775808")));
    assert!(
        e.starts_with("invalid_argument") && e.contains("primarySequenceFloor"),
        "{e}"
    );
    s.carry_managed_finish_with_floor(SEED, RUN, None, Some("9223372036854775807"))
        .unwrap();
}

#[test]
fn a_carried_request_whose_intent_is_json_null_is_refused() {
    let s = store();
    let mut row = request(&s, U3, U4, "1", "queued");
    row.insert("intent".into(), Some("null".into()));
    let e = code(put(&s, "persistence_requests", vec![row]));
    assert!(
        e.starts_with("invalid_argument") && e.contains("intent"),
        "{e}"
    );
    assert_eq!(native_count(&s, "persistence_requests"), 0);
    // SQL NULL stays NULL.
    put_one(
        &s,
        "persistence_requests",
        request(&s, U3, U4, "1", "queued"),
    );
}

#[test]
fn a_carried_request_whose_principal_holds_a_nul_is_refused() {
    let s = store();
    let mut row = request(&s, U3, U4, "1", "queued");
    row.insert("principal_id".into(), Some("p\0x".into()));
    let e = code(put(&s, "persistence_requests", vec![row]));
    assert!(
        e.starts_with("invalid_argument") && e.contains("principal_id"),
        "{e}"
    );
    assert_eq!(native_count(&s, "persistence_requests"), 0);
}

#[test]
fn a_jsonb_number_whose_text_a_native_record_renders_differently_is_refused() {
    let s = store();
    put_one(
        &s,
        "persistence_requests",
        request(&s, U3, U4, "1", "queued"),
    );
    for json in [r#"{"a": 1.0}"#, r#"{"a": 1.00}"#, r#"[-0.0]"#] {
        let mut row = effect(&s, "12", U3, "git");
        row.insert("data".into(), Some(json.into()));
        let result = put(&s, "persistence_effects", vec![row]);
        assert!(result.is_err(), "{json}: {result:?}");
        let e = code(result);
        assert!(e.contains("carry_json_inexact"), "{json}: {e}");
    }
    assert_eq!(native_count(&s, "persistence_effects"), 0);
    // PostgreSQL normalizes these to 100 and 0, just as the native accounting renderer does.
    for (id, json) in [("12", r#"{"a": 1e2}"#), ("13", "[-0]")] {
        let mut row = effect(&s, id, U3, "git");
        row.insert("data".into(), Some(json.into()));
        assert_eq!(put(&s, "persistence_effects", vec![row]).unwrap(), 1);
    }
}

#[test]
fn a_carried_refresh_state_the_check_refuses_is_refused() {
    let s = store();
    put_one(&s, "persistence_worktrees", worktree_row(&s, U1));
    let refresh = |state: &str| {
        full(
            &s,
            "persistence_worktree_refreshes",
            &[
                ("id", U5),
                ("worktree_id", U1),
                ("source_ids", "{default}"),
                ("principal_id", U2),
                ("owner_epoch", "1"),
                ("topology_generation", "1"),
                ("state", state),
                ("old_head", "a"),
                ("target_head", "b"),
                ("upstream_ref", "origin/main"),
                ("preserved_uncommitted", "{}"),
                ("outcome", "{}"),
                ("created_at", TS),
                ("updated_at", TS),
            ],
        )
    };
    for state in ["bogus", "queued", "Draining"] {
        let e = code(put(
            &s,
            "persistence_worktree_refreshes",
            vec![refresh(state)],
        ));
        assert!(
            e.starts_with("invalid_argument") && e.contains("state"),
            "{state}: {e}"
        );
    }
    assert_eq!(native_count(&s, "persistence_worktree_refreshes"), 0);
    put_one(&s, "persistence_worktree_refreshes", refresh("completed"));
}

fn bytes(s: &Store) -> std::collections::BTreeMap<Vec<u8>, Vec<u8>> {
    let mut all = std::collections::BTreeMap::new();
    s.read()
        .unwrap()
        .scan(&[1], &[0xff; 64], false, &mut |k, v| {
            all.insert(k.to_vec(), v.to_vec());
            true
        })
        .unwrap();
    all
}

fn refuses_null_shape(relation: &str, column: &str) {
    let s = store();
    let (mut invalid, valid) = if relation == "persistence_requests" {
        (
            request(&s, U1, U2, "1", "committed"),
            request(&s, U3, U4, "2", "committed"),
        )
    } else {
        (worktree_row(&s, U1), worktree_row(&s, U2))
    };
    invalid.insert(column.into(), Some("null".into()));
    let before = bytes(&s);
    // A valid row first proves the entire batch rolls back, not just the refused row.
    let e = code(put(&s, relation, vec![valid, invalid]));
    assert!(
        e.starts_with("invalid_argument: carry_json_null_unsupported:"),
        "{e}"
    );
    assert_eq!(bytes(&s), before);
}

#[test]
fn json_null_outcome_refuses_without_any_write() {
    refuses_null_shape("persistence_requests", "outcome");
}
#[test]
fn json_null_authority_refuses_without_any_write() {
    refuses_null_shape("persistence_requests", "authority");
}
#[test]
fn json_null_error_detail_refuses_without_any_write() {
    refuses_null_shape("persistence_requests", "error_detail");
}
#[test]
fn json_null_manifest_refuses_without_any_write() {
    refuses_null_shape("persistence_worktrees", "manifest");
}

#[test]
fn delayed_follow_and_claim_refuse_after_acceptance_without_any_write() {
    let s = store();
    put_one(&s, "persistence_brain", brain_row_u5(&s));
    finish(&s);
    fence_accepted(&s);
    // A native authoritative write after acceptance must survive stale seed calls.
    s.write(|tx| tx.put(b"authoritative-test", b"current"))
        .unwrap();
    let before = bytes(&s);
    let e = code(s.replace_interval(SEED, "sources", 2, None, None, &[], &[]));
    assert!(e.starts_with("invalid_state: carry_sealed:"), "{e}");
    assert_eq!(bytes(&s), before);
    let e = code(s.seed_owner_only_held(SEED));
    assert!(e.starts_with("invalid_state: carry_sealed:"), "{e}");
    assert_eq!(bytes(&s), before);
}

#[test]
fn delayed_claim_alone_refuses_after_acceptance_without_any_write() {
    let s = store();
    put_one(&s, "persistence_brain", brain_row_u5(&s));
    finish(&s);
    fence_accepted(&s);
    let before = bytes(&s);
    let e = code(s.seed_owner_only_held(SEED));
    assert!(e.starts_with("invalid_state: carry_sealed:"), "{e}");
    assert_eq!(bytes(&s), before);
}

fn json_fixture(s: &Store, relation: &str) -> SeedRow {
    match relation {
        "persistence_requests" => request(s, U1, U2, "1", "committed"),
        "persistence_effects" => effect(s, "1", U2, "git"),
        "persistence_worktrees" => worktree_row(s, U1),
        "persistence_topology_changes" => change(s, U2, U3),
        "persistence_local_writers" => full(
            s,
            relation,
            &[
                ("id", U1),
                ("lane", "cli"),
                ("credential_hash", "hash"),
                ("grant_ceiling", "{}"),
                ("created_at", TS),
            ],
        ),
        "op_checkpoints" => full(
            s,
            relation,
            &[
                ("op", "test"),
                ("fingerprint", "fp"),
                ("completed_keys", "[]"),
                ("updated_at", TS),
            ],
        ),
        "persistence_worktree_refreshes" => full(
            s,
            relation,
            &[
                ("id", U1),
                ("worktree_id", U2),
                ("source_ids", "{default}"),
                ("principal_id", U3),
                ("owner_epoch", "1"),
                ("topology_generation", "1"),
                ("state", "completed"),
                ("old_head", "a"),
                ("target_head", "b"),
                ("upstream_ref", "origin/main"),
                ("preserved_uncommitted", "{}"),
                ("outcome", "{}"),
                ("created_at", TS),
                ("updated_at", TS),
            ],
        ),
        _ => panic!("missing JSON fixture for {relation}"),
    }
}

#[test]
fn every_imported_json_column_refuses_json_null_without_writing_any_bytes() {
    for (relation, columns) in rows::JSON_COLUMNS {
        for column in *columns {
            let s = store();
            let valid = json_fixture(&s, relation);
            // Validate the fixture independently, then start with a fresh handle for each boundary.
            assert_eq!(put(&s, relation, vec![valid]).unwrap(), 1, "{relation}");
            let before = bytes(&s);
            let mut invalid = json_fixture(&s, relation);
            assert!(
                invalid
                    .insert((*column).into(), Some("null".into()))
                    .is_some()
            );
            let result = put(&s, relation, vec![invalid]);
            assert!(result.is_err(), "{relation}.{column}: accepted JSON null");
            let error = code(result);
            assert!(
                error.starts_with("invalid_argument: carry_json_null_unsupported:"),
                "{relation}.{column}: {error}"
            );
            assert_eq!(bytes(&s), before, "{relation}.{column}: wrote bytes");
        }
    }
}
