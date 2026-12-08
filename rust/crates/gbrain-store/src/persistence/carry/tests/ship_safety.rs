//! Fail-first checks for the shipping readers' identity and recovery findings.
use super::*;

#[test]
fn ship_finish_in_a_bound_transaction_refuses_before_identity_publication() {
    let root = std::env::temp_dir().join(format!("gbrain-carry-bound-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let dir = root.join("brain");
    let s = Store::open_dir(&dir, Default::default()).unwrap();
    put_one(&s, "persistence_brain", brain_row_u5(&s));
    let before_id = s.brain_id();
    let before_file = std::fs::read(dir.join("FORMAT")).unwrap();
    let tx = s.begin_transaction(false).unwrap();
    let result = tx.carry_managed_finish(SEED, RUN, None);
    tx.rollback_transaction().unwrap();
    assert_eq!(
        s.brain_id(),
        before_id,
        "rollback must not publish a pending identity"
    );
    assert_eq!(std::fs::read(dir.join("FORMAT")).unwrap(), before_file);
    assert_eq!(result.unwrap_err().code, INVALID_STATE);
    drop(tx);
    drop(s);
    assert_eq!(
        Store::open_dir(&dir, Default::default())
            .unwrap()
            .brain_id(),
        before_id
    );
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn ship_json_null_effect_recovery_refuses_without_writing_the_batch() {
    let s = store();
    let first = effect(&s, "1", U3, "first");
    let mut second = effect(&s, "2", U4, "second");
    second.insert("recovery".into(), Some("null".into()));
    let error = put(&s, "persistence_effects", vec![first, second]).unwrap_err();
    assert_eq!(error.code, crate::error::INVALID_ARGUMENT);
    assert!(error.message.contains("recovery"), "{error:?}");
    assert_eq!(native_count(&s, "persistence_effects"), 0);
    assert!(
        s.read().unwrap().get(&keys::meta(STATE)).unwrap().is_none(),
        "the failed batch must not claim a carry run"
    );
}

#[test]
fn ship_finish_waits_for_the_shared_format_publication_lock() {
    let root = std::env::temp_dir().join(format!("gbrain-carry-publish-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let dir = root.join("brain");
    let s = Store::open_dir(&dir, Default::default()).unwrap();
    put_one(&s, "persistence_brain", brain_row_u5(&s));
    // Block only publication, not the store transaction. Finish must not publish beside a seed writer.
    let guard = crate::seed::PUBLISH_FORMAT
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let (send, recv) = std::sync::mpsc::channel();
    let worker = std::thread::spawn(move || {
        let result = s.carry_managed_finish(SEED, RUN, None);
        send.send(result).unwrap();
        s
    });
    let early = recv.recv_timeout(std::time::Duration::from_secs(1));
    drop(guard);
    let s = worker.join().unwrap();
    assert!(
        matches!(early, Err(std::sync::mpsc::RecvTimeoutError::Timeout)),
        "finish published identity without the shared FORMAT lock: {early:?}"
    );
    assert!(
        recv.recv_timeout(std::time::Duration::from_secs(5))
            .unwrap()
            .is_ok()
    );
    assert_eq!(format_brain_id(&dir), U5);
    drop(s);
    assert_eq!(
        Store::open_dir(&dir, Default::default())
            .unwrap()
            .brain_id(),
        U5
    );
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn ship_restore_does_not_leave_a_carried_owner_active() {
    let s = store();
    let mut worktree = worktree_row(&s, U1);
    worktree.insert("owner_host_id".into(), Some(U2.into()));
    put_one(&s, "persistence_worktrees", worktree);
    finish(&s);
    s.accept_swap_fence(RUN).unwrap();
    let plan = serde_json::from_value(json!({
        "restore_id": "ship-restore",
        "sources": [{"id":"default", "local_path":null, "rebased_path":null}],
        "settings": []
    }))
    .unwrap();
    let registration = keys::meta("shared_skill_owner_protocol/test-owner");
    s.write(|tx| tx.put(&registration, b"{}")).unwrap();
    let error = s.restore_quarantine(&plan).unwrap_err();
    assert_eq!(error.code, "engine_capability_missing");
    assert!(
        error.message.starts_with("managed_restore_unsupported: ")
            && error.message.contains("carry_state"),
        "{error:?}"
    );
    assert!(s.read().unwrap().get(&registration).unwrap().is_some());
    let row: Value = get_json(
        &*s.read().unwrap(),
        &crate::persistence::worktrees::worktree_key(U1),
    )
    .unwrap()
    .unwrap();
    assert!(
        row["owner_host_id"].as_str() == Some(U2),
        "refused quarantine must preserve owner: {row}"
    );
    assert_eq!(row["state"], "active");
}

#[test]
fn ship_accept_refuses_a_carry_batch_that_invalidated_finish() {
    let s = store();
    put_one(&s, "persistence_worktrees", worktree_row(&s, U1));
    finish(&s);
    put_one(
        &s,
        "persistence_requests",
        request(&s, U3, U4, "1", "queued"),
    );
    let error = s.accept_swap_fence(RUN).unwrap_err();
    assert_eq!(error.code, INVALID_STATE);
    assert_eq!(
        s.swap_fence().unwrap().unwrap().state,
        crate::swap_fence::SwapFenceState::Fenced
    );
}

#[test]
fn ship_typed_completion_releases_carried_native_admission_capacity() {
    let s = store();
    put_one(
        &s,
        "persistence_requests",
        request(&s, U3, U4, "1", "queued"),
    );
    finish(&s);
    s.accept_swap_fence(RUN).unwrap();
    assert_eq!(s.journal_outstanding().unwrap()["brain"], 1);
    let completion = serde_json::from_value(json!({
        "id":U3, "state":"cancelled", "consumerVersion":"test",
        "resultBytes":0, "counterKeys":[], "intentBytes":0,
        "retainedBytes":0, "terminalReservation":0
    }))
    .unwrap();
    assert!(s.complete_write_row(&completion).unwrap().is_some());
    assert_eq!(s.journal_outstanding().unwrap()["brain"], 0);
}

#[test]
fn ship_seed_only_acceptance_prevents_the_first_late_carry() {
    let s = store();
    s.import_relation(SEED, "config", vec![]).unwrap();
    s.install_swap_fence(RUN).unwrap();
    s.accept_swap_fence(RUN).unwrap();
    s.install_swap_fence("later-run").unwrap();
    s.release_swap_fence("later-run").unwrap();
    let result = put(&s, "persistence_worktrees", vec![worktree_row(&s, U1)]);
    assert!(
        result.is_err(),
        "an authoritative seed-only store accepted its first carry"
    );
    assert_eq!(native_count(&s, "persistence_worktrees"), 0);
}

#[test]
fn ship_finish_refuses_a_missing_managed_brain_singleton() {
    let s = store();
    put_one(&s, "persistence_worktrees", worktree_row(&s, U1));
    let error = s.carry_managed_finish(SEED, RUN, None).unwrap_err();
    assert_eq!(error.code, INVALID_STATE);
    assert!(error.message.contains("persistence_brain"), "{error:?}");
    assert!(s.swap_fence().unwrap().is_none());
}

#[test]
fn ship_negative_effect_id_refuses_the_whole_batch() {
    let s = store();
    let result = put(
        &s,
        "persistence_effects",
        vec![
            effect(&s, "1", U3, "first"),
            effect(&s, "-1", U4, "unsupported"),
        ],
    );
    let error = result.unwrap_err();
    assert!(
        error.message.contains("persistence_effects.id") && error.message.contains("-1"),
        "{error:?}"
    );
    assert_eq!(native_count(&s, "persistence_effects"), 0);
}

#[test]
fn ship_finish_refuses_a_binding_to_a_missing_worktree() {
    let s = store();
    put_one(&s, "persistence_brain", brain_row_u5(&s));
    let binding = full(
        &s,
        "persistence_source_bindings",
        &[
            ("source_id", "default"),
            ("source_incarnation", U6),
            ("worktree_id", U1),
            ("relative_path", "."),
            ("topology_generation", "1"),
        ],
    );
    put_one(&s, "persistence_source_bindings", binding);
    let error = s.carry_managed_finish(SEED, RUN, None).unwrap_err();
    assert!(error.message.contains("worktree"), "{error:?}");
    assert!(s.swap_fence().unwrap().is_none());
}

fn ship_refresh(s: &Store, id: &str) -> SeedRow {
    full(
        s,
        "persistence_worktree_refreshes",
        &[
            ("id", id),
            ("worktree_id", U1),
            ("source_ids", "{default}"),
            ("principal_id", U2),
            ("owner_epoch", "1"),
            ("topology_generation", "1"),
            ("state", "draining"),
            ("old_head", "a"),
            ("target_head", "b"),
            ("upstream_ref", "origin/main"),
            ("preserved_uncommitted", "{}"),
            ("outcome", "{}"),
            ("created_at", TS),
            ("updated_at", TS),
        ],
    )
}

#[test]
fn ship_finish_refuses_two_active_refreshes_for_one_worktree() {
    let s = store();
    put_one(&s, "persistence_brain", brain_row_u5(&s));
    put_one(&s, "persistence_worktrees", worktree_row(&s, U1));
    put_one(&s, "persistence_worktree_refreshes", ship_refresh(&s, U3));
    put_one(&s, "persistence_worktree_refreshes", ship_refresh(&s, U4));
    let error = s.carry_managed_finish(SEED, RUN, None).unwrap_err();
    assert!(error.message.contains("refresh"), "{error:?}");
    assert!(s.swap_fence().unwrap().is_none());
}

#[test]
fn ship_finish_rejects_an_out_of_range_primary_clock_offset() {
    let s = store();
    put_one(&s, "persistence_brain", brain_row_u5(&s));
    let error = s
        .carry_managed_finish(SEED, RUN, Some("2026-01-02T12:00:00-00:99"))
        .unwrap_err();
    assert_eq!(error.code, crate::error::INVALID_ARGUMENT);
}

#[test]
fn ship_finish_preserves_a_null_writer_version_cutoff() {
    let s = store();
    let mut brain = brain_row_u5(&s);
    brain.insert("writer_version_cutoff".into(), None);
    put_one(&s, "persistence_brain", brain);
    finish(&s);
    assert_eq!(s.read_writer_version_cutoff().unwrap(), None);
    assert!(s.recent_writer_versions(30.0).unwrap().is_empty());
}

#[test]
fn ship_sync_claims_observe_rows_not_the_allocation_floor() {
    let s = store();
    put_one(&s, "persistence_brain", brain_row_u5(&s));
    let mut row = request(&s, U3, U4, "9", "queued");
    row.insert(
        "intent".into(),
        Some(r#"{"kind":"managed_sync_put"}"#.into()),
    );
    put_one(&s, "persistence_requests", row);
    s.carry_managed_finish_with_floor(SEED, RUN, None, Some("12"))
        .unwrap();
    s.accept_swap_fence(RUN).unwrap();
    let stamp = crate::persistence::ClaimStamp {
        id: U3.into(),
        token: U5.into(),
        lease_ms: 1000.0,
        phase_json: None,
    };
    assert_eq!(
        s.stamp_write_claim(&stamp).unwrap().unwrap()["seen_sequence"],
        "9"
    );
    assert_eq!(
        s.stamp_lane_head_claim(&stamp).unwrap().unwrap()["seen_sequence"],
        "9"
    );
}

#[test]
fn ship_retention_matches_sql_like_and_nulls_first_ordering() {
    let s = store();
    put_one(&s, "persistence_brain", brain_row_u5(&s));
    put_one(&s, "persistence_worktrees", worktree_row(&s, U1));
    let mut row = request(&s, U3, U4, "1", "committed");
    row.insert("worktree_id".into(), Some(U1.into()));
    row.insert("completed_at".into(), Some(TS.into()));
    row.insert(
        "intent".into(),
        Some(r#"{"kind":"managedXsync_tail"}"#.into()),
    );
    put_one(&s, "persistence_requests", row);
    let all = crate::persistence::all_requests(&*s.read().unwrap()).unwrap();
    assert!(crate::persistence::receipt_compaction::newest_sync_receipts(&all).contains(U3));
    let mut null_completed = request(&s, U2, U4, "2", "committed");
    null_completed.insert("worktree_id".into(), Some(U1.into()));
    null_completed.insert("completed_at".into(), None);
    null_completed.insert(
        "intent".into(),
        Some(r#"{"kind":"managed_sync_tail"}"#.into()),
    );
    put_one(&s, "persistence_requests", null_completed);
    let all = crate::persistence::all_requests(&*s.read().unwrap()).unwrap();
    let kept = crate::persistence::receipt_compaction::newest_sync_receipts(&all);
    assert_eq!(kept, BTreeSet::from([U2.to_owned()]));
}

#[test]
fn ship_finish_checks_every_native_worktree_reference_and_deferred_refresh() {
    for relation in [
        "persistence_host_bindings",
        "persistence_requests",
        "persistence_effects",
        "persistence_worktree_refreshes",
    ] {
        let s = store();
        ensure_brain(&s);
        let row = match relation {
            "persistence_host_bindings" => full(
                &s,
                relation,
                &[
                    ("worktree_id", U1),
                    ("host_id", U2),
                    ("local_path", "/p"),
                    ("coordination_path", "/c"),
                ],
            ),
            "persistence_requests" => {
                let mut r = request(&s, U3, U4, "1", "queued");
                r.insert("worktree_id".into(), Some(U1.into()));
                r
            }
            "persistence_effects" => {
                put_one(
                    &s,
                    "persistence_requests",
                    request(&s, U3, U4, "1", "queued"),
                );
                let mut r = effect(&s, "1", U3, "git");
                r.insert("worktree_id".into(), Some(U1.into()));
                r
            }
            _ => ship_refresh(&s, U5),
        };
        put_one(&s, relation, row);
        let error = s.carry_managed_finish(SEED, RUN, None).unwrap_err();
        assert!(
            error
                .message
                .contains(&format!("{relation}_worktree_id_fkey")),
            "{error:?}"
        );
        assert!(s.swap_fence().unwrap().is_none());
    }
    let s = store();
    ensure_brain(&s);
    let mut row = request(&s, U3, U4, "1", "queued");
    row.insert("deferred_refresh_id".into(), Some(U5.into()));
    put_one(&s, "persistence_requests", row);
    let error = s.carry_managed_finish(SEED, RUN, None).unwrap_err();
    assert!(
        error
            .message
            .contains("persistence_requests_deferred_refresh_id_fkey"),
        "{error:?}"
    );
}

#[test]
fn ship_two_finish_publications_share_one_complete_format() {
    let root =
        std::env::temp_dir().join(format!("gbrain-carry-two-publish-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let s = Store::open_dir(&root, Default::default()).unwrap();
    put_one(&s, "persistence_brain", brain_row_u5(&s));
    let gate = std::sync::Arc::new(std::sync::Barrier::new(3));
    std::thread::scope(|scope| {
        let a = gate.clone();
        let b = gate.clone();
        let store = &s;
        let first = scope.spawn(move || {
            a.wait();
            store.carry_managed_finish(SEED, RUN, None)
        });
        let second = scope.spawn(move || {
            b.wait();
            store.carry_managed_finish(SEED, RUN, None)
        });
        gate.wait();
        assert_eq!(
            first.join().unwrap().unwrap(),
            second.join().unwrap().unwrap()
        );
    });
    assert_eq!(format_brain_id(&root), U5);
    drop(s);
    assert_eq!(
        Store::open_dir(&root, Default::default())
            .unwrap()
            .brain_id(),
        U5
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn ship_json_null_request_recovery_refuses_atomically() {
    let s = store();
    let mut held = request(&s, U3, U4, "2", "committed");
    held.insert("recovery".into(), Some("null".into()));
    let error = put(
        &s,
        "persistence_requests",
        vec![request(&s, U1, U2, "1", "committed"), held],
    )
    .unwrap_err();
    assert!(
        error.message.contains("persistence_requests.recovery"),
        "{error:?}"
    );
    assert_eq!(native_count(&s, "persistence_requests"), 0);
    assert!(s.read().unwrap().get(&keys::meta(STATE)).unwrap().is_none());
}

#[test]
fn ship_json_null_topology_recovery_refuses_atomically() {
    let s = store();
    let mut held = change(&s, U2, U3);
    held.insert("recovery".into(), Some("null".into()));
    let error = put(&s, "persistence_topology_changes", vec![held]).unwrap_err();
    assert!(
        error
            .message
            .contains("persistence_topology_changes.recovery"),
        "{error:?}"
    );
    assert_eq!(native_count(&s, "persistence_topology_changes"), 0);
    assert!(s.read().unwrap().get(&keys::meta(STATE)).unwrap().is_none());
}

#[test]
fn ship_legacy_accepted_marker_stays_sealed_after_replacement() {
    let s = store();
    s.import_relation(SEED, "config", vec![]).unwrap();
    s.write(|tx| {
        put_json(
            tx,
            &keys::meta("engine_swap.fence"),
            &json!({"run_id":"old","state":"accepted"}),
        )
    })
    .unwrap();
    s.install_swap_fence("replacement").unwrap();
    s.release_swap_fence("replacement").unwrap();
    assert!(put(&s, "persistence_worktrees", vec![worktree_row(&s, U1)]).is_err());
}

#[test]
fn ship_later_fence_accepts_without_reopening_a_sealed_carry() {
    let s = store();
    put_one(&s, "persistence_worktrees", worktree_row(&s, U1));
    finish(&s);
    s.accept_swap_fence(RUN).unwrap();
    s.install_swap_fence("later").unwrap();
    s.accept_swap_fence("later").unwrap();
    assert!(put(&s, "persistence_worktrees", vec![worktree_row(&s, U1)]).is_err());
}

#[test]
fn ship_json_parse_failure_never_echoes_private_column_values() {
    let s = store();
    let mut row = request(&s, U1, U2, "1", "committed");
    row.insert(
        "intent".into(),
        Some(format!(
            r#"{{"private":"sentinel-do-not-echo","number":1{}}}"#,
            "0".repeat(400)
        )),
    );
    let error = put(&s, "persistence_requests", vec![row]).unwrap_err();
    assert!(!error.message.contains("sentinel-do-not-echo"), "{error:?}");
}

#[test]
fn ship_required_request_columns_refuse_sql_null() {
    for column in [
        "publication_started",
        "recovery_bytes",
        "intent_bytes",
        "terminal_reservation",
        "compacted",
        "target_kind",
        "protocol_version",
        "preparation_attempts",
        "transient_interruptions",
    ] {
        let s = store();
        let mut row = request(&s, U1, U2, "1", "committed");
        row.insert(column.into(), None);
        assert!(
            put(&s, "persistence_requests", vec![row]).is_err(),
            "NULL {column} accepted"
        );
        assert_eq!(native_count(&s, "persistence_requests"), 0);
    }
}

#[test]
fn owner_registration_repeats_identical_bytes_and_refuses_changed_owner_or_epoch() {
    let s = store();
    s.insert_worktree(&crate::persistence::WorktreeInsert {
        id: U1.into(),
        owner_host_id: Some(U2.into()),
        owner_epoch: Some(2),
        topology_generation: None,
        state: None,
        manifest: None,
    })
    .unwrap();
    s.insert_host_binding(&crate::persistence::HostBindingInsert {
        worktree_id: U1.into(),
        host_id: U2.into(),
        local_path: "/srv/brain".into(),
        coordination_path: "/srv/coordination".into(),
        git_durability: None,
        carry_durability: false,
    })
    .unwrap();
    let key = keys::meta(&format!("shared_skill_owner_protocol/{U1}"));
    s.register_shared_skill_owner_protocol(U1, U2, 2).unwrap();
    let before = s.read().unwrap().get(&key).unwrap().unwrap();
    assert_eq!(before, format!("{U2}\0{}", 2).into_bytes());
    s.register_shared_skill_owner_protocol(U1, U2, 2).unwrap();
    assert_eq!(s.read().unwrap().get(&key).unwrap().unwrap(), before);
    for (host, epoch) in [(U3, 2), (U2, 3)] {
        assert!(
            s.register_shared_skill_owner_protocol(U1, host, epoch)
                .is_err()
        );
        assert_eq!(s.read().unwrap().get(&key).unwrap().unwrap(), before);
    }
}
