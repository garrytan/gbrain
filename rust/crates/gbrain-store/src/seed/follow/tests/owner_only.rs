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

/// The native writers that set one config key also hold as the sources trigger does. Their SQL (`softDeleteSource`,
/// `restoreSource`, the sync checkpoint and `attachSourcePath`) names `config` in its SET list, so `UPDATE OF config` fires
/// on every row it changes and holds when that row's new config is owner-only. Each case starts from an owner-only source
/// the primary never held for, runs the writer, then opens the source: the store stays held, as the primary does.
#[test]
fn archive_restore_checkpoint_and_attach_hold_an_owner_only_source_as_sql_does() {
    type Write = fn(&Store) -> bool;
    let writers: [(&str, bool, Write); 4] = [
        ("archive_source", false, |s| {
            s.archive_source("vault", 72).unwrap().is_some()
        }),
        ("restore_archived_source", true, |s| {
            s.restore_archived_source("vault", true).unwrap()
        }),
        ("advance_sync_checkpoint", false, |s| {
            let input = crate::sources::SyncCheckpointAdvance {
                source_id: "vault".to_owned(),
                incarnation: INCARNATION.to_owned(),
                commit: "c0ffee".to_owned(),
                from: None,
                accept_at_commit: false,
                slug_mode: "source-root".to_owned(),
                keep_pinned_slug_mode: false,
            };
            s.advance_sync_checkpoint(&input).unwrap()["advanced"] == Value::Bool(true)
        }),
        ("attach_source_path", false, |s| {
            s.attach_source_path("vault", "/srv/vault", None, None)
                .unwrap()
        }),
    ];
    let open: serde_json::Map<String, Value> =
        serde_json::from_str(r#"{"owner_only": false}"#).unwrap();
    let mut unheld = Vec::new();
    for (name, archived, write) in writers {
        let s = store();
        let mut vault = source(true);
        if archived {
            vault.insert("archived".to_owned(), Some("t".to_owned()));
        }
        s.import_relation_with_digests(SEED, "sources", vec![vault], &[dig(1)])
            .unwrap();
        assert!(write(&s), "{name} changed nothing");
        assert!(s.update_source_config("vault", &open).unwrap(), "{name}");
        if flags(&s) != (true, false, false) {
            unheld.push(name);
        }
    }
    // Every writer is checked before the assertion, so a failure names each one that does not hold.
    assert!(
        unheld.is_empty(),
        "wrote an owner-only config without holding, as the sources trigger does: {unheld:?}"
    );
}

/// `insertSource` holds as the sources trigger's `BEFORE INSERT` does: inserting an owner-only source holds the brain, and
/// the hold outlives opening the source. Inserting an ordinary source, or refusing a duplicate, holds nothing.
#[test]
fn inserting_an_owner_only_source_holds_as_sql_does() {
    let open: serde_json::Map<String, Value> =
        serde_json::from_str(r#"{"owner_only": false}"#).unwrap();
    let closed: serde_json::Map<String, Value> =
        serde_json::from_str(r#"{"owner_only": true}"#).unwrap();
    let s = store();
    s.insert_source("plain", "plain", None, &open).unwrap();
    assert_eq!(flags(&s), (false, false, false), "an ordinary insert held");
    s.insert_source("vault", "vault", None, &closed).unwrap();
    assert!(s.update_source_config("vault", &open).unwrap());
    assert_eq!(
        flags(&s),
        (true, false, false),
        "inserted an owner-only source without holding, as the sources trigger does"
    );

    let s = store();
    s.insert_source("vault", "vault", None, &open).unwrap();
    assert!(s.insert_source("vault", "other", None, &closed).is_err());
    assert!(s.insert_source("other", "vault", None, &closed).is_err());
    assert_eq!(flags(&s), (false, false, false), "a refused insert held");
}

/// `attachSourcePath` with a name another source has fails as the unique name index fails the SQL UPDATE: the whole
/// statement rolls back, the trigger's hold with it, so the store stays unheld and the row keeps its path and name.
/// Renaming a source to its own name is not a duplicate and holds as any attach of an owner-only source does.
#[test]
fn an_attach_with_a_taken_name_rolls_back_the_hold_as_sql_does() {
    let open: serde_json::Map<String, Value> =
        serde_json::from_str(r#"{"owner_only": false}"#).unwrap();
    let s = store();
    s.import_relation_with_digests(SEED, "sources", vec![source(true)], &[dig(1)])
        .unwrap();
    s.insert_source("other", "Taken", None, &open).unwrap();
    let refused = s.attach_source_path("vault", "/srv/vault", Some("Taken"), None);
    assert!(
        refused.is_err(),
        "attached a name another source has: {refused:?}"
    );
    let vault = s.get_source_by_id("vault").unwrap().unwrap();
    assert_eq!(vault.name.as_deref(), Some("Vault"));
    assert_eq!(vault.local_path, None);
    assert!(s.update_source_config("vault", &open).unwrap());
    assert_eq!(
        flags(&s),
        (false, false, false),
        "a refused attach held the store"
    );

    let s = store();
    s.import_relation_with_digests(SEED, "sources", vec![source(true)], &[dig(1)])
        .unwrap();
    assert!(
        s.attach_source_path("vault", "/srv/vault", Some("Vault"), None)
            .unwrap()
    );
    assert!(s.update_source_config("vault", &open).unwrap());
    assert_eq!(flags(&s), (true, false, false), "a same-name attach");
}

/// A refused checkpoint, an archive of an archived source and a restore of an active one change no row, so the sources
/// trigger does not run and nothing holds.
#[test]
fn a_config_writer_that_changes_no_row_holds_nothing() {
    type Write = fn(&Store) -> bool;
    let writers: [(&str, bool, Write); 3] = [
        ("archive_source", true, |s| {
            s.archive_source("vault", 72).unwrap().is_some()
        }),
        ("restore_archived_source", false, |s| {
            s.restore_archived_source("vault", true).unwrap()
        }),
        ("advance_sync_checkpoint", false, |s| {
            let input = crate::sources::SyncCheckpointAdvance {
                source_id: "vault".to_owned(),
                incarnation: "33333333-3333-4333-8333-333333333333".to_owned(),
                commit: "c0ffee".to_owned(),
                from: None,
                accept_at_commit: false,
                slug_mode: "source-root".to_owned(),
                keep_pinned_slug_mode: false,
            };
            s.advance_sync_checkpoint(&input).unwrap()["advanced"] == Value::Bool(true)
        }),
    ];
    let open: serde_json::Map<String, Value> =
        serde_json::from_str(r#"{"owner_only": false}"#).unwrap();
    for (name, archived, write) in writers {
        let s = store();
        let mut vault = source(true);
        if archived {
            vault.insert("archived".to_owned(), Some("t".to_owned()));
        }
        s.import_relation_with_digests(SEED, "sources", vec![vault], &[dig(1)])
            .unwrap();
        assert!(!write(&s), "{name} changed a row");
        assert!(s.update_source_config("vault", &open).unwrap(), "{name}");
        assert_eq!(flags(&s), (false, false, false), "{name} held");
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

/// The commit a source's last git sync reached survives a follow replace (the primary advanced it) and a reconcile pass
/// that rewrites the row, and a source with none keeps none.
#[test]
fn a_followed_source_keeps_the_commit_of_its_last_sync() {
    let s = store();
    let with_commit = |commit: &str| {
        let mut r = source(false);
        r.insert("last_commit".to_owned(), Some(commit.to_owned()));
        r
    };
    s.import_relation_with_digests(SEED, "sources", vec![with_commit("aaaa111")], &[dig(1)])
        .unwrap();
    assert_eq!(
        s.read_source_last_commit("vault").unwrap().as_deref(),
        Some("aaaa111")
    );
    s.replace_relation_rows(
        SEED,
        "sources",
        2,
        &[key(1, &[("id", "vault")])],
        &[with_commit("bbbb222")],
        &[digv(1, 2)],
    )
    .unwrap();
    assert_eq!(
        s.read_source_last_commit("vault").unwrap().as_deref(),
        Some("bbbb222")
    );
    // A row with no commit (the primary has none) stores none.
    s.replace_relation_rows(
        SEED,
        "sources",
        3,
        &[key(1, &[("id", "vault")])],
        &[source(false)],
        &[digv(1, 3)],
    )
    .unwrap();
    assert_eq!(s.read_source_last_commit("vault").unwrap(), None);
}
