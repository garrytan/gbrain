//! The managed export (`carry/export.rs`): every `rows` relation reads back as the columns the carry reads, an export
//! carried into another store exports the same rows, a native write after the carry shows in the export, pages and
//! limits, the refusals, and that no swap fence state refuses a read.

use super::*;
use crate::error::INVALID_STATE;
use crate::swap_fence::SwapFenceState;

/// The first row of every `rows` relation, as a primary would hold it. `skill_bundles_enabled` is off, so finish keeps
/// the flag as carried and the export of the brain row equals the carried one.
fn fixture(s: &Store) -> Vec<(&'static str, SeedRow)> {
    let f = |relation: &'static str, set: &[(&str, &str)]| (relation, full(s, relation, set));
    vec![
        f(
            "persistence_worktrees",
            &[
                ("id", U1),
                ("owner_host_id", U2),
                ("owner_epoch", "4"),
                ("topology_generation", "2"),
                ("state", "active"),
                ("manifest", "{\"b\": 1, \"aa\": [true, null]}"),
                ("heartbeat_at", TS),
                ("created_at", TS),
            ],
        ),
        f(
            "persistence_host_bindings",
            &[
                ("worktree_id", U1),
                ("host_id", U2),
                ("local_path", "/l"),
                ("coordination_path", "/c"),
                ("git_durability", "enabled"),
            ],
        ),
        f(
            "persistence_source_bindings",
            &[
                ("source_id", "default"),
                ("source_incarnation", U6),
                ("worktree_id", U1),
                ("relative_path", "notes"),
                ("topology_generation", "2"),
            ],
        ),
        ("persistence_requests", request(s, U3, U4, "9", "running")),
        ("persistence_effects", effect(s, "12", U3, "git")),
        f(
            "persistence_counters",
            &[
                ("key", "k1"),
                ("outstanding_count", "1"),
                ("intent_bytes", "2"),
                ("lifetime_ids", "3"),
                ("terminal_bytes", "4"),
                ("recovery_bytes", "5"),
            ],
        ),
        f(
            "persistence_local_writers",
            &[
                ("id", U4),
                ("lane", "main"),
                ("credential_hash", "abc"),
                ("grant_ceiling", "{\"a\": 1}"),
                ("created_at", TS),
            ],
        ),
        ("persistence_topology_changes", change(s, U2, U3)),
        f(
            "persistence_worktree_refreshes",
            &[
                ("id", U5),
                ("worktree_id", U1),
                ("source_ids", "{default,\"two words\"}"),
                ("principal_id", U2),
                ("owner_epoch", "4"),
                ("topology_generation", "2"),
                ("state", "queued"),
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
        f(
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
        f(
            "op_checkpoints",
            &[
                ("op", "dream"),
                ("fingerprint", "fp"),
                ("completed_keys", "[\"a\"]"),
                ("updated_at", TS),
            ],
        ),
        f(
            "op_checkpoint_paths",
            &[
                ("op", "dream"),
                ("fingerprint", "fp"),
                ("path", "p/1"),
                ("created_at", TS),
            ],
        ),
        f(
            "persistence_brain",
            &[
                ("singleton", "1"),
                ("brain_id", U5),
                ("enabled", "t"),
                ("activated_at", TS),
                ("writer_protocol_floor", "1"),
                ("skill_bundles_enabled", "f"),
                ("writer_version_cutoff", TS),
                ("mode_epoch", "6"),
            ],
        ),
    ]
}

const ROWS_RELATIONS: usize = 13;

fn carried(s: &Store) -> Vec<(&'static str, SeedRow)> {
    let rows = fixture(s);
    assert_eq!(rows.len(), ROWS_RELATIONS);
    for (relation, row) in &rows {
        put_one(s, relation, row.clone());
    }
    finish(s);
    rows
}

fn export(s: &Store, relation: &str) -> CarryExport {
    s.carry_managed_export(relation, None, MAX_EXPORT)
        .unwrap_or_else(|e| panic!("{relation}: {}: {}", e.code, e.message))
}

const MAX_EXPORT: usize = super::super::export::MAX_EXPORT_ROWS;

fn col<'a>(row: &'a SeedRow, name: &str) -> Option<&'a str> {
    row.get(name)
        .unwrap_or_else(|| panic!("no column {name}"))
        .as_deref()
}

#[test]
fn every_rows_relation_exports_the_columns_the_carry_reads() {
    let s = store();
    let rows = carried(&s);
    for (relation, row) in &rows {
        let page = export(&s, relation);
        assert_eq!(
            (page.rows.len(), page.next.as_deref()),
            (1, None),
            "{relation}"
        );
        let got: Vec<&str> = page.rows[0].keys().map(String::as_str).collect();
        let mut want: Vec<&str> = row.keys().map(String::as_str).collect();
        if *relation == "op_checkpoint_paths" {
            want.retain(|c| *c != "created_at");
        }
        want.sort_unstable();
        assert_eq!(got, want, "{relation}");
    }
}

#[test]
fn the_columns_are_postgres_text() {
    let s = store();
    carried(&s);
    let w = &export(&s, "persistence_worktrees").rows[0];
    assert_eq!(col(w, "id"), Some(U1));
    assert_eq!(col(w, "owner_epoch"), Some("4"));
    assert_eq!(col(w, "manifest"), Some("{\"b\": 1, \"aa\": [true, null]}"));
    assert_eq!(col(w, "heartbeat_at"), Some("2026-01-02T03:04:05.500000Z"));
    let r = &export(&s, "persistence_requests").rows[0];
    assert_eq!(col(r, "state"), Some("running"));
    assert_eq!(col(r, "compacted"), Some("f"));
    assert_eq!(col(r, "page_id"), None);
    assert_eq!(col(r, "authority"), Some("{}"));
    assert_eq!(col(r, "topology_generation"), Some("3"));
    let f = &export(&s, "persistence_worktree_refreshes").rows[0];
    assert_eq!(col(f, "source_ids"), Some("{default,\"two words\"}"));
    assert_eq!(col(f, "preserved_uncommitted"), Some("{x,y}"));
    assert_eq!(col(f, "barrier_sequence"), Some("11"));
    let t = &export(&s, "persistence_topology_changes").rows[0];
    assert_eq!(col(t, "worktree_ids"), Some(format!("{{{U1}}}").as_str()));
    let m = &export(&s, "sync_wanted_markers").rows[0];
    // The primary's job ids are not carried, so a marker exports none.
    assert_eq!((col(m, "job_id"), col(m, "generation")), (None, Some("3")));
    let b = &export(&s, "persistence_brain").rows[0];
    assert_eq!(
        (col(b, "brain_id"), col(b, "enabled"), col(b, "mode_epoch")),
        (Some(U5), Some("t"), Some("6"))
    );
    assert_eq!(
        (
            col(b, "writer_protocol_floor"),
            col(b, "skill_bundles_enabled")
        ),
        (Some("1"), Some("f"))
    );
    assert_eq!(
        col(b, "writer_version_cutoff"),
        Some("2026-01-02T03:04:05.500000Z")
    );
}

#[test]
fn an_export_carried_into_another_store_exports_the_same_rows() {
    let a = store();
    let rows = carried(&a);
    let b = store();
    for (relation, original) in &rows {
        for mut row in export(&a, relation).rows {
            // A path has no record of its creation time; the carry still wants the column.
            if *relation == "op_checkpoint_paths" {
                row.insert("created_at".into(), original["created_at"].clone());
            }
            put_one(&b, relation, row);
        }
    }
    finish(&b);
    for (relation, _) in &rows {
        assert_eq!(
            export(&a, relation).rows,
            export(&b, relation).rows,
            "{relation}"
        );
    }
}

#[test]
fn a_native_write_after_the_carry_shows_in_the_export() {
    let s = store();
    carried(&s);
    let key = keys::request(U3);
    let mut record: Value =
        serde_json::from_slice(&s.read().unwrap().get(&key).unwrap().unwrap()).unwrap();
    record["state"] = json!("committed");
    let bytes = serde_json::to_vec(&record).unwrap();
    tamper(&s, |tx| tx.put(&key, &bytes));
    assert_eq!(
        col(&export(&s, "persistence_requests").rows[0], "state"),
        Some("committed")
    );
    // A row the carry never saw: a native counter.
    s.write(|tx| {
        crate::persistence::write_counter(
            tx,
            "k2",
            &crate::persistence::CounterRecord {
                outstanding_count: 8,
                ..Default::default()
            },
        )
    })
    .unwrap();
    let counters = export(&s, "persistence_counters").rows;
    let named: Vec<_> = counters.iter().map(|r| col(r, "key").unwrap()).collect();
    assert_eq!(named, ["k1", "k2"]);
    assert_eq!(col(&counters[1], "outstanding_count"), Some("8"));
}

#[test]
fn pages_follow_native_key_order_and_end_with_no_next() {
    let s = store();
    for n in 1..=5 {
        let key = format!("k{n}");
        put_one(
            &s,
            "persistence_counters",
            full(
                &s,
                "persistence_counters",
                &[
                    ("key", &key),
                    ("outstanding_count", "0"),
                    ("intent_bytes", "0"),
                    ("lifetime_ids", "0"),
                    ("terminal_bytes", "0"),
                    ("recovery_bytes", "0"),
                ],
            ),
        );
    }
    let mut seen = Vec::new();
    let mut after: Option<String> = None;
    let mut sizes = Vec::new();
    loop {
        let page = s
            .carry_managed_export("persistence_counters", after.as_deref(), 2)
            .unwrap();
        sizes.push(page.rows.len());
        seen.extend(page.rows.iter().map(|r| col(r, "key").unwrap().to_owned()));
        match page.next {
            Some(next) => after = Some(next),
            None => break,
        }
    }
    assert_eq!(sizes, [2, 2, 1]);
    assert_eq!(seen, ["k1", "k2", "k3", "k4", "k5"]);
    // A page of exactly the rows left has no next.
    let tail = s
        .carry_managed_export("persistence_counters", None, 5)
        .unwrap();
    assert_eq!((tail.rows.len(), tail.next), (5, None));
}

#[test]
fn a_limit_outside_the_bounds_a_bad_cursor_and_a_relation_with_no_records_are_refused() {
    let s = store();
    let refused = |r: Result<CarryExport>| {
        let e = r.expect_err("expected a refusal");
        assert_eq!(e.code, INVALID_ARGUMENT, "{}", e.message);
        e.message
    };
    refused(s.carry_managed_export("persistence_counters", None, 0));
    refused(s.carry_managed_export("persistence_counters", None, MAX_EXPORT + 1));
    refused(s.carry_managed_export("persistence_counters", Some("zz"), 10));
    refused(s.carry_managed_export("not_a_relation", None, 10));
    for derived in [
        "git_canonical_brain",
        "persistence_consumers",
        "persistence_writer_protocols",
    ] {
        let m = refused(s.carry_managed_export(derived, None, 10));
        assert!(m.contains("derived"), "{m}");
    }
    assert!(
        s.carry_managed_export("persistence_counters", None, MAX_EXPORT)
            .unwrap()
            .rows
            .is_empty()
    );
}

#[test]
fn a_column_the_record_does_not_hold_is_carry_export_incomplete() {
    let s = store();
    let spec = rows::spec("persistence_counters").unwrap();
    let row = json!({ "key": "k", "outstanding_count": 1, "intent_bytes": 2, "lifetime_ids": 3, "terminal_bytes": 4 });
    let e = match super::super::export::project(spec, &row, &[]) {
        Err(e) => e,
        Ok(_) => panic!("a row with no recovery_bytes was projected"),
    };
    assert_eq!(
        (e.code, e.message.as_str()),
        (
            INVALID_STATE,
            "carry_export_incomplete: persistence_counters.recovery_bytes"
        )
    );
    drop(s);
}

#[test]
fn no_swap_fence_state_refuses_an_export_and_an_export_changes_neither_the_fence_nor_the_rows() {
    let s = store();
    carried(&s);
    let before = export(&s, "persistence_requests");
    // Finish left the run's own fence up.
    let fenced = s.swap_fence().unwrap();
    assert_eq!(
        fenced.as_ref().map(|m| m.state),
        Some(SwapFenceState::Fenced)
    );
    assert_eq!(export(&s, "persistence_requests"), before);
    assert_eq!(s.swap_fence().unwrap(), fenced);
    s.accept_swap_fence(RUN).unwrap();
    let accepted = s.swap_fence().unwrap();
    assert_eq!(export(&s, "persistence_requests"), before);
    assert_eq!(s.swap_fence().unwrap(), accepted);
    assert_ne!(accepted, fenced);
}

#[test]
fn a_json_null_in_a_not_null_jsonb_column_exports_as_json_null_not_sql_null() {
    // `'null'::jsonb` in a NOT NULL column is a value: exported as SQL NULL, the old primary's upsert fails 23502.
    let s = store();
    let mut rows = fixture(&s);
    for (relation, row) in &mut rows {
        let column = match *relation {
            "persistence_local_writers" => "grant_ceiling",
            "persistence_requests" => "authority",
            "persistence_effects" => "data",
            _ => continue,
        };
        row.insert(column.into(), Some("null".into()));
    }
    for (relation, row) in &rows {
        put_one(&s, relation, row.clone());
    }
    finish(&s);
    for (relation, column) in [
        ("persistence_local_writers", "grant_ceiling"),
        ("persistence_requests", "authority"),
        ("persistence_effects", "data"),
    ] {
        assert_eq!(
            col(&export(&s, relation).rows[0], column),
            Some("null"),
            "{relation}.{column}"
        );
    }
    // A nullable jsonb column that holds SQL NULL still exports SQL NULL.
    assert_eq!(col(&export(&s, "persistence_requests").rows[0], "outcome"), None);
}

#[test]
fn c5_an_active_registered_owner_can_admit_and_run_a_skill_request() {
    let s = store();
    put_one(&s, "persistence_worktrees", full(&s, "persistence_worktrees", &[
        ("id", U1), ("owner_host_id", U2), ("owner_epoch", "4"),
        ("topology_generation", "1"), ("state", "active"), ("created_at", TS),
    ]));
    put_one(&s, "persistence_writer_protocols", protocol_row(&s, "4", "2"));
    let input = serde_json::from_value(json!({
        "principalKind": "local_cli", "principalId": "p1", "requestId": U3,
        "operation": "put_skill", "sourceId": "default",
        "sourceIncarnation": s.read_source_membership("default").unwrap().unwrap()["incarnation"],
        "slug": "skills/example", "digest": "d", "intent": {}, "authority": {},
        "intentBytes": 0, "terminalReservation": 0, "targetKind": "skill_bundle",
        "protocolVersion": 2, "admitterVersion": "v", "counterKeys": [], "state": "queued", "worktreeId": U1,
    })).unwrap();
    let inserted = s.insert_write_request(&input).unwrap();
    let stamp = serde_json::from_value(json!({
        "id": inserted["id"], "token": U4, "leaseMs": 1000, "phaseJson": "{}"
    })).unwrap();
    assert_eq!(s.stamp_write_claim(&stamp).unwrap().unwrap()["state"], "running");
}
