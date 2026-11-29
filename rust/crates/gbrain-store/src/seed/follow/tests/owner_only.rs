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
