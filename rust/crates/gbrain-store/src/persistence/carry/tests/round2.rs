//! The second review round of the managed carry: finish checks the native values it certifies and installs the run's
//! swap fence in the same write, an accepted carry stays sealed past a later run's fence, shared publication is adopted
//! only when every live source with a local path has a protocol-2 owner, and the smaller finish refusals.

use super::*;
use crate::swap_fence::SwapFenceState;

fn raw(s: &Store, key: &[u8]) -> Vec<u8> {
    s.read().unwrap().get(key).unwrap().unwrap()
}

/// Changes the JSON record at `key` in place, as a native writer that reached the store would.
fn rewrite(s: &Store, key: &[u8], f: impl Fn(&mut Value)) {
    let mut value: Value = serde_json::from_slice(&raw(s, key)).unwrap();
    f(&mut value);
    let bytes = serde_json::to_vec(&value).unwrap();
    tamper(s, |tx| tx.put(key, &bytes));
}

fn expect_changed(s: &Store, relation: &str) {
    let e = code(s.carry_managed_finish(SEED, RUN, None));
    assert!(
        e.starts_with(&format!("invalid_state: carry_native_changed: {relation}:")),
        "{e}"
    );
}

#[test]
fn finish_refuses_a_native_value_changed_at_a_key_it_carried() {
    // A request a native writer moved on after the copy: the key is still there, the value is not the source's.
    let s = store();
    put_one(
        &s,
        "persistence_requests",
        request(&s, U3, U4, "1", "queued"),
    );
    finish(&s);
    rewrite(&s, &keys::request(U3), |v| v["state"] = json!("committed"));
    expect_changed(&s, "persistence_requests");
    // The relation carried again brings the key back to the source's value, and finish agrees.
    s.carry_managed_clear(SEED, RUN, "persistence_requests")
        .unwrap();
    put_one(
        &s,
        "persistence_requests",
        request(&s, U3, U4, "1", "queued"),
    );
    finish(&s);

    // The brain's mode record.
    let s = store();
    put_one(&s, "persistence_brain", brain_row_u5(&s));
    finish(&s);
    rewrite(&s, &crate::persistence::worktrees::brain_mode_key(), |v| {
        v["mode_epoch"] = json!(99)
    });
    expect_changed(&s, "persistence_brain");

    // A counter.
    let s = store();
    let counter = full(
        &s,
        "persistence_counters",
        &[
            ("key", "k1"),
            ("outstanding_count", "1"),
            ("intent_bytes", "2"),
            ("lifetime_ids", "3"),
            ("terminal_bytes", "4"),
            ("recovery_bytes", "5"),
        ],
    );
    put_one(&s, "persistence_counters", counter);
    finish(&s);
    let key = crate::persistence::counter_key("k1").unwrap();
    rewrite(&s, &key, |v| v["outstanding_count"] = json!(9));
    expect_changed(&s, "persistence_counters");
}

/// A native write of any kind: the swap fence stands in front of every one.
fn put_page(s: &Store, slug: &str) -> Result<()> {
    s.write(|tx| tx.put(format!("round2/{slug}").as_bytes(), b"x"))
}

#[test]
fn finish_installs_the_runs_fence_in_the_write_that_verifies_so_no_native_write_follows() {
    let s = store();
    put_one(&s, "persistence_worktrees", worktree_row(&s, U1));
    assert!(s.swap_fence().unwrap().is_none());
    let receipt = finish(&s);
    let marker = s.swap_fence().unwrap().expect("finish left no fence");
    assert_eq!(
        (marker.run_id.as_str(), marker.state),
        (RUN, SwapFenceState::Fenced)
    );
    // A native writer is refused from the commit of the finish on.
    let e = code(put_page(&s, "a"));
    assert!(e.starts_with(ENGINE_SWAP_WRITE_FENCED), "{e}");
    // The run's own calls go on: a finish retry, and a carry write that the run repeats behind its own fence.
    assert_eq!(finish(&s), receipt);
    put_one(&s, "persistence_worktrees", worktree_row(&s, U2));
    finish(&s);
    // The run's install after finish finds the fence in place, and accepts it.
    assert_eq!(
        s.install_swap_fence(RUN).unwrap().state,
        SwapFenceState::Fenced
    );
    s.accept_swap_fence(RUN).unwrap();
    put_page(&s, "a").unwrap();
}

#[test]
fn finish_refuses_while_another_run_fences_the_store() {
    let s = store();
    put_one(&s, "persistence_worktrees", worktree_row(&s, U1));
    s.install_swap_fence("run-0").unwrap();
    let e = code(s.carry_managed_finish(SEED, RUN, None));
    assert!(e.starts_with(ENGINE_SWAP_WRITE_FENCED), "{e}");
    assert_eq!(s.swap_fence().unwrap().unwrap().run_id, "run-0");
}

#[test]
fn an_accepted_carry_stays_sealed_when_a_later_run_installs_and_releases_its_own_fence() {
    let s = store();
    let w1 = worktree_row(&s, U1);
    put_one(&s, "persistence_worktrees", w1.clone());
    put_one(
        &s,
        "persistence_requests",
        request(&s, U3, U4, "1", "queued"),
    );
    let receipt = finish(&s);
    s.install_swap_fence(RUN).unwrap();
    s.accept_swap_fence(RUN).unwrap();
    // Run B replaces the accepted marker and releases its own: no marker is left.
    s.install_swap_fence("run-2").unwrap();
    s.release_swap_fence("run-2").unwrap();
    assert!(s.swap_fence().unwrap().is_none());
    // The native writer's request must not be cleared, rewritten or deleted by a replay of run A.
    rewrite(&s, &keys::request(U3), |v| v["state"] = json!("committed"));
    let sealed = |e: String| assert!(e.starts_with("invalid_state: carry_sealed"), "{e}");
    let request_row = request(&s, U3, U4, "1", "queued");
    sealed(code(s.carry_managed_rows(
        SEED,
        RUN,
        "persistence_requests",
        vec![request_row.clone()],
        &[entry_for("persistence_requests", &request_row)],
    )));
    sealed(code(s.carry_managed_delete(
        SEED,
        RUN,
        "persistence_worktrees",
        &[sort_of("persistence_worktrees", &w1)],
    )));
    sealed(code(s.carry_managed_clear(
        SEED,
        RUN,
        "persistence_requests",
    )));
    let kept: Value = serde_json::from_slice(&raw(&s, &keys::request(U3))).unwrap();
    assert_eq!(kept["state"], "committed");
    // The receipt stays available to a replay of finish.
    assert_eq!(finish(&s), receipt);
}

fn source(id: &str, path: Option<&str>, incarnation: &str) -> SeedRow {
    let mut row: SeedRow = [
        ("id", id),
        ("name", id),
        ("config", "{}"),
        ("incarnation", incarnation),
        ("created_at", TS),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_owned(), Some(v.to_owned())))
    .collect();
    row.insert("local_path".into(), path.map(str::to_owned));
    row
}

/// A source `main` bound to worktree 1 (owner host 2, epoch 2, protocol 2 registered), and `extra` as the other
/// sources. Publication-enabled carry rows refuse on the native engine; the remaining topology fixtures keep it off.
fn owned_main_store(extra: Vec<SeedRow>, skill_bundles_enabled: bool) -> Store {
    let s = store();
    let mut sources = vec![source("main", Some("/p"), U6)];
    sources.extend(extra);
    s.import_relation(SEED, "sources", sources).unwrap();
    put_one(
        &s,
        "persistence_worktrees",
        full(
            &s,
            "persistence_worktrees",
            &[
                ("id", U1),
                ("owner_host_id", U2),
                ("owner_epoch", "2"),
                ("topology_generation", "1"),
                ("state", "active"),
                ("heartbeat_at", TS),
                ("created_at", TS),
            ],
        ),
    );
    put_one(
        &s,
        "persistence_source_bindings",
        full(
            &s,
            "persistence_source_bindings",
            &[
                ("source_id", "main"),
                ("source_incarnation", U6),
                ("worktree_id", U1),
                ("relative_path", "."),
                ("topology_generation", "1"),
            ],
        ),
    );
    let mut brain = brain_with_skills(&s);
    brain.insert(
        "skill_bundles_enabled".into(),
        Some(if skill_bundles_enabled { "t" } else { "f" }.into()),
    );
    put_one(&s, "persistence_brain", brain);
    put_one(
        &s,
        "persistence_writer_protocols",
        protocol_row(&s, "2", "2"),
    );
    s
}

#[test]
fn publication_enabled_rows_refuse_while_supported_topology_rows_keep_the_feature_off() {
    // The native engine refuses enabled carried publication before evaluating the otherwise-supported owner fixtures.
    let s = owned_main_store(vec![], true);
    let e = code(s.carry_managed_finish(SEED, RUN, None));
    assert!(
        e.starts_with("engine_capability_missing: persistence_brain singleton 1:"),
        "{e}"
    );
    assert!(s.swap_fence().unwrap().is_none());

    // Topology fixtures remain supported when the carried feature is disabled.
    let s = owned_main_store(vec![source("other", Some("/q"), U4)], false);
    assert_eq!(finish(&s).floors.shared_publication, "off");
    // A source with no local path publishes nothing, an archived one is not live, and a storage shelf is not a
    // publishing source.
    let mut archived = source("old", Some("/o"), U5);
    archived.insert("archived".into(), Some("t".into()));
    archived.insert("archived_at".into(), Some(TS.into()));
    let mut shelf = source("shelf", Some("/s"), U3);
    shelf.insert(
        "config".into(),
        Some(r#"{"role": "storage_manifest"}"#.into()),
    );
    let s = owned_main_store(vec![source("remote", None, U4), archived, shelf], false);
    assert_eq!(finish(&s).floors.shared_publication, "off");
}

fn disk_store(name: &str) -> (Store, std::path::PathBuf) {
    let root = std::env::temp_dir().join(format!("gbrain-carry-r2-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let dir = root.join("brain");
    (
        Store::open_dir(&dir, crate::OpenOptions::default()).unwrap(),
        dir,
    )
}

#[test]
fn finish_does_not_answer_success_while_the_format_file_is_missing() {
    let (s, dir) = disk_store("nofile");
    put_one(&s, "persistence_worktrees", worktree_row(&s, U1));
    finish(&s);
    std::fs::remove_file(dir.join("FORMAT")).unwrap();
    let e = code(s.carry_managed_finish(SEED, RUN, None));
    assert!(e.starts_with("store_io") && e.contains("FORMAT"), "{e}");
    drop(s);
    let _ = std::fs::remove_dir_all(dir.parent().unwrap());
}

#[test]
fn a_carried_wanted_marker_keeps_no_job_the_store_did_not_carry() {
    let s = store();
    let marker = full(
        &s,
        "sync_wanted_markers",
        &[
            ("source_id", "default"),
            ("intent", "sync"),
            ("generation", "3"),
            ("first_due_at", TS),
            ("updated_at", TS),
            ("requested_by", "cli"),
            ("job_id", "7"),
        ],
    );
    put_one(&s, "sync_wanted_markers", marker.clone());
    let key = super::super::super::notifier::marker_key("default", "sync").unwrap();
    let native: Value = serde_json::from_slice(&raw(&s, &key)).unwrap();
    // `minion_jobs` is not carried: a Rust job that reuses id 7 must not read as this marker's sync job.
    assert!(native["job_id"].is_null(), "{native}");
    assert_eq!(native["generation"], 3);
    finish(&s);
}

#[test]
fn a_malformed_primary_now_is_invalid_argument_and_never_a_panic() {
    let s = store();
    ensure_brain(&s);
    put_one(&s, "persistence_worktrees", worktree_row(&s, U1));
    for text in [
        "2026-01-02T03:04:0é",
        "2026-01-02T03:04:05é",
        "2026-01-02T03:04:05+0é:00",
        "2026-01-02é03:04:05Z",
        "é026-01-02T03:04:05Z",
        "２０２６-01-02T03:04:05Z",
        "2026-01-02T03:04:05\u{1F600}",
        "",
    ] {
        let e = code(s.carry_managed_finish(SEED, RUN, Some(text)));
        assert!(e.starts_with("invalid_argument"), "{text:?}: {e}");
    }
    assert!(
        s.carry_managed_finish(SEED, RUN, Some("2026-01-02T03:04:05Z"))
            .is_ok()
    );
}

fn finish_with_floor(s: &Store, floor: &str) -> CarryFinish {
    ensure_brain(s);
    s.carry_managed_finish_with_floor(SEED, RUN, None, Some(floor))
        .unwrap()
}

#[test]
fn finish_moves_the_sequence_counter_past_the_primarys_high_water_mark() {
    // The primary handed out 12, then deleted that request: the highest stored sequence is 9, the sequence is at 12.
    let s = store();
    put_one(
        &s,
        "persistence_requests",
        request(&s, U1, U2, "9", "committed"),
    );
    let done = finish_with_floor(&s, "12");
    assert_eq!(
        (done.floors.max_sequence, done.floors.next_sequence),
        (9, 13)
    );
    let read = s.read().unwrap();
    assert_eq!(crate::journal::max_sequence(&*read).unwrap(), 12);
    drop(read);
    // Idempotent: a retry answers the stored receipt and moves nothing.
    assert_eq!(finish_with_floor(&s, "12"), done);
}

#[test]
fn a_sequence_floor_below_the_carried_requests_changes_nothing() {
    let s = store();
    put_one(
        &s,
        "persistence_requests",
        request(&s, U1, U2, "9", "committed"),
    );
    assert_eq!(finish_with_floor(&s, "3").floors.next_sequence, 10);
    // No request and a floor of 0 (a primary that never handed one out): the counter stays at its first value.
    let s = store();
    assert_eq!(finish_with_floor(&s, "0").floors.next_sequence, 1);
    // No request but a primary that handed out 4: the next one is 5.
    let s = store();
    assert_eq!(finish_with_floor(&s, "4").floors.next_sequence, 5);
}

#[test]
fn a_malformed_sequence_floor_is_invalid_argument_and_writes_nothing() {
    let s = store();
    ensure_brain(&s);
    for text in ["-1", "1.5", "", "x", "18446744073709551616"] {
        let e = code(s.carry_managed_finish_with_floor(SEED, RUN, None, Some(text)));
        assert!(e.starts_with("invalid_argument"), "{text:?}: {e}");
    }
    // The counter's last value cannot be raised past: refused, nothing written.
    let e = code(s.carry_managed_finish_with_floor(SEED, RUN, None, Some("18446744073709551615")));
    assert!(e.starts_with("invalid_argument"), "{e}");
    assert_eq!(finish(&s).floors.next_sequence, 1);
}

/// A store the managed carry filled with worktrees, a refresh and a sync marker: the backup of it restores.
fn carried_store_with_managed_records(worktree_state: &str) -> Store {
    let s = store();
    let mut worktree = worktree_row(&s, U1);
    worktree.insert("state".into(), Some(worktree_state.into()));
    put_one(&s, "persistence_worktrees", worktree);
    put_one(
        &s,
        "persistence_worktree_refreshes",
        full(
            &s,
            "persistence_worktree_refreshes",
            &[
                ("id", U5),
                ("worktree_id", U1),
                ("source_ids", "{default}"),
                ("principal_id", U2),
                ("owner_epoch", "4"),
                ("topology_generation", "2"),
                ("state", "completed"),
                ("old_head", "a"),
                ("target_head", "b"),
                ("upstream_ref", "origin/main"),
                ("preserved_uncommitted", "{x,y}"),
                ("outcome", "{}"),
                ("created_at", TS),
                ("updated_at", TS),
                ("barrier_sequence", "11"),
            ],
        ),
    );
    put_one(
        &s,
        "sync_wanted_markers",
        full(
            &s,
            "sync_wanted_markers",
            &[
                ("source_id", "default"),
                ("intent", "sync"),
                ("generation", "3"),
                ("first_due_at", TS),
                ("updated_at", TS),
                ("requested_by", "cli"),
                ("job_id", "7"),
            ],
        ),
    );
    finish(&s);
    s
}

#[test]
fn the_backup_of_a_carried_store_is_classified_but_names_its_managed_restore_blocker() {
    let s = carried_store_with_managed_records("active");
    // The records sit under `d 0x08` (notifier), `d 0x09` (worktrees) and `d 0x10` (refreshes).
    let mut tags = std::collections::BTreeSet::new();
    crate::kv::scan_prefix(
        &*s.read().unwrap(),
        &[keys::PERSISTENCE],
        false,
        &mut |k, _| {
            tags.insert(k[1]);
            true
        },
    )
    .unwrap();
    assert!(
        [0x08, 0x09, 0x10].iter().all(|t| tags.contains(t)),
        "{tags:?}"
    );
    let census = s.restore_census(&[]).unwrap();
    assert!(census.unclassified.is_empty(), "{:?}", census.unclassified);
    let blocker = census
        .blockers
        .iter()
        .find(|b| b.reason == "managed_restore_unsupported")
        .unwrap();
    assert_eq!(blocker.count, 4);
    for name in [
        "carry_state",
        "sync_wanted_markers",
        "persistence_worktrees",
        "persistence_worktree_refreshes",
    ] {
        assert!(blocker.detail.as_ref().unwrap().contains(name));
    }
}

#[test]
fn a_carried_worktree_that_was_recovering_refuses_restore_as_unsupported() {
    let s = carried_store_with_managed_records("recovering");
    let census = s.restore_census(&[]).unwrap();
    assert!(census.unclassified.is_empty(), "{:?}", census.unclassified);
    assert_eq!(census.recovery_records, 0);
    assert_eq!(
        census.blockers.iter().map(|b| b.reason).collect::<Vec<_>>(),
        ["managed_restore_unsupported"]
    );
}

/// A committed managed-sync receipt of worktree `U1` that completed at `completed`.
fn sync_receipt(s: &Store, id: &str, sequence: &str, completed: &str, intent: &str) -> SeedRow {
    let mut row = request(s, id, id, sequence, "committed");
    row.insert("worktree_id".into(), Some(U1.into()));
    row.insert("intent".into(), Some(intent.into()));
    row.insert("completed_at".into(), Some(completed.into()));
    row
}

const IMPORT_OF_RUN: &str = r#"{"kind":"managed_sync_import","runId":"run-1"}"#;
const LATER: &str = "2026-01-02 03:04:09+00";

/// A carried store holding two sync receipts of one worktree, the older at `TS` and the newer at `LATER`, and a
/// receipt of no worktree.
fn carried_store_with_sync_receipts(older: &str, newer: &str, open_run: bool) -> Store {
    let s = store();
    if open_run {
        put_one(
            &s,
            "op_checkpoints",
            full(
                &s,
                "op_checkpoints",
                &[
                    ("op", "managed-sync"),
                    ("fingerprint", "fp-1"),
                    ("completed_keys", r#"[{"runId":"run-1","done":false}]"#),
                    ("updated_at", TS),
                ],
            ),
        );
    }
    put_one(&s, "persistence_worktrees", worktree_row(&s, U1));
    put_one(
        &s,
        "persistence_requests",
        sync_receipt(&s, U2, "1", TS, older),
    );
    put_one(
        &s,
        "persistence_requests",
        sync_receipt(&s, U3, "2", LATER, newer),
    );
    let mut plain = request(&s, U4, U4, "3", "committed");
    plain.insert("completed_at".into(), Some(TS.into()));
    put_one(&s, "persistence_requests", plain);
    finish(&s);
    s
}

fn ids(rows: &Value) -> Vec<String> {
    rows.as_array()
        .unwrap()
        .iter()
        .map(|r| r["id"].as_str().unwrap().to_owned())
        .collect()
}

fn candidate_ids(s: &Store) -> Vec<String> {
    let rows = s
        .list_receipt_compaction_candidates(
            &["committed".to_owned()],
            "2999-01-01T00:00:00.000000Z",
            "100",
        )
        .unwrap();
    ids(&rows)
}

fn compactable_ids(s: &Store) -> Vec<String> {
    ids(&Value::Array(s.list_compactable_receipts(0.0).unwrap()))
}

#[test]
fn compaction_keeps_the_newest_sync_receipt_of_a_carried_worktree() {
    let s = carried_store_with_sync_receipts(IMPORT_OF_RUN, IMPORT_OF_RUN, false);
    // U3 is the worktree's newest committed sync receipt: kept. U2 (older) and U4 (no worktree) are listed.
    assert_eq!(candidate_ids(&s), vec![U2, U4]);
    assert_eq!(compactable_ids(&s), vec![U2, U4]);
}

#[test]
fn compaction_keeps_the_newest_checkpoint_receipt_in_the_preview_but_the_listing_only_when_it_names_a_run()
 {
    // The newest receipt names neither a run nor a pass: the preview still keeps it (its SQL has no such term).
    let s = carried_store_with_sync_receipts(
        IMPORT_OF_RUN,
        r#"{"kind":"managed_sync_checkpoint"}"#,
        false,
    );
    assert_eq!(candidate_ids(&s), vec![U2, U4]);
    // The listing is oldest completion first.
    assert_eq!(compactable_ids(&s), vec![U2, U4, U3]);
}

#[test]
fn compaction_keeps_a_receipt_of_a_run_whose_cursor_is_still_open() {
    let s = carried_store_with_sync_receipts(IMPORT_OF_RUN, IMPORT_OF_RUN, true);
    // Every receipt of the open run stays; the receipt of no run is still listed.
    assert_eq!(candidate_ids(&s), vec![U4]);
    assert_eq!(compactable_ids(&s), vec![U4]);
}

#[test]
fn ship_publication_rechecks_the_current_owner_epoch() {
    let s = owned_main_store(vec![], false);
    assert_eq!(finish(&s).floors.shared_publication, "off");
    s.accept_swap_fence(RUN).unwrap();
    s.accept_worktree_owner(U1, U3).unwrap();
    let check = crate::shared_skill_publication::SharedSkillPublicationCheck {
        source_id: "main".into(),
        incarnation: U6.into(),
        ..Default::default()
    };
    assert!(
        s.check_shared_skill_publication(&check).is_err(),
        "publication must not reuse the previous owner's protocol registration"
    );
}
