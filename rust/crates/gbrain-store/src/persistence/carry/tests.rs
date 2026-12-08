//! The managed carry: the plan, a round trip per relation through the native readers, the column and run guards,
//! deletes (with the effect id guard), clear, the digest algebra, finish (indexes, floors, checks, identity) and the
//! swap fence.

use super::*;
use crate::error::{ENGINE_SWAP_WRITE_FENCED, INVALID_ARGUMENT};
use crate::journal::Principal;
use crate::persistence::effects::{EffectRecord, effect_key};
use crate::persistence::topology::change_key;
use crate::seed::timestamp_us;
use crate::test_support::store;
use serde_json::{Value, json};

const SEED: &str = "seed-1";
const RUN: &str = "run-1";
const U1: &str = "11111111-1111-4111-8111-111111111111";
const U2: &str = "22222222-2222-4222-8222-222222222222";
const U3: &str = "33333333-3333-4333-8333-333333333333";
const U4: &str = "44444444-4444-4444-8444-444444444444";
const U5: &str = "55555555-5555-4555-8555-555555555555";
const U6: &str = "66666666-6666-4666-8666-666666666666";
const TS: &str = "2026-01-02 03:04:05.5+00";

fn us(text: &str) -> i64 {
    timestamp_us(text).unwrap()
}

/// A row of `relation`: every column NULL, then `set`.
fn full(store: &Store, relation: &str, set: &[(&str, &str)]) -> SeedRow {
    let plan = store.managed_carry_plan();
    let rel = plan
        .relations
        .iter()
        .find(|r| r.relation == relation)
        .unwrap();
    let mut row: SeedRow = rel
        .columns
        .iter()
        .map(|c| ((*c).to_owned(), None))
        .collect();
    for (k, v) in set {
        assert!(
            row.insert((*k).to_owned(), Some((*v).to_owned())).is_some(),
            "{relation} has no column {k}"
        );
    }
    row
}

/// The entry `row` derives (`derive.rs`): its sort key and digest, as hex. A row that has no sort key gets a made-up
/// entry, so the call under test refuses the row for its own reason.
fn entry_for(relation: &str, row: &SeedRow) -> DigestInput {
    let spec = rows::spec(relation).unwrap();
    match derive::sort_key(spec, row) {
        Ok(sort) => DigestInput {
            sort: to_hex(&sort),
            digest: to_hex(&derive::row_digest(row)),
        },
        Err(_) => DigestInput {
            sort: to_hex(b"x"),
            digest: to_hex(&[0; 32]),
        },
    }
}

/// The sort key `row` derives.
fn sort_bytes(relation: &str, row: &SeedRow) -> Vec<u8> {
    derive::sort_key(rows::spec(relation).unwrap(), row).unwrap()
}

/// The sort key (hex) `row` derives.
fn sort_of(relation: &str, row: &SeedRow) -> String {
    entry_for(relation, row).sort
}

fn put(s: &Store, relation: &str, rows: Vec<SeedRow>) -> Result<u64> {
    let digests: Vec<_> = rows.iter().map(|r| entry_for(relation, r)).collect();
    s.carry_managed_rows(SEED, RUN, relation, rows, &digests)
        .map(|r| r.stored)
}

fn put_one(s: &Store, relation: &str, row: SeedRow) {
    assert_eq!(put(s, relation, vec![row]).unwrap(), 1);
}

fn request(s: &Store, id: &str, request_id: &str, sequence: &str, state: &str) -> SeedRow {
    full(
        s,
        "persistence_requests",
        &[
            ("id", id),
            ("principal_kind", "local_cli"),
            ("principal_id", "p1"),
            ("request_id", request_id),
            ("operation", "put_page"),
            ("source_id", "default"),
            ("source_incarnation", U6),
            ("slug", "a"),
            ("digest", "d"),
            ("authority", "{}"),
            ("sequence", sequence),
            ("state", state),
            ("created_at", TS),
            ("updated_at", TS),
            ("topology_generation", "3"),
            ("compacted", "f"),
            ("publication_started", "f"),
            ("target_kind", "page"),
            ("protocol_version", "1"),
            ("preparation_attempts", "0"),
            ("transient_interruptions", "0"),
            ("intent_bytes", "0"),
            ("terminal_reservation", "0"),
            ("recovery_bytes", "0"),
        ],
    )
}

fn effect(s: &Store, id: &str, request_id: &str, kind: &str) -> SeedRow {
    full(
        s,
        "persistence_effects",
        &[
            ("id", id),
            ("request_id", request_id),
            ("kind", kind),
            ("data", "{}"),
            ("state", "queued"),
            ("updated_at", TS),
            ("next_attempt_at", TS),
            ("attempts", "0"),
            ("recovery_bytes", "0"),
        ],
    )
}

fn code<T: std::fmt::Debug>(r: Result<T>) -> String {
    let e = r.expect_err("expected a refusal");
    format!("{}: {}", e.code, e.message)
}

fn principal() -> Principal {
    Principal {
        kind: "local_cli".into(),
        id: "p1".into(),
    }
}

fn ensure_brain(s: &Store) {
    if rows_of(&*s.read().unwrap(), "persistence_brain")
        .unwrap()
        .is_empty()
    {
        let mut brain = brain_row_u5(s);
        brain.insert("brain_id".into(), Some(s.brain_id()));
        put_one(s, "persistence_brain", brain);
    }
}

fn finish(s: &Store) -> CarryFinish {
    ensure_brain(s);
    s.carry_managed_finish(SEED, RUN, None).unwrap()
}

#[test]
fn the_plan_names_every_relation_with_its_key_columns_and_how_it_is_carried() {
    let s = store();
    let plan = s.managed_carry_plan();
    assert_eq!(plan.version, 1);
    let names: Vec<_> = plan.relations.iter().map(|r| r.relation).collect();
    assert_eq!(names.len(), 16);
    let mut sorted = names.clone();
    sorted.sort();
    sorted.dedup();
    assert_eq!(sorted.len(), 16, "{names:?}");
    let derived: Vec<_> = plan
        .relations
        .iter()
        .filter(|r| r.carry == "derived")
        .map(|r| r.relation)
        .collect();
    assert_eq!(
        derived,
        [
            "git_canonical_brain",
            "persistence_writer_protocols",
            "persistence_consumers"
        ]
    );
    for r in &plan.relations {
        assert!(
            !r.key.is_empty() && r.key.iter().all(|k| r.columns.contains(k)),
            "{}",
            r.relation
        );
    }
    let key = |name: &str| {
        plan.relations
            .iter()
            .find(|r| r.relation == name)
            .unwrap()
            .key
    };
    assert_eq!(key("persistence_effects"), ["id"]);
    assert_eq!(key("op_checkpoint_paths"), ["op", "fingerprint", "path"]);
    assert_eq!(key("persistence_consumers"), ["host_id", "pid", "nonce"]);
    // Read only: the plan needs no seed and the store has none.
    assert_eq!(s.stored_seed_id().unwrap(), None);
    assert!(serde_json::to_value(&plan).unwrap()["relations"][0]["carry"].is_string());
}

#[test]
fn rows_become_the_records_the_native_readers_return() {
    let s = store();
    put_one(
        &s,
        "persistence_worktrees",
        full(
            &s,
            "persistence_worktrees",
            &[
                ("id", U1),
                ("owner_host_id", U2),
                ("owner_epoch", "4"),
                ("topology_generation", "2"),
                ("state", "active"),
                ("heartbeat_at", TS),
                ("created_at", TS),
            ],
        ),
    );
    put_one(
        &s,
        "persistence_host_bindings",
        full(
            &s,
            "persistence_host_bindings",
            &[
                ("worktree_id", U1),
                ("host_id", U2),
                ("local_path", "/l"),
                ("coordination_path", "/c"),
                ("git_durability", "enabled"),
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
                ("source_id", "default"),
                ("source_incarnation", U6),
                ("worktree_id", U1),
                ("relative_path", "notes"),
                ("topology_generation", "2"),
            ],
        ),
    );
    put_one(
        &s,
        "persistence_requests",
        request(&s, U3, U4, "9", "running"),
    );
    put_one(&s, "persistence_effects", effect(&s, "12", U3, "git"));
    put_one(
        &s,
        "persistence_counters",
        full(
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
        ),
    );
    put_one(
        &s,
        "persistence_topology_changes",
        full(
            &s,
            "persistence_topology_changes",
            &[
                ("id", U1),
                ("principal_id", U2),
                ("request_id", U3),
                ("digest", "d"),
                ("operation", "claim"),
                ("source_id", "default"),
                ("source_incarnation", U6),
                ("worktree_ids", &format!("{{{U1},{U2}}}")),
                ("state", "committed"),
                ("recovery_bytes", "0"),
                ("intent_bytes", "1"),
                ("terminal_bytes", "2"),
                ("created_at", TS),
                ("updated_at", TS),
            ],
        ),
    );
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
        "persistence_local_writers",
        full(
            &s,
            "persistence_local_writers",
            &[
                ("id", U4),
                ("lane", "main"),
                ("credential_hash", "abc"),
                ("grant_ceiling", "{\"a\": 1}"),
                ("created_at", TS),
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
    put_one(
        &s,
        "op_checkpoints",
        full(
            &s,
            "op_checkpoints",
            &[
                ("op", "dream"),
                ("fingerprint", "fp"),
                ("completed_keys", "[\"a\"]"),
                ("updated_at", TS),
            ],
        ),
    );
    put_one(
        &s,
        "op_checkpoint_paths",
        full(
            &s,
            "op_checkpoint_paths",
            &[
                ("op", "dream"),
                ("fingerprint", "fp"),
                ("path", "p/1"),
                ("created_at", TS),
            ],
        ),
    );
    put_one(
        &s,
        "persistence_brain",
        full(
            &s,
            "persistence_brain",
            &[
                ("singleton", "1"),
                ("brain_id", U5),
                ("enabled", "t"),
                ("activated_at", TS),
                ("writer_protocol_floor", "2"),
                ("skill_bundles_enabled", "f"),
                ("writer_version_cutoff", TS),
                ("mode_epoch", "6"),
            ],
        ),
    );

    // The request-id index is finish's: the store reads a request through it.
    finish(&s);
    let read = s.read().unwrap();
    let r = s.get_write_request(&principal(), U4).unwrap().unwrap();
    assert_eq!(
        (r["sequence"].as_u64(), r["state"].as_str()),
        (Some(9), Some("running")),
        "{r}"
    );
    assert_eq!(r["topology_generation"].as_i64(), Some(3));
    let e: crate::persistence::effects::EffectRecord =
        get_json(&*read, &crate::persistence::effects::effect_key(U3, "git"))
            .unwrap()
            .unwrap();
    assert_eq!(
        (e.id, e.state.as_str(), e.updated_at_us),
        (12, "queued", us(TS))
    );
    let c = super::super::read_counter(&*read, "k1").unwrap().unwrap();
    assert_eq!(
        (
            c.outstanding_count,
            c.intent_bytes,
            c.lifetime_ids,
            c.terminal_bytes,
            c.recovery_bytes
        ),
        (1, 2, 3, 4, 5)
    );
    let w = super::super::worktrees::worktree_in(&*read, U1)
        .unwrap()
        .unwrap();
    assert_eq!(
        (w["owner_host_id"].as_str(), w["state"].as_str()),
        (Some(U2), Some("active"))
    );
    let h = super::super::worktrees::host_binding_in(&*read, U1, U2)
        .unwrap()
        .unwrap();
    assert_eq!(
        (h["local_path"].as_str(), h["coordination_path"].as_str()),
        (Some("/l"), Some("/c"))
    );
    let sb: Value = get_json(
        &*read,
        &super::super::worktrees::source_binding_key("default"),
    )
    .unwrap()
    .unwrap();
    assert_eq!(
        (sb["worktree_id"].as_str(), sb["relative_path"].as_str()),
        (Some(U1), Some("notes"))
    );
    let t = super::super::topology::read_topology_change_in(&*read, U2, U3)
        .unwrap()
        .unwrap();
    assert_eq!(t["id"].as_str(), Some(U1));
    assert_eq!(t["worktree_ids"], json!([U1, U2]));
    let f = super::super::worktree_admission::read_refresh(&*read, U5)
        .unwrap()
        .unwrap();
    assert_eq!(
        (
            f.worktree_id.as_str(),
            f.source_ids.clone(),
            f.target_head.as_str()
        ),
        (U1, vec!["default".to_owned()], "b")
    );
    assert_eq!(f.extra["barrier_sequence"], json!("11"));
    assert_eq!(f.extra["preserved_uncommitted"], json!(["x", "y"]));
    let lw: Value = get_json(&*read, &keys::writer(U4)).unwrap().unwrap();
    assert_eq!(
        (lw["credential_hash"].as_str(), lw["lane"].as_str()),
        (Some("abc"), Some("main"))
    );
    let m: Value = get_json(
        &*read,
        &super::super::notifier::marker_key("default", "sync").unwrap(),
    )
    .unwrap()
    .unwrap();
    assert_eq!(
        // `job_id` is not carried: `minion_jobs` ids of the primary name no job here.
        (m["generation"].as_i64(), m["job_id"].as_i64()),
        (Some(3), None)
    );
    let o: crate::persistence::housekeeping::HousekeepingRow = get_json(
        &*read,
        &super::super::housekeeping::turn_key("dream", "fp").unwrap(),
    )
    .unwrap()
    .unwrap();
    assert_eq!((o.completed_keys, o.updated_at_us), (json!(["a"]), us(TS)));
    let mut path = super::super::op_checkpoint::paths_prefix("dream", "fp").unwrap();
    path.extend_from_slice(b"p/1");
    assert_eq!(read.get(&path).unwrap(), Some(Vec::new()));
    let mode: Value = get_json(&*read, &super::super::worktrees::brain_mode_key())
        .unwrap()
        .unwrap();
    assert_eq!(
        (mode["enabled"].as_bool(), mode["mode_epoch"].as_i64()),
        (Some(true), Some(6))
    );
    assert_eq!(
        crate::shared_skill_publication::publication_flag_in(&*read).unwrap(),
        (false, 2)
    );
}

#[test]
fn a_column_the_plan_does_not_name_or_a_row_leaves_out_refuses_the_call_naming_it() {
    let s = store();
    let mut unknown = full(&s, "persistence_counters", &[("key", "k")]);
    unknown.insert("surprise".into(), Some("1".into()));
    let e = code(put(&s, "persistence_counters", vec![unknown]));
    assert!(
        e.starts_with("invalid_argument") && e.contains("unknown column surprise"),
        "{e}"
    );
    let mut missing = full(&s, "persistence_counters", &[("key", "k")]);
    missing.remove("lifetime_ids");
    let e = code(put(&s, "persistence_counters", vec![missing]));
    assert!(
        e.starts_with("invalid_argument") && e.contains("missing column lifetime_ids"),
        "{e}"
    );
    // A NULL a column may not hold is refused naming it, and a good row ahead of the bad one is not kept.
    let good = full(
        &s,
        "persistence_counters",
        &[
            ("key", "ok"),
            ("outstanding_count", "0"),
            ("intent_bytes", "0"),
            ("lifetime_ids", "0"),
            ("terminal_bytes", "0"),
            ("recovery_bytes", "0"),
        ],
    );
    let bad = full(&s, "persistence_counters", &[("key", "bad")]);
    let ok_sort = sort_of("persistence_counters", &good);
    let e = code(put(&s, "persistence_counters", vec![good, bad]));
    assert!(
        e.contains("row 1") && e.contains("outstanding_count"),
        "{e}"
    );
    assert!(
        s.carry_managed_entries(SEED, "persistence_counters", std::slice::from_ref(&ok_sort))
            .is_err()
            || {
                s.carry_managed_entries(SEED, "persistence_counters", &[ok_sort])
                    .unwrap()[0]
                    .digest
                    .is_none()
            }
    );
    let e = code(put(&s, "persistence_nothing", vec![]));
    assert!(
        e.starts_with("invalid_argument") && e.contains("persistence_nothing"),
        "{e}"
    );
}

#[test]
fn digests_must_align_with_rows_and_be_hex_of_the_right_size() {
    let s = store();
    let row = full(
        &s,
        "git_canonical_brain",
        &[("singleton", "1"), ("strict_sources", "0")],
    );
    assert!(
        code(s.carry_managed_rows(SEED, RUN, "git_canonical_brain", vec![row.clone()], &[]))
            .contains("1 rows and 0 digests")
    );
    let short = DigestInput {
        sort: to_hex(b"a"),
        digest: "ab".into(),
    };
    assert!(
        code(s.carry_managed_rows(
            SEED,
            RUN,
            "git_canonical_brain",
            vec![row.clone()],
            &[short]
        ))
        .contains("32 bytes")
    );
    let odd = DigestInput {
        sort: "abc".into(),
        digest: to_hex(&[0; 32]),
    };
    assert!(
        code(s.carry_managed_rows(SEED, RUN, "git_canonical_brain", vec![row], &[odd]))
            .contains("lowercase hex")
    );
}

#[test]
fn a_run_id_other_than_the_first_writers_and_a_malformed_one_are_refused() {
    let s = store();
    let row = full(
        &s,
        "git_canonical_brain",
        &[("singleton", "1"), ("strict_sources", "0")],
    );
    put_one(&s, "git_canonical_brain", row.clone());
    let other = s.carry_managed_rows(
        SEED,
        "run-2",
        "git_canonical_brain",
        vec![row.clone()],
        &[entry_for("git_canonical_brain", &row)],
    );
    assert!(code(other).starts_with("invalid_state"));
    assert!(code(s.carry_managed_finish(SEED, "run-2", None)).starts_with("invalid_state"));
    assert!(
        code(s.carry_managed_delete(SEED, "run-2", "git_canonical_brain", &[]))
            .starts_with("invalid_state")
    );
    assert!(
        code(s.carry_managed_clear(SEED, "run-2", "git_canonical_brain"))
            .starts_with("invalid_state")
    );
    let bad = s.carry_managed_rows(
        SEED,
        "no good",
        "git_canonical_brain",
        vec![row.clone()],
        &[entry_for("git_canonical_brain", &row)],
    );
    assert!(code(bad).starts_with(INVALID_ARGUMENT));
    // The seed that owns the store is the only one that may carry or read.
    assert!(
        code(s.carry_managed_digest("seed-2", "git_canonical_brain")).starts_with("invalid_state")
    );
    assert!(
        code(s.carry_managed_entries("seed-2", "git_canonical_brain", &[]))
            .starts_with("invalid_state")
    );
}

#[test]
fn entries_and_the_relation_digest_follow_the_relation_digest_algebra() {
    let s = store();
    let sorts = ["a", "b", "ab"];
    let rows: Vec<_> = sorts
        .iter()
        .map(|k| {
            full(
                &s,
                "persistence_counters",
                &[
                    ("key", k),
                    ("outstanding_count", "0"),
                    ("intent_bytes", "0"),
                    ("lifetime_ids", "0"),
                    ("terminal_bytes", "0"),
                    ("recovery_bytes", "0"),
                ],
            )
        })
        .collect();
    let digests: Vec<_> = rows
        .iter()
        .map(|r| entry_for("persistence_counters", r))
        .collect();
    assert_eq!(put(&s, "persistence_counters", rows).unwrap(), 3);
    let got = s
        .carry_managed_digest(SEED, "persistence_counters")
        .unwrap();
    // The same sorts and digests in a seed relation of a second store hash to the same value.
    let reference = store();
    let config: Vec<_> = sorts
        .iter()
        .map(|k| {
            [("key", *k), ("value", "v")]
                .iter()
                .map(|(a, b)| ((*a).to_owned(), Some((*b).to_owned())))
                .collect::<SeedRow>()
        })
        .collect();
    reference
        .import_relation_with_digests(SEED, "config", config, &digests)
        .unwrap();
    let want = reference
        .relation_digest(SEED, "config", None, None)
        .unwrap();
    assert_eq!((got.rows, got.digest.clone()), (want.rows, want.digest));
    let entries = s
        .carry_managed_entries(
            SEED,
            "persistence_counters",
            &[
                digests[2].sort.clone(),
                to_hex(b"zz"),
                digests[0].sort.clone(),
            ],
        )
        .unwrap();
    assert_eq!(
        entries[0].digest.as_deref(),
        Some(digests[2].digest.as_str())
    );
    assert_eq!(entries[1].digest, None);
    assert_eq!(
        entries[2].digest.as_deref(),
        Some(digests[0].digest.as_str())
    );
    assert_eq!(entries[1].sort, to_hex(b"zz"));
    // The carry's entries are not the seed's: the seed digest of the same name is empty.
    let none = s.carry_managed_digest(SEED, "git_canonical_brain").unwrap();
    assert_eq!(none.rows, 0);
}

#[test]
fn a_delete_removes_the_record_and_the_entry_and_an_effect_delete_spares_a_row_that_took_its_key() {
    let s = store();
    let req = request(&s, U3, U4, "1", "committed");
    let req_sort = sort_of("persistence_requests", &req);
    put_one(&s, "persistence_requests", req);
    let (e1, e2) = (effect(&s, "1", U3, "git"), effect(&s, "2", U3, "git"));
    let (sort1, sort2) = (
        sort_of("persistence_effects", &e1),
        sort_of("persistence_effects", &e2),
    );
    put_one(&s, "persistence_effects", e1);
    // The primary deleted effect 1 and inserted effect 2 on the same (request, kind); the carry sees the insert first.
    put_one(&s, "persistence_effects", e2);
    let r = s
        .carry_managed_delete(SEED, RUN, "persistence_effects", &[sort1, to_hex(b"nope")])
        .unwrap();
    assert_eq!(r.deleted, 1);
    let read = s.read().unwrap();
    let kept: crate::persistence::effects::EffectRecord =
        get_json(&*read, &crate::persistence::effects::effect_key(U3, "git"))
            .unwrap()
            .unwrap();
    assert_eq!(
        kept.id, 2,
        "the delete of effect 1 removed effect 2's record"
    );
    drop(read);
    let r = s
        .carry_managed_delete(SEED, RUN, "persistence_effects", &[sort2])
        .unwrap();
    assert_eq!(r.deleted, 1);
    let read = s.read().unwrap();
    assert!(
        read.get(&crate::persistence::effects::effect_key(U3, "git"))
            .unwrap()
            .is_none()
    );
    drop(read);
    assert_eq!(
        s.carry_managed_digest(SEED, "persistence_effects")
            .unwrap()
            .rows,
        0
    );
    // A request delete takes the record away.
    s.carry_managed_delete(SEED, RUN, "persistence_requests", &[req_sort])
        .unwrap();
    assert!(s.get_write_request(&principal(), U4).unwrap().is_none());
}

#[test]
fn clear_removes_every_record_and_entry_of_a_relation_and_the_relation_can_be_carried_again() {
    let s = store();
    for id in [U1, U2].iter() {
        put_one(
            &s,
            "persistence_worktrees",
            full(
                &s,
                "persistence_worktrees",
                &[
                    ("id", id),
                    ("owner_host_id", U3),
                    ("owner_epoch", "1"),
                    ("topology_generation", "1"),
                    ("state", "active"),
                    ("heartbeat_at", TS),
                    ("created_at", TS),
                ],
            ),
        );
    }
    put_one(
        &s,
        "persistence_host_bindings",
        full(
            &s,
            "persistence_host_bindings",
            &[
                ("worktree_id", U1),
                ("host_id", U3),
                ("local_path", "/l"),
                ("coordination_path", "/c"),
            ],
        ),
    );
    assert_eq!(
        s.carry_managed_clear(SEED, RUN, "persistence_worktrees")
            .unwrap()
            .cleared,
        2
    );
    let read = s.read().unwrap();
    assert!(
        super::super::worktrees::worktree_in(&*read, U1)
            .unwrap()
            .is_none()
    );
    assert!(
        super::super::worktrees::worktree_in(&*read, U2)
            .unwrap()
            .is_none()
    );
    // Another relation's records are untouched.
    assert!(
        super::super::worktrees::host_binding_in(&*read, U1, U3)
            .unwrap()
            .is_some()
    );
    drop(read);
    assert_eq!(
        s.carry_managed_digest(SEED, "persistence_worktrees")
            .unwrap()
            .rows,
        0
    );
    assert_eq!(
        s.carry_managed_digest(SEED, "persistence_host_bindings")
            .unwrap()
            .rows,
        1
    );
    assert_eq!(
        s.carry_managed_clear(SEED, RUN, "persistence_worktrees")
            .unwrap()
            .cleared,
        0
    );
    // Derived relations clear their entries too; the plan's other names still work.
    put_one(
        &s,
        "git_canonical_brain",
        full(
            &s,
            "git_canonical_brain",
            &[("singleton", "1"), ("strict_sources", "0")],
        ),
    );
    assert_eq!(
        s.carry_managed_clear(SEED, RUN, "git_canonical_brain")
            .unwrap()
            .cleared,
        1
    );
    assert!(
        code(s.carry_managed_clear(SEED, RUN, "persistence_nothing"))
            .starts_with("invalid_argument")
    );
    put_one(
        &s,
        "persistence_worktrees",
        full(
            &s,
            "persistence_worktrees",
            &[
                ("id", U1),
                ("owner_host_id", U3),
                ("owner_epoch", "1"),
                ("topology_generation", "1"),
                ("state", "retired"),
                ("heartbeat_at", TS),
                ("created_at", TS),
            ],
        ),
    );
    let read = s.read().unwrap();
    assert_eq!(
        super::super::worktrees::worktree_in(&*read, U1)
            .unwrap()
            .unwrap()["state"],
        "retired"
    );
}

#[test]
fn finish_rebuilds_the_request_indexes_counters_and_sequence_floor_and_answers_a_second_call_the_same()
 {
    let s = store();
    put_one(
        &s,
        "persistence_requests",
        request(&s, U1, U2, "5", "queued"),
    );
    put_one(
        &s,
        "persistence_requests",
        request(&s, U3, U4, "9", "committed"),
    );
    put_one(
        &s,
        "persistence_requests",
        request(&s, U5, U6, "7", "running"),
    );
    put_one(&s, "persistence_effects", effect(&s, "4", U1, "git"));
    put_one(&s, "persistence_effects", effect(&s, "10", U3, "git"));
    let first = finish(&s);
    let f = &first.floors;
    assert_eq!(
        (f.requests, f.max_sequence, f.next_sequence, f.outstanding),
        (3, 9, 10, 2)
    );
    assert_eq!((f.effects, f.max_effect_id), (2, 10));
    assert_eq!(first.relations.len(), 16);
    let rel = |name: &str| first.relations.iter().find(|r| r.relation == name).unwrap();
    assert_eq!(rel("persistence_requests").rows, 3);
    assert_eq!(
        rel("persistence_requests").digest,
        s.carry_managed_digest(SEED, "persistence_requests")
            .unwrap()
            .digest
    );
    assert_eq!(rel("persistence_consumers").rows, 0);
    let out = s.journal_outstanding().unwrap();
    assert_eq!(out["brain"], 2, "{out}");
    assert_eq!(out["principals"]["principal:local_cli:p1"], 2, "{out}");
    // The request-id index finds each carried request, and the next admission is above the floor.
    assert!(s.get_write_request(&principal(), U2).unwrap().is_some());
    let read = s.read().unwrap();
    assert_eq!(crate::journal::max_sequence(&*read).unwrap(), 9);
    drop(read);
    let version = s.commit_version().unwrap();
    let second = finish(&s);
    assert_eq!(second, first);
    // Idempotent in bytes too: the same records are written again.
    let again = s.commit_version().unwrap();
    assert!(again >= version);
    assert_eq!(s.journal_outstanding().unwrap(), out);
    // A request that was terminal when carried and a later `finish` after a carried change recount.
    put_one(
        &s,
        "persistence_requests",
        request(&s, U5, U6, "7", "committed"),
    );
    assert_eq!(finish(&s).floors.outstanding, 1);
    assert_eq!(s.journal_outstanding().unwrap()["brain"], 1);
}

#[test]
fn finish_refuses_what_the_primary_keys_and_foreign_keys_would() {
    // Two requests on one sequence.
    let s = store();
    ensure_brain(&s);
    put_one(
        &s,
        "persistence_requests",
        request(&s, U1, U2, "5", "queued"),
    );
    put_one(
        &s,
        "persistence_requests",
        request(&s, U3, U4, "5", "queued"),
    );
    let e = code(s.carry_managed_finish(SEED, RUN, None));
    assert!(
        e.starts_with("constraint_violation") && e.contains("sequence"),
        "{e}"
    );
    assert_eq!(
        s.journal_outstanding().unwrap()["brain"],
        0,
        "a refused finish wrote nothing"
    );
    // Two requests with one (principal, request id).
    let s = store();
    ensure_brain(&s);
    put_one(
        &s,
        "persistence_requests",
        request(&s, U1, U2, "5", "queued"),
    );
    put_one(
        &s,
        "persistence_requests",
        request(&s, U3, U2, "6", "queued"),
    );
    let e = code(s.carry_managed_finish(SEED, RUN, None));
    assert!(
        e.starts_with("constraint_violation") && e.contains("share one request key"),
        "{e}"
    );
    // Two effects on one id, and an effect whose request was not carried.
    let s = store();
    ensure_brain(&s);
    put_one(
        &s,
        "persistence_requests",
        request(&s, U1, U2, "1", "queued"),
    );
    put_one(&s, "persistence_effects", effect(&s, "3", U1, "git"));
    // The carry itself moves a row's record when its key changes, so a second record of id 3 is put in by hand.
    tamper(&s, |tx| {
        let mut second: EffectRecord = get_json(&*tx, &effect_key(U1, "git"))?.unwrap();
        second.kind = "other".into();
        put_json(tx, &effect_key(U1, "other"), &second)
    });
    let e = code(s.carry_managed_finish(SEED, RUN, None));
    assert!(
        e.starts_with("constraint_violation") && e.contains("persistence_effects_pkey"),
        "{e}"
    );
    let s = store();
    ensure_brain(&s);
    put_one(&s, "persistence_effects", effect(&s, "3", U5, "git"));
    let e = code(s.carry_managed_finish(SEED, RUN, None));
    assert!(
        e.starts_with("constraint_violation") && e.contains("request_id_fkey"),
        "{e}"
    );
    // Two local writers on one credential hash.
    let s = store();
    ensure_brain(&s);
    for (id, _sort) in [(U1, "l1"), (U2, "l2")] {
        put_one(
            &s,
            "persistence_local_writers",
            full(
                &s,
                "persistence_local_writers",
                &[
                    ("id", id),
                    ("lane", "m"),
                    ("credential_hash", "same"),
                    ("grant_ceiling", "{}"),
                    ("created_at", TS),
                ],
            ),
        );
    }
    let e = code(s.carry_managed_finish(SEED, RUN, None));
    assert!(
        e.starts_with("constraint_violation") && e.contains("credential_hash"),
        "{e}"
    );
}

#[test]
fn derived_relations_are_checked_against_the_records_they_stand_for() {
    // Strict sources: the primary counts one Git-canonical source, the carried sources hold none.
    let s = store();
    ensure_brain(&s);
    put_one(
        &s,
        "git_canonical_brain",
        full(
            &s,
            "git_canonical_brain",
            &[("singleton", "1"), ("strict_sources", "1")],
        ),
    );
    let e = code(s.carry_managed_finish(SEED, RUN, None));
    assert!(
        e.starts_with("invalid_state") && e.contains("strict_sources is 1"),
        "{e}"
    );
    put_one(
        &s,
        "git_canonical_brain",
        full(
            &s,
            "git_canonical_brain",
            &[("singleton", "1"), ("strict_sources", "0")],
        ),
    );
    assert_eq!(
        finish(&s)
            .relations
            .iter()
            .find(|r| r.relation == "git_canonical_brain")
            .unwrap()
            .rows,
        1
    );
    // A registered writer protocol names a worktree that was not carried.
    let s = store();
    ensure_brain(&s);
    let protocol = full(
        &s,
        "persistence_writer_protocols",
        &[
            ("worktree_id", U1),
            ("host_id", U2),
            ("owner_epoch", "1"),
            ("protocol_version", "2"),
            ("registered_at", TS),
        ],
    );
    put_one(&s, "persistence_writer_protocols", protocol.clone());
    let e = code(s.carry_managed_finish(SEED, RUN, None));
    assert!(
        e.starts_with("constraint_violation") && e.contains("worktree_id_fkey"),
        "{e}"
    );
    put_one(
        &s,
        "persistence_worktrees",
        full(
            &s,
            "persistence_worktrees",
            &[
                ("id", U1),
                ("owner_host_id", U2),
                ("owner_epoch", "1"),
                ("topology_generation", "1"),
                ("state", "active"),
                ("heartbeat_at", TS),
                ("created_at", TS),
            ],
        ),
    );
    assert_eq!(
        finish(&s)
            .relations
            .iter()
            .find(|r| r.relation == "persistence_writer_protocols")
            .unwrap()
            .rows,
        1
    );
    // A protocol version the table's CHECK refuses.
    let mut bad = protocol;
    bad.insert("protocol_version".into(), Some("3".into()));
    assert!(code(put(&s, "persistence_writer_protocols", vec![bad])).contains("protocol_version"));
}

#[test]
fn finish_adopts_the_carried_brain_identity_and_writer_version_cutoff_and_does_so_once() {
    let s = store();
    let before = s.brain_id();
    assert_ne!(before, U5);
    put_one(
        &s,
        "persistence_brain",
        full(
            &s,
            "persistence_brain",
            &[
                ("singleton", "1"),
                ("brain_id", U5),
                ("enabled", "f"),
                ("writer_protocol_floor", "1"),
                ("skill_bundles_enabled", "f"),
                ("writer_version_cutoff", "2025-03-04 05:06:07+00"),
                ("mode_epoch", "0"),
            ],
        ),
    );
    // Nothing moves before finish: the row is held, the identity is the store's own.
    assert_eq!(s.brain_id(), before);
    let first = finish(&s);
    assert_eq!(first.floors.brain_id, U5);
    assert_eq!(s.brain_id(), U5);
    assert_eq!(
        s.read_writer_version_cutoff().unwrap().as_deref(),
        Some(crate::env::iso(us("2025-03-04 05:06:07+00")).as_str())
    );
    let read = s.read().unwrap();
    let format: StoredFormat = get_json(&*read, &keys::meta("format")).unwrap().unwrap();
    assert_eq!(
        (format.brain_id.as_str(), format.rotated_from.as_deref()),
        (U5, Some(before.as_str()))
    );
    drop(read);
    // Again: the identity stays and `rotated_from` still names the store's original id.
    assert_eq!(finish(&s), first);
    let read = s.read().unwrap();
    let format: StoredFormat = get_json(&*read, &keys::meta("format")).unwrap().unwrap();
    assert_eq!(format.rotated_from.as_deref(), Some(before.as_str()));
    // The floor the row carried is the shared-publication default, so no flag record is stored.
    assert_eq!(
        crate::shared_skill_publication::publication_flag_in(&*read).unwrap(),
        (false, 1)
    );
}

#[test]
fn carry_writes_are_refused_under_a_fenced_swap_marker_and_work_again_after_release() {
    let s = store();
    let row = full(
        &s,
        "git_canonical_brain",
        &[("singleton", "1"), ("strict_sources", "0")],
    );
    put_one(&s, "git_canonical_brain", row.clone());
    s.install_swap_fence("fence-run").unwrap();
    let fenced = |e: String| assert!(e.starts_with(ENGINE_SWAP_WRITE_FENCED), "{e}");
    fenced(code(s.carry_managed_rows(
        SEED,
        RUN,
        "git_canonical_brain",
        vec![row.clone()],
        &[entry_for("git_canonical_brain", &row)],
    )));
    fenced(code(s.carry_managed_delete(
        SEED,
        RUN,
        "git_canonical_brain",
        &[sort_of("git_canonical_brain", &row)],
    )));
    fenced(code(s.carry_managed_clear(
        SEED,
        RUN,
        "git_canonical_brain",
    )));
    fenced(code(s.carry_managed_finish(SEED, RUN, None)));
    // Reads and the plan go through, and nothing changed.
    assert_eq!(
        s.carry_managed_digest(SEED, "git_canonical_brain")
            .unwrap()
            .rows,
        1
    );
    assert_eq!(s.managed_carry_plan().relations.len(), 16);
    s.release_swap_fence("fence-run").unwrap();
    assert_eq!(
        s.carry_managed_clear(SEED, RUN, "git_canonical_brain")
            .unwrap()
            .cleared,
        1
    );
    put_one(&s, "git_canonical_brain", row);
    finish(&s);
}

fn worktree_row(s: &Store, id: &str) -> SeedRow {
    full(
        s,
        "persistence_worktrees",
        &[
            ("id", id),
            ("owner_epoch", "1"),
            ("topology_generation", "1"),
            ("state", "active"),
            ("created_at", TS),
        ],
    )
}

/// A native write that got in before the run's fence (finish installs it): the helper lifts the run's own `fenced`
/// marker first, so the write stands for one that landed ahead of it.
fn tamper(s: &Store, mut f: impl FnMut(&mut dyn KvWrite) -> Result<()>) {
    if s.swap_fence()
        .unwrap()
        .is_some_and(|m| m.run_id == RUN && m.state == crate::swap_fence::SwapFenceState::Fenced)
    {
        s.release_swap_fence(RUN).unwrap();
    }
    s.write_as(seed_trust(), |tx| f(tx)).unwrap();
}

#[test]
fn finish_refuses_an_entry_whose_native_record_is_gone() {
    let s = store();
    put_one(&s, "persistence_worktrees", worktree_row(&s, U1));
    let req = request(&s, U2, U3, "1", "queued");
    let req_sort = sort_of("persistence_requests", &req);
    put_one(&s, "persistence_requests", req);
    // The records are there: finish agrees.
    finish(&s);
    tamper(&s, |tx| tx.delete(&keys::request(U2)));
    let e = code(s.carry_managed_finish(SEED, RUN, None));
    assert!(
        e.starts_with("invalid_state: carry_native_mismatch: persistence_requests: 1 digest entries, 0 native records")
            && e.contains(&format!("the entry with sort {} has no native record", req_sort)),
        "{e}"
    );
    // The other relation is untouched and its records still read.
    assert!(s.read_worktree_owner(U1).unwrap().is_some());
}

#[test]
fn finish_refuses_a_native_record_no_digest_entry_names() {
    let s = store();
    let w1 = sort_of("persistence_worktrees", &worktree_row(&s, U1));
    let w2 = sort_bytes("persistence_worktrees", &worktree_row(&s, U2));
    put_one(&s, "persistence_worktrees", worktree_row(&s, U1));
    put_one(&s, "persistence_worktrees", worktree_row(&s, U2));
    finish(&s);
    // The entry of one row goes (a delete that took the entry and not the record): the record is a stray.
    tamper(&s, |tx| tx.delete(&entry_key("persistence_worktrees", &w2)));
    let e = code(s.carry_managed_finish(SEED, RUN, None));
    assert!(
        e.starts_with("invalid_state: carry_native_mismatch: persistence_worktrees: 1 digest entries, 2 native records")
            && e.contains("has no digest entry"),
        "{e}"
    );
    // A carried delete takes the record and the entry of w1; w2's stray record stays and still refuses.
    s.carry_managed_delete(SEED, RUN, "persistence_worktrees", &[w1])
        .unwrap();
    assert!(
        code(s.carry_managed_finish(SEED, RUN, None))
            .contains("0 digest entries, 1 native records")
    );
    // Once the stray record is gone the relation is whole again.
    tamper(&s, |tx| {
        tx.delete(&super::super::worktrees::worktree_key(
            &U2.to_ascii_lowercase(),
        ))
    });
    finish(&s);
}

#[test]
fn finish_checks_the_brain_mode_record_and_the_counts_of_a_relation_with_no_rows() {
    let s = store();
    let brain = || {
        full(
            &s,
            "persistence_brain",
            &[
                ("singleton", "1"),
                ("brain_id", U5),
                ("enabled", "t"),
                ("writer_protocol_floor", "1"),
                ("skill_bundles_enabled", "f"),
                ("writer_version_cutoff", "2025-03-04 05:06:07+00"),
                ("mode_epoch", "2"),
            ],
        )
    };
    put_one(&s, "persistence_brain", brain());
    tamper(&s, |tx| {
        tx.delete(&super::super::worktrees::brain_mode_key())
    });
    let e = code(s.carry_managed_finish(SEED, RUN, None));
    assert!(
        e.starts_with("invalid_state: carry_native_mismatch: persistence_brain: 1 digest entries, 0 native records"),
        "{e}"
    );
    // A native record of a relation the primary has no row for refuses too.
    let s = store();
    ensure_brain(&s);
    put_one(&s, "persistence_worktrees", worktree_row(&s, U1));
    tamper(&s, |tx| {
        put_json(
            tx,
            &super::super::worktrees::source_binding_key("s"),
            &json!({"source_id": "s"}),
        )
    });
    let e = code(s.carry_managed_finish(SEED, RUN, None));
    assert!(
        e.starts_with("invalid_state: carry_native_mismatch: persistence_source_bindings: 0 digest entries, 1 native records"),
        "{e}"
    );
}

#[test]
fn an_entry_that_is_not_the_one_its_row_derives_is_refused_and_nothing_is_kept() {
    let s = store();
    let (w1, w2) = (worktree_row(&s, U1), worktree_row(&s, U2));
    let (e1, e2) = (
        entry_for("persistence_worktrees", &w1),
        entry_for("persistence_worktrees", &w2),
    );
    // The row of worktree 1 with worktree 2's sort key and digest: the pairing finish could not catch.
    let e = code(s.carry_managed_rows(
        SEED,
        RUN,
        "persistence_worktrees",
        vec![w1.clone(), w2.clone()],
        &[e2.clone(), e1.clone()],
    ));
    assert!(
        e.starts_with("invalid_argument: carry_entry_mismatch: persistence_worktrees")
            && e.contains("sort key")
            && e.contains("row 0"),
        "{e}"
    );
    // The right sort key with another row's digest.
    let e = code(s.carry_managed_rows(
        SEED,
        RUN,
        "persistence_worktrees",
        vec![w1.clone()],
        &[DigestInput {
            sort: e1.sort.clone(),
            digest: e2.digest.clone(),
        }],
    ));
    assert!(
        e.starts_with("invalid_argument: carry_entry_mismatch") && e.contains("digest"),
        "{e}"
    );
    // A digest of a different value of the same column.
    let mut changed = w1.clone();
    changed.insert("state".into(), Some("retired".into()));
    assert!(
        code(s.carry_managed_rows(
            SEED,
            RUN,
            "persistence_worktrees",
            vec![changed],
            std::slice::from_ref(&e1)
        ))
        .contains("carry_entry_mismatch")
    );
    // Refused before the store was claimed: it holds no entry and no record.
    assert!(
        s.carry_managed_digest(SEED, "persistence_worktrees")
            .is_err()
    );
    assert!(s.read_worktree_owner(U1).unwrap().is_none());
    // The right entries are taken.
    assert_eq!(put(&s, "persistence_worktrees", vec![w1, w2]).unwrap(), 2);
}

#[test]
fn two_rows_of_one_call_that_share_a_sort_key_and_hold_different_native_records_are_refused() {
    let s = store();
    put_one(
        &s,
        "persistence_requests",
        request(&s, U3, U4, "1", "committed"),
    );
    // Effects 1 and 1 on different (request, kind): one SQL key, two native keys.
    let a = effect(&s, "1", U3, "git");
    let b = effect(&s, "1", U3, "notify");
    assert_eq!(
        sort_of("persistence_effects", &a),
        sort_of("persistence_effects", &b)
    );
    let e = code(put(&s, "persistence_effects", vec![a.clone(), b]));
    assert!(
        e.starts_with("invalid_argument: carry_entry_mismatch: persistence_effects")
            && e.contains("share the sort key"),
        "{e}"
    );
    assert_eq!(
        s.carry_managed_digest(SEED, "persistence_effects")
            .unwrap()
            .rows,
        0
    );
    // The same row twice is one row.
    assert_eq!(
        put(&s, "persistence_effects", vec![a.clone(), a]).unwrap(),
        2
    );
    assert_eq!(
        s.carry_managed_digest(SEED, "persistence_effects")
            .unwrap()
            .rows,
        1
    );
}

fn change(s: &Store, principal: &str, request: &str) -> SeedRow {
    full(
        s,
        "persistence_topology_changes",
        &[
            ("id", U1),
            ("principal_id", principal),
            ("request_id", request),
            ("digest", "d"),
            ("operation", "claim"),
            ("source_id", "default"),
            ("source_incarnation", U6),
            ("worktree_ids", &format!("{{{U1}}}")),
            ("state", "committed"),
            ("recovery_bytes", "0"),
            ("intent_bytes", "1"),
            ("terminal_bytes", "2"),
            ("created_at", TS),
            ("updated_at", TS),
        ],
    )
}

fn native_count(s: &Store, relation: &str) -> usize {
    let read = s.read().unwrap();
    let mut n = 0;
    crate::kv::scan_prefix(
        &*read,
        &(native(relation).unwrap().prefix)().unwrap(),
        false,
        &mut |_, _| {
            n += 1;
            true
        },
    )
    .unwrap();
    n
}

#[test]
fn a_row_whose_native_key_changes_under_one_sql_key_takes_its_old_record_away() {
    // Effect 12 moves from (request, git) to (request, notify): same SQL key, a new native key.
    let s = store();
    put_one(
        &s,
        "persistence_requests",
        request(&s, U3, U4, "1", "committed"),
    );
    put_one(&s, "persistence_effects", effect(&s, "12", U3, "git"));
    put_one(&s, "persistence_effects", effect(&s, "12", U3, "notify"));
    assert_eq!(native_count(&s, "persistence_effects"), 1);
    let read = s.read().unwrap();
    assert!(
        read.get(&effect_key(U3, "git")).unwrap().is_none(),
        "the old record stayed"
    );
    assert!(read.get(&effect_key(U3, "notify")).unwrap().is_some());
    drop(read);
    // Finish agrees, and clear leaves no orphan.
    finish(&s);
    s.carry_managed_clear(SEED, RUN, "persistence_effects")
        .unwrap();
    assert_eq!(native_count(&s, "persistence_effects"), 0);
    // A record that another effect took over in the meantime is spared (the id guard).
    put_one(&s, "persistence_effects", effect(&s, "20", U3, "git"));
    put_one(&s, "persistence_effects", effect(&s, "21", U3, "git"));
    put_one(&s, "persistence_effects", effect(&s, "20", U3, "notify"));
    let read = s.read().unwrap();
    let kept: EffectRecord = get_json(&*read, &effect_key(U3, "git")).unwrap().unwrap();
    assert_eq!(kept.id, 21, "effect 20's move removed effect 21's record");
    drop(read);

    // Topology change U1 moves from (p1, r1) to (p1, r2).
    let s = store();
    put_one(&s, "persistence_topology_changes", change(&s, U2, U3));
    put_one(&s, "persistence_topology_changes", change(&s, U2, U4));
    assert_eq!(native_count(&s, "persistence_topology_changes"), 1);
    let read = s.read().unwrap();
    assert!(read.get(&change_key(U2, U3)).unwrap().is_none());
    assert!(read.get(&change_key(U2, U4)).unwrap().is_some());
    drop(read);
    finish(&s);
    s.carry_managed_clear(SEED, RUN, "persistence_topology_changes")
        .unwrap();
    assert_eq!(native_count(&s, "persistence_topology_changes"), 0);
}

fn fence_accepted(s: &Store) {
    // Finish installs the run's own fence; the accept is the run's.
    s.install_swap_fence(RUN).unwrap();
    s.accept_swap_fence(RUN).unwrap();
}

#[test]
fn carry_mutations_are_sealed_once_the_swap_fence_is_accepted_and_a_finish_retry_returns_its_receipt()
 {
    let s = store();
    let w1 = worktree_row(&s, U1);
    put_one(&s, "persistence_worktrees", w1.clone());
    put_one(
        &s,
        "persistence_requests",
        request(&s, U3, U4, "1", "queued"),
    );
    let receipt = finish(&s);
    fence_accepted(&s);
    let sealed = |e: String| {
        assert!(
            e.starts_with("invalid_state: carry_sealed"),
            "expected a sealed refusal, got {e}"
        );
    };
    // A replayed pre-copy batch must not restore a request a native writer has moved on.
    sealed(code(s.carry_managed_rows(
        SEED,
        RUN,
        "persistence_requests",
        vec![request(&s, U3, U4, "1", "queued")],
        &[entry_for(
            "persistence_requests",
            &request(&s, U3, U4, "1", "queued"),
        )],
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
        "persistence_worktrees",
    )));
    // Nothing changed, and the finish retry returns the receipt it stored.
    assert!(s.read_worktree_owner(U1).unwrap().is_some());
    assert_eq!(finish(&s), receipt);
    // Another run's finish is still refused by the run claim.
    assert!(code(s.carry_managed_finish(SEED, "run-2", None)).starts_with("invalid_state"));
}

#[test]
fn acceptance_requires_a_new_finish_after_a_carry_write_voids_the_receipt() {
    let s = store();
    put_one(&s, "persistence_worktrees", worktree_row(&s, U1));
    finish(&s);
    put_one(&s, "persistence_worktrees", worktree_row(&s, U2));
    let e = code(s.accept_swap_fence(RUN));
    assert!(e.starts_with("invalid_state"), "{e}");
    let receipt = finish(&s);
    fence_accepted(&s);
    assert_eq!(finish(&s), receipt);
}

fn brain_with_skills(s: &Store) -> SeedRow {
    full(
        s,
        "persistence_brain",
        &[
            ("singleton", "1"),
            ("brain_id", U5),
            ("enabled", "t"),
            ("activated_at", TS),
            ("writer_protocol_floor", "2"),
            ("skill_bundles_enabled", "t"),
            ("writer_version_cutoff", TS),
            ("mode_epoch", "6"),
        ],
    )
}

fn protocol_row(s: &Store, epoch: &str, version: &str) -> SeedRow {
    full(
        s,
        "persistence_writer_protocols",
        &[
            ("worktree_id", U1),
            ("host_id", U2),
            ("owner_epoch", epoch),
            ("protocol_version", version),
            ("registered_at", TS),
        ],
    )
}

#[test]
fn enabled_shared_skill_carry_refuses_and_disabled_topology_stays_supported() {
    let s = store();
    // The seed has copied the sources before the carry begins; the carry claims the store the seed owns.
    let incarnation = U6;
    let source: SeedRow = [
        ("id", "main"),
        ("name", "main"),
        ("local_path", "/p"),
        ("config", "{}"),
        ("incarnation", incarnation),
        ("created_at", TS),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_owned(), Some(v.to_owned())))
    .collect();
    s.import_relation(SEED, "sources", vec![source]).unwrap();
    // Worktree 1 is owned by host 2 at epoch 2 and carries source `main`.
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
                ("source_incarnation", incarnation),
                ("worktree_id", U1),
                ("relative_path", "."),
                ("topology_generation", "1"),
            ],
        ),
    );
    let mut brain = brain_with_skills(&s);
    put_one(&s, "persistence_brain", brain.clone());
    // An enabled carried row is outside the native engine's capability and refuses before identity or fence writes.
    let before_identity = s.brain_id();
    let e = code(s.carry_managed_finish(SEED, RUN, None));
    assert!(
        e.starts_with("engine_capability_missing: persistence_brain singleton 1:"),
        "{e}"
    );
    assert_eq!(s.brain_id(), before_identity);
    assert!(s.swap_fence().unwrap().is_none());

    // Keep the feature off while retaining the supported owner/topology fixtures below.
    brain.insert("skill_bundles_enabled".into(), Some("f".into()));
    put_one(&s, "persistence_brain", brain);
    put_one(
        &s,
        "persistence_writer_protocols",
        protocol_row(&s, "1", "2"),
    );
    let flag = |s: &Store| {
        crate::shared_skill_publication::publication_flag_in(&*s.read().unwrap()).unwrap()
    };
    let first = finish(&s);
    assert_eq!(flag(&s), (false, 2));
    assert_eq!(first.floors.shared_publication, "off");
    // A current protocol registration still leaves the carried feature off on the native engine.
    put_one(
        &s,
        "persistence_writer_protocols",
        protocol_row(&s, "2", "2"),
    );
    let second = finish(&s);
    assert_eq!(flag(&s), (false, 2));
    assert_eq!(second.floors.shared_publication, "off");
    // The owner moves on to epoch 3 without registering; supported topology carry still succeeds with the feature off.
    put_one(
        &s,
        "persistence_worktrees",
        full(
            &s,
            "persistence_worktrees",
            &[
                ("id", U1),
                ("owner_host_id", U2),
                ("owner_epoch", "3"),
                ("topology_generation", "1"),
                ("state", "active"),
                ("heartbeat_at", TS),
                ("created_at", TS),
            ],
        ),
    );
    assert_eq!(finish(&s).floors.shared_publication, "off");
    assert_eq!(flag(&s), (false, 2));
    // A protocol 1 registration is not one the table holds.
    let e = code(put(
        &s,
        "persistence_writer_protocols",
        vec![protocol_row(&s, "3", "1")],
    ));
    assert!(
        e.starts_with("invalid_argument") && e.contains("protocol_version"),
        "{e}"
    );
    // An archived source needs no registration.
    let s = store();
    let archived: SeedRow = [
        ("id", "main"),
        ("name", "main"),
        ("local_path", "/p"),
        ("config", "{}"),
        ("incarnation", U6),
        ("created_at", TS),
        ("archived", "t"),
        ("archived_at", TS),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_owned(), Some(v.to_owned())))
    .collect();
    s.import_relation(SEED, "sources", vec![archived]).unwrap();
    put_one(&s, "persistence_worktrees", worktree_row(&s, U1));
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
    brain.insert("skill_bundles_enabled".into(), Some("f".into()));
    put_one(&s, "persistence_brain", brain);
    assert_eq!(finish(&s).floors.shared_publication, "off");
    assert_eq!(flag(&s), (false, 2));
}

fn consumer(s: &Store, pid: &str, renewed_at: &str) -> SeedRow {
    full(
        s,
        "persistence_consumers",
        &[
            ("host_id", U1),
            ("pid", pid),
            ("nonce", "n"),
            ("kind", "serve"),
            ("mode", "full"),
            ("started_at", TS),
            ("renewed_at", renewed_at),
            ("restart_required", "f"),
            ("host_json_path", "/h"),
            ("persistence_home", "/p"),
            ("version", "1"),
            ("capabilities", "{}"),
        ],
    )
}

#[test]
fn a_consumer_row_is_taken_before_the_drain_and_finish_refuses_a_live_one_by_the_primary_clock() {
    let s = store();
    ensure_brain(&s);
    // Pre-copy holds the consumers of a running primary: nothing refuses yet.
    let live = consumer(&s, "1", "2026-01-02 03:04:50+00");
    let stale = consumer(&s, "2", "2026-01-02 02:00:00+00");
    assert_eq!(
        put(&s, "persistence_consumers", vec![live.clone(), stale]).unwrap(),
        2
    );
    // Without the primary's clock every consumer counts as live.
    let e = code(s.carry_managed_finish(SEED, RUN, None));
    assert!(e.starts_with("invalid_state: carry_consumer_live"), "{e}");
    // 03:05:00 is 10 s after the live row's heartbeat: it is live; the stale row is not what refuses.
    let e = code(s.carry_managed_finish(SEED, RUN, Some("2026-01-02T03:05:00.000Z")));
    assert!(
        e.starts_with("invalid_state: carry_consumer_live")
            && e.contains(U1)
            && e.contains("pid 1"),
        "{e}"
    );
    // A malformed clock is refused as an argument.
    let e = code(s.carry_managed_finish(SEED, RUN, Some("yesterday")));
    assert!(
        e.starts_with("invalid_argument") && e.contains("primaryNow"),
        "{e}"
    );
    // The drain stopped the live consumer; the primary's delta removed its row. The stale row stays: it is not
    // carried, and finish accounts for it.
    let sorts = [sort_of("persistence_consumers", &live)];
    s.carry_managed_delete(SEED, RUN, "persistence_consumers", &sorts)
        .unwrap();
    let done = s
        .carry_managed_finish(SEED, RUN, Some("2026-01-02T03:05:00.000Z"))
        .unwrap();
    let consumers = done
        .relations
        .iter()
        .find(|r| r.relation == "persistence_consumers")
        .unwrap();
    assert_eq!(consumers.rows, 1);
    assert_eq!(done.floors.stale_consumers, 1);
    assert_eq!(
        consumers.digest,
        s.carry_managed_digest(SEED, "persistence_consumers")
            .unwrap()
            .digest
    );
    // The store keeps no consumer row of its own.
    assert_eq!(native_count(&s, "persistence_requests"), 0);
}

fn brain_row_u5(s: &Store) -> SeedRow {
    full(
        s,
        "persistence_brain",
        &[
            ("singleton", "1"),
            ("brain_id", U5),
            ("enabled", "f"),
            ("writer_protocol_floor", "1"),
            ("skill_bundles_enabled", "f"),
            ("writer_version_cutoff", "2025-03-04 05:06:07+00"),
            ("mode_epoch", "0"),
        ],
    )
}

fn format_brain_id(dir: &std::path::Path) -> String {
    crate::format::read(dir).unwrap().unwrap().brain_id
}

/// The scenario of the next test: a disk-backed store whose `FORMAT` cannot be replaced for the first finish (an
/// undeletable `FORMAT.tmp`), then a retry on the same handle, optionally after the swap fence was accepted.
fn finish_retry_after_a_failed_format_write(name: &str, accept_first: bool) {
    let dir =
        std::env::temp_dir().join(format!("gbrain-carry-format-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let s = Store::open_dir(&dir.join("brain"), crate::OpenOptions::default()).unwrap();
    let dir = dir.join("brain");
    let before = s.brain_id();
    put_one(&s, "persistence_brain", brain_row_u5(&s));
    let blocker = dir.join("FORMAT.tmp");
    std::fs::create_dir_all(blocker.join("inner")).unwrap();
    let e = code(s.carry_managed_finish(SEED, RUN, None));
    assert!(e.starts_with("store_io"), "{e}");
    // The record committed the new identity; the file did not follow.
    assert_eq!(format_brain_id(&dir), before);
    let read = s.read().unwrap();
    let stored: StoredFormat = get_json(&*read, &keys::meta("format")).unwrap().unwrap();
    drop(read);
    assert_eq!(stored.brain_id, U5);
    if accept_first {
        fence_accepted(&s);
    }
    // A retry while the file is still blocked refuses again rather than report success.
    assert!(code(s.carry_managed_finish(SEED, RUN, None)).starts_with("store_io"));
    std::fs::remove_dir_all(&blocker).unwrap();
    let done = s.carry_managed_finish(SEED, RUN, None).unwrap();
    assert_eq!(done.floors.brain_id, U5);
    assert_eq!(s.brain_id(), U5);
    assert_eq!(format_brain_id(&dir), U5);
    assert_eq!(s.carry_managed_finish(SEED, RUN, None).unwrap(), done);
}

#[test]
fn a_finish_retry_repairs_a_format_file_the_first_finish_could_not_rewrite() {
    finish_retry_after_a_failed_format_write("open", false);
}

#[test]
fn a_finish_retry_after_the_fence_was_accepted_repairs_the_format_file_too() {
    finish_retry_after_a_failed_format_write("sealed", true);
}

#[test]
fn a_jsonb_number_that_would_lose_digits_is_refused_and_ordinary_numbers_round_trip() {
    let s = store();
    put_one(
        &s,
        "persistence_requests",
        request(&s, U3, U4, "1", "queued"),
    );
    let with = |column: &str, json: &str| {
        let mut row = effect(&s, "12", U3, "git");
        row.insert(column.to_owned(), Some(json.to_owned()));
        row
    };
    for (column, json) in [
        ("data", r#"{"n": 18446744073709551617}"#),
        ("data", r#"{"price": 1.50}"#),
        ("outcome", r#"{"deep": [0.10, 3]}"#),
        ("recovery", r#"{"n": 123456789012345678901234567890}"#),
        ("claim_owner", r#"{"n": 2.000}"#),
    ] {
        let row = with(column, json);
        let e = code(put(&s, "persistence_effects", vec![row]));
        assert!(
            e.starts_with("invalid_argument: carry_json_inexact: persistence_effects.")
                && e.contains(column),
            "{column} {json}: {e}"
        );
    }
    assert_eq!(
        s.carry_managed_digest(SEED, "persistence_effects")
            .unwrap()
            .rows,
        0
    );
    // Numbers a JSON value keeps exactly are carried as they are.
    let ok = with(
        "data",
        r#"{"a": 1, "b": 2.5, "c": -3, "d": 9007199254740993}"#,
    );
    put_one(&s, "persistence_effects", ok);
    assert_eq!(native_count(&s, "persistence_effects"), 1);
}

/// The format number in `FORMAT` and in the record inside the store.
fn format_numbers(s: &Store, dir: &std::path::Path) -> (u32, u32) {
    let file = crate::format::read(dir).unwrap().unwrap().format_version;
    let record: StoredFormat = get_json(&*s.read().unwrap(), &keys::meta("format"))
        .unwrap()
        .unwrap();
    (file, record.format_version)
}

#[test]
fn a_carry_moves_a_fresh_store_to_the_seeded_number_the_base_build_already_opens() {
    let root = std::env::temp_dir().join(format!("gbrain-carry-numbers-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let dir = root.join("brain");
    let s = Store::open_dir(&dir, crate::OpenOptions::default()).unwrap();
    let native = crate::format::FORMAT_VERSION;
    let seeded = crate::format::SEEDED_FORMAT_VERSION;
    assert_eq!(format_numbers(&s, &dir), (native, native));
    // The first carry write claims the store as a seed does, and publishes the seeded number.
    put_one(&s, "persistence_worktrees", worktree_row(&s, U1));
    assert_eq!(format_numbers(&s, &dir), (seeded, seeded));
    assert_eq!(s.info().format_version, seeded);
    finish(&s);
    assert_eq!(format_numbers(&s, &dir), (seeded, seeded));
    drop(s);
    // The base release's list of known formats (25 and 26 among them) opens the carried store and changes nothing it
    // does not know about; a build that stops at 25 refuses it by number, before it reads a carry record.
    let known: Vec<u32> = crate::format::FORMAT_VERSIONS.to_vec();
    drop(Store::open_dir_in(&dir, crate::OpenOptions::default(), &known).unwrap());
    let before = std::fs::read(dir.join("FORMAT")).unwrap();
    let older: Vec<u32> = known.iter().copied().filter(|v| *v != seeded).collect();
    let e = Store::open_dir_in(&dir, crate::OpenOptions::default(), &older)
        .err()
        .expect("a build that does not list the seeded number refuses");
    assert_eq!(e.code, crate::error::FORMAT_UNKNOWN);
    assert_eq!(std::fs::read(dir.join("FORMAT")).unwrap(), before);
    let _ = std::fs::remove_dir_all(&root);
}

mod round2;

mod validation_round2;

mod ship_safety;

mod split_limits;

mod batch_split;
