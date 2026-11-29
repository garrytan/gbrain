//! The follow and the owner-only marks: a global mark the primary drops leaves the store's mark state, and the held flag
//! stays on after an owner-only source turns open; a source row holds only as the primary's sources trigger does.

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

/// A follow batch row holds nothing by itself: the row cannot say whether the primary's sources trigger ran. The follow
/// copies the primary's flag (`seed_owner_only_held`) before the rows of a batch whose primary is held, and that hold stays.
#[test]
fn a_follow_batch_holds_only_through_the_primarys_flag() {
    let s = store();
    s.import_relation_with_digests(SEED, "sources", vec![source(false)], &[dig(1)])
        .unwrap();
    s.replace_relation_rows(
        SEED,
        "sources",
        2,
        &[key(1, &[("id", "vault")])],
        &[source(true)],
        &[digv(1, 2)],
    )
    .unwrap();
    // The owner-only source alone makes the state held while it stays owner-only.
    assert!(flags(&s).0);
    assert!(s.seed_owner_only_held(SEED).unwrap());
    s.replace_relation_rows(
        SEED,
        "sources",
        3,
        &[key(1, &[("id", "vault")])],
        &[source(false)],
        &[digv(1, 3)],
    )
    .unwrap();
    assert_eq!(flags(&s), (true, false, false));
}

/// A restored owner-only source the primary never held for, then a sync that writes only `last_sync_at`: the primary's
/// `UPDATE OF config` trigger does not run, so the primary stays unheld, and so does the store once the source opens.
#[test]
fn a_sync_timestamp_on_an_unflagged_owner_only_source_holds_nothing() {
    let s = store();
    s.import_relation_with_digests(SEED, "sources", vec![source(true)], &[dig(1)])
        .unwrap();
    let mut synced = source(true);
    synced.insert(
        "last_sync_at".to_owned(),
        Some("2026-01-02 03:04:05+00".to_owned()),
    );
    for (row, generation, digest) in [(synced, 2, 2), (source(false), 3, 3)] {
        s.replace_relation_rows(
            SEED,
            "sources",
            generation,
            &[key(1, &[("id", "vault")])],
            &[row],
            &[digv(1, digest)],
        )
        .unwrap();
    }
    assert_eq!(flags(&s), (false, false, false));
}

/// The native config writers hold as the sources trigger does: when the new config is owner-only. Opening an owner-only
/// source the primary never held for holds nothing; making a source owner-only holds.
#[test]
fn native_config_writers_hold_only_on_an_owner_only_new_config() {
    let open: serde_json::Map<String, Value> =
        serde_json::from_str(r#"{"owner_only": false}"#).unwrap();
    let closed: serde_json::Map<String, Value> =
        serde_json::from_str(r#"{"owner_only": true}"#).unwrap();
    type Write = fn(&Store, &serde_json::Map<String, Value>) -> bool;
    let writers: [(&str, Write); 3] = [
        ("update_source_config", |s, c| {
            s.update_source_config("vault", c).unwrap()
        }),
        ("replace_source_config", |s, c| {
            s.replace_source_config("vault", c).unwrap()
        }),
        ("upsert_source", |s, c| {
            let input = crate::sources::SourceInput {
                id: "vault".to_owned(),
                config: Some(c.clone()),
                ..Default::default()
            };
            s.upsert_source(&input).is_ok()
        }),
    ];
    for (name, write) in writers {
        let s = store();
        s.import_relation_with_digests(SEED, "sources", vec![source(true)], &[dig(1)])
            .unwrap();
        // A write that leaves the config alone holds nothing either.
        let input = crate::sources::SourceInput {
            id: "vault".to_owned(),
            last_sync_at: Some("2026-01-02T03:04:05.000Z".to_owned()),
            ..Default::default()
        };
        s.upsert_source(&input).unwrap();
        assert!(write(&s, &open), "{name}");
        assert_eq!(
            flags(&s),
            (false, false, false),
            "{name} opened an unflagged source"
        );
        assert!(write(&s, &closed), "{name}");
        assert!(write(&s, &open), "{name}");
        assert_eq!(
            flags(&s),
            (true, false, false),
            "{name} made a source owner-only"
        );
    }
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
