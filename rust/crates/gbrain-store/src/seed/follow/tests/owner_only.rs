//! The follow and the owner-only marks: a global mark the primary drops leaves the store's mark state, and the held flag
//! stays on after an owner-only source turns open.

use super::*;

fn flags(s: &Store) -> (bool, bool, bool) {
    let state = s.owner_only_mark_state().unwrap();
    (state.held, state.closed, state.row_security)
}

fn mark_key(table: &str, id: &str) -> KeyInput {
    key(1, &[("row_table", table), ("row_id", id)])
}

fn source(owner_only: bool) -> SeedRow {
    let config = if owner_only {
        r#"{"owner_only": true}"#
    } else {
        r#"{"owner_only": false}"#
    };
    row(&[
        ("id", "vault"),
        ("name", "Vault"),
        ("config", config),
        ("archived", "f"),
        ("incarnation", INCARNATION),
        ("created_at", "2025-12-31 23:59:59+00"),
    ])
}

#[test]
fn a_global_mark_the_primary_drops_opens_the_state_again_and_the_held_flag_stays() {
    let s = store();
    // SQL sets its flag before it writes a mark; the seed copies that flag.
    assert!(s.seed_owner_only_held(SEED).unwrap());
    s.import_relation_with_digests(
        SEED,
        "owner_only_marks",
        vec![row(&[("row_table", "*"), ("row_id", "unguarded")])],
        &[dig(1)],
    )
    .unwrap();
    assert_eq!(flags(&s), (true, true, false));
    let r = s
        .replace_relation_rows(
            SEED,
            "owner_only_marks",
            1,
            &[mark_key("*", "unguarded")],
            &[],
            &[],
        )
        .unwrap();
    assert_eq!(r.deleted, 1);
    // Closed follows the primary; held is sticky, as the SQL flag is.
    assert_eq!(flags(&s), (true, false, false));
}

#[test]
fn a_follow_replace_of_an_owner_only_source_with_the_flag_off_keeps_the_brain_held() {
    let s = store();
    assert!(s.seed_owner_only_held(SEED).unwrap());
    s.import_relation_with_digests(SEED, "sources", vec![source(true)], &[dig(1)])
        .unwrap();
    assert!(flags(&s).0);
    let r = s
        .replace_relation_rows(
            SEED,
            "sources",
            1,
            &[key(1, &[("id", "vault")])],
            &[source(false)],
            &[digv(1, 2)],
        )
        .unwrap();
    assert_eq!(r.upserted, 1);
    assert_eq!(flags(&s), (true, false, false));
}

/// A data-only restore with triggers off can leave an owner-only source the primary never held for. The sources trigger
/// reads only the new config, so the primary is not held once the source turns open, and neither is the store.
#[test]
fn an_owner_only_source_the_primary_never_held_for_is_not_held_once_open() {
    let s = store();
    s.import_relation_with_digests(SEED, "sources", vec![source(true)], &[dig(1)])
        .unwrap();
    assert!(flags(&s).0);
    s.replace_relation_rows(
        SEED,
        "sources",
        1,
        &[key(1, &[("id", "vault")])],
        &[source(false)],
        &[digv(1, 2)],
    )
    .unwrap();
    assert_eq!(flags(&s), (false, false, false));
}

/// A follow batch that makes a source owner-only holds the brain, as the sources trigger does, and it stays held.
#[test]
fn a_follow_batch_that_makes_a_source_owner_only_holds_the_brain() {
    let s = store();
    s.import_relation_with_digests(SEED, "sources", vec![source(false)], &[dig(1)])
        .unwrap();
    assert!(!flags(&s).0);
    for (owner_only, generation, digest) in [(true, 2, 2), (false, 3, 3)] {
        s.replace_relation_rows(
            SEED,
            "sources",
            generation,
            &[key(1, &[("id", "vault")])],
            &[source(owner_only)],
            &[digv(1, digest)],
        )
        .unwrap();
    }
    assert_eq!(flags(&s), (true, false, false));
}

/// A reconcile interval copies a snapshot, not a primary write: rewriting an owner-only source the primary never held for
/// (a restore with triggers off) holds nothing, so the store is not held once the source turns open. The reconcile copies
/// the primary's flag on its own (`holdOwnerOnly`).
#[test]
fn a_reconcile_interval_over_an_unflagged_owner_only_source_holds_nothing() {
    let s = store();
    s.import_relation_with_digests(SEED, "sources", vec![source(true)], &[dig(1)])
        .unwrap();
    let r = s
        .replace_interval(SEED, "sources", 1, None, None, &[source(true)], &[dig(1)])
        .unwrap();
    assert_eq!(r.deleted, 0);
    s.replace_relation_rows(
        SEED,
        "sources",
        2,
        &[key(1, &[("id", "vault")])],
        &[source(false)],
        &[digv(1, 2)],
    )
    .unwrap();
    assert_eq!(flags(&s), (false, false, false));
    // A store already held stays held through the same interval.
    let s = store();
    assert!(s.seed_owner_only_held(SEED).unwrap());
    s.import_relation_with_digests(SEED, "sources", vec![source(true)], &[dig(1)])
        .unwrap();
    s.replace_interval(
        SEED,
        "sources",
        1,
        None,
        None,
        &[source(false)],
        &[digv(1, 2)],
    )
    .unwrap();
    assert_eq!(flags(&s), (true, false, false));
}
