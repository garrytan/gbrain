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
                commit: Some("c0ffee".to_owned()),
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
                commit: Some("c0ffee".to_owned()),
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

/// Whether a non-owner function-form read hides row 7 of `table`: the page reads its mark through the strict lineage,
/// the other tables through `row_owner_only`.
fn row_7_hidden(s: &Store, table: &str) -> bool {
    let read = s.read().unwrap();
    if table == "pages" {
        crate::owner_only_marks::is_marked(&*read, 7).unwrap()
    } else {
        crate::owner_only::row_owner_only(&*read, crate::owner_only::OwnerOnlyForm::Fn, table, 7)
            .unwrap()
    }
}

const MARKED_TABLES: [&str; 4] = ["pages", "facts", "takes", "timeline_entries"];

/// The primary keys a mark by its text and matches it against `id::text`, so `'007'` is another mark than `'7'` and
/// protects no row. A restored primary can hold both: the primary dropping `'007'` leaves row 7 marked there, and here.
#[test]
fn dropping_a_mark_spelled_with_leading_zeros_keeps_the_mark_of_the_row() {
    let mut cleared = Vec::new();
    for table in MARKED_TABLES {
        let s = store();
        assert!(s.seed_owner_only_held(SEED).unwrap());
        s.import_relation_with_digests(
            SEED,
            "owner_only_marks",
            vec![
                row(&[("row_table", table), ("row_id", "7")]),
                row(&[("row_table", table), ("row_id", "007")]),
            ],
            &[dig(1), dig(2)],
        )
        .unwrap();
        assert!(
            row_7_hidden(&s, table),
            "{table}: the mark of row 7 does not hide it"
        );
        s.replace_relation_rows(
            SEED,
            "owner_only_marks",
            2,
            &[key(2, &[("row_table", table), ("row_id", "007")])],
            &[],
            &[],
        )
        .unwrap();
        if !row_7_hidden(&s, table) {
            cleared.push(table);
        }
    }
    assert!(
        cleared.is_empty(),
        "dropping the mark '007' showed row 7 of {cleared:?}"
    );
}

/// A lone mark spelled other than its row id (`'007'`, `'+7'`) protects no row on the primary, but the store reads it
/// as the mark of row 7 and hides that row: a known over-hide (`owner_only_mark_noncanonical_row_id`), never a leak.
/// Its removal unmarks nothing, so the over-hide lasts until a reseed.
#[test]
fn a_lone_mark_spelled_other_than_its_row_id_hides_the_row_it_spells() {
    let mut shown = Vec::new();
    for table in MARKED_TABLES {
        for spelled in ["007", "+7"] {
            let s = store();
            assert!(s.seed_owner_only_held(SEED).unwrap());
            s.import_relation_with_digests(
                SEED,
                "owner_only_marks",
                vec![row(&[("row_table", table), ("row_id", spelled)])],
                &[dig(1)],
            )
            .unwrap();
            if !row_7_hidden(&s, table) {
                shown.push(format!("{table} '{spelled}'"));
            }
        }
    }
    assert!(
        shown.is_empty(),
        "these lone marks left row 7 shown: {shown:?}"
    );
}

const ROW_MARK_TABLES: [&str; 3] = ["facts", "takes", "timeline_entries"];

/// The key of the mark of row `id` of `table`, as the store keeps it.
fn row_mark(table: &str, id: u64) -> Vec<u8> {
    crate::keys::meta(&format!("owner_only_mark/{table}/{id}"))
}

/// A store this build seeded, holding the marks of rows 5 and 7 of `table`, the latter also spelled `'007'`.
fn seeded_with_row_marks(s: &Store, table: &str) {
    s.configure_seed_fingerprint_context(SEED, "native-v1")
        .unwrap();
    assert!(s.seed_owner_only_held(SEED).unwrap());
    s.import_relation_with_digests(
        SEED,
        "owner_only_marks",
        vec![
            row(&[("row_table", table), ("row_id", "5")]),
            row(&[("row_table", table), ("row_id", "7")]),
            row(&[("row_table", table), ("row_id", "007")]),
        ],
        &[dig(1), dig(3), dig(4)],
    )
    .unwrap();
}

/// One follow batch of the marks: the primary dropped the marks of rows 5 and 7 (`'007'` stays) and marked row 9.
fn follow_marks(s: &Store, table: &str) {
    s.replace_relation_rows(
        SEED,
        "owner_only_marks",
        2,
        &[
            key(1, &[("row_table", table), ("row_id", "5")]),
            key(2, &[("row_table", table), ("row_id", "9")]),
            key(3, &[("row_table", table), ("row_id", "7")]),
        ],
        &[row(&[("row_table", table), ("row_id", "9")])],
        &[digv(2, 2)],
    )
    .unwrap();
}

/// [`follow_marks`] as v0.60.789.0 and older builds apply it to a store this build seeded: they keep no mark of a fact,
/// a take or a timeline entry, so the mark of row 9 is dropped (its digest entry is stored, the mark is not, and the
/// brain is held) and the removals find no mark to remove (the entries go, the marks of rows 5 and 7 stay). The mirror
/// marker stays `2`: those builds never rewrite it. The store is left as such a build leaves it, by direct writes.
fn follow_marks_as_an_older_build(s: &Store, table: &str) {
    follow_marks(s, table);
    s.write(|tx| {
        tx.delete(&row_mark(table, 9))?;
        tx.put(&row_mark(table, 5), b"1")?;
        tx.put(&row_mark(table, 7), b"1")?;
        crate::owner_only_marks::hold(tx)?;
        Ok(())
    })
    .unwrap();
}

fn reopen(s: Store) -> Store {
    let kv = s.kv.clone();
    drop(s);
    Store::open_kv(
        kv,
        std::sync::Arc::new(crate::env::SystemEnv),
        crate::OpenOptions::default(),
    )
    .unwrap()
}

/// What a non-owner function-form read of row 9 of `table` answers: hidden, shown, or the error code.
fn row_9_read(s: &Store, table: &str) -> String {
    let read = s.read().unwrap();
    match crate::owner_only::row_owner_only(&*read, crate::owner_only::OwnerOnlyForm::Fn, table, 9)
    {
        Ok(true) => "hidden".to_owned(),
        Ok(false) => "shown".to_owned(),
        Err(e) => e.code.to_string(),
    }
}

/// A rollback to v0.60.789.0 or older, then this build again: the older follow dropped the mark of row 9, so the
/// primary hides the row and the store has no mark for it, while the marker still reads `2`. This build's open finds a
/// mark entry with no mark and stops trusting the copy: every non-owner function-form read refuses with
/// `shadow_reseed_required` until a reseed, so the row is never shown. A store only this build followed is trusted.
#[test]
fn a_store_an_older_build_followed_refuses_until_a_reseed() {
    let mut wrong = Vec::new();
    for table in ROW_MARK_TABLES {
        let s = store();
        seeded_with_row_marks(&s, table);
        follow_marks(&s, table);
        let s = reopen(s);
        let gap = s.owner_only_mark_state().unwrap().mirror_gap;
        if row_9_read(&s, table) != "hidden" || gap.is_some() {
            wrong.push(format!(
                "{table}, this build's follow: row 9 {}, gap {gap:?}",
                row_9_read(&s, table)
            ));
        }

        let s = store();
        seeded_with_row_marks(&s, table);
        follow_marks_as_an_older_build(&s, table);
        let s = reopen(s);
        let gap = s.owner_only_mark_state().unwrap().mirror_gap;
        if row_9_read(&s, table) != crate::error::SHADOW_RESEED_REQUIRED || gap.is_none() {
            wrong.push(format!(
                "{table}, an older build's follow: row 9 {}, gap {gap:?}",
                row_9_read(&s, table)
            ));
        }
        // The open recorded it: the next open still refuses, without a scan to find it again.
        let marker = s
            .read()
            .unwrap()
            .get(&crate::keys::meta(crate::owner_only_marks::MIRROR_MARKER))
            .unwrap();
        let s = reopen(s);
        if row_9_read(&s, table) != crate::error::SHADOW_RESEED_REQUIRED {
            wrong.push(format!(
                "{table}, reopened: row 9 {}",
                row_9_read(&s, table)
            ));
        }
        if marker.as_deref() == Some(crate::owner_only_marks::MIRROR_VERSION) {
            wrong.push(format!("{table}: the open left the marker at 2"));
        }
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
}

/// The same rollback, first opened read-only: the open writes nothing, and the handle refuses as the writable open
/// does. No byte of the store's files changes.
#[test]
fn a_store_an_older_build_followed_refuses_when_first_opened_read_only() {
    let dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../target/test-tmp")
        .join(format!("older-follow-read-only-{}", std::process::id()))
        .join("brain");
    let _ = std::fs::remove_dir_all(&dir);
    let s = Store::open_dir(&dir, Default::default()).unwrap();
    seeded_with_row_marks(&s, "facts");
    follow_marks_as_an_older_build(&s, "facts");
    s.close();
    let files = || -> Vec<(String, Vec<u8>)> {
        let mut out: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|e| {
                let path = e.unwrap().path();
                let name = path.file_name().unwrap().to_string_lossy().into_owned();
                (name, std::fs::read(&path).unwrap())
            })
            .collect();
        out.sort();
        out
    };
    let before = files();
    let s = Store::open_dir_read_only(&dir).unwrap();
    let read = row_9_read(&s, "facts");
    let gap = s.owner_only_mark_state().unwrap().mirror_gap;
    s.close();
    let unchanged = before == files();
    let _ = std::fs::remove_dir_all(dir.parent().unwrap());
    assert_eq!(read, crate::error::SHADOW_RESEED_REQUIRED, "gap {gap:?}");
    assert!(gap.is_some());
    assert!(unchanged, "a read-only open changed a file");
}

/// A read that counts the entries its scans visit.
struct CountingRead<'a> {
    inner: &'a dyn crate::kv::KvRead,
    visits: std::cell::Cell<usize>,
}

impl crate::kv::KvRead for CountingRead<'_> {
    fn get(&self, key: &[u8]) -> crate::error::Result<Option<Vec<u8>>> {
        self.inner.get(key)
    }
    fn scan(
        &self,
        start: &[u8],
        end: &[u8],
        reverse: bool,
        f: &mut dyn FnMut(&[u8], &[u8]) -> bool,
    ) -> crate::error::Result<()> {
        self.inner.scan(start, end, reverse, &mut |k, v| {
            self.visits.set(self.visits.get() + 1);
            f(k, v)
        })
    }
}

/// The open-time check for a mark an older follow dropped reads the mark entries in batches and stops at the first batch
/// with an entry that has no mark: it never holds every entry at once, so its memory does not grow with the marks the
/// store keeps. With a batch of one it reads one entry here; a later dropped mark is still found across batches.
#[test]
fn the_dropped_mark_check_stops_at_the_first_entry_with_no_mark() {
    let s = store();
    seeded_with_row_marks(&s, "facts");
    s.write(|tx| tx.delete(&row_mark("facts", 5))).unwrap();
    let read = s.read().unwrap();
    let counting = CountingRead {
        inner: &*read,
        visits: std::cell::Cell::new(0),
    };
    assert!(crate::seed::follow::row_mark_dropped_in_batches(&counting, 1).unwrap());
    assert_eq!(counting.visits.get(), 1, "entries read before the answer");
    drop(read);
    s.write(|tx| {
        tx.put(&row_mark("facts", 5), b"1")?;
        tx.delete(&row_mark("facts", 7))
    })
    .unwrap();
    let read = s.read().unwrap();
    assert!(crate::seed::follow::row_mark_dropped_in_batches(&*read, 1).unwrap());
    assert!(crate::seed::row_mark_dropped(&*read).unwrap());
    drop(read);
    s.write(|tx| tx.put(&row_mark("facts", 7), b"1")).unwrap();
    let read = s.read().unwrap();
    assert!(!crate::seed::follow::row_mark_dropped_in_batches(&*read, 1).unwrap());
    assert!(!crate::seed::row_mark_dropped(&*read).unwrap());
}

/// A mark whose row id is past a bigint protects no row on the primary, so the import drops it but still stores its digest
/// entry. The open-time check for marks an older follow dropped must skip that entry the same way: it has no mark because this
/// build never keeps one, not because an older build lost it. Otherwise every open of the store refuses non-owner reads with
/// `shadow_reseed_required`, and a reseed makes the same store again.
#[test]
fn a_mark_past_a_bigint_is_not_read_as_a_mark_an_older_build_dropped() {
    for table in ROW_MARK_TABLES {
        for past in ["9223372036854775808", "18446744073709551615"] {
            let s = store();
            assert!(s.seed_owner_only_held(SEED).unwrap());
            s.import_relation_with_digests(
                SEED,
                "owner_only_marks",
                vec![
                    row(&[("row_table", table), ("row_id", "5")]),
                    row(&[("row_table", table), ("row_id", past)]),
                ],
                &[dig(1), dig(2)],
            )
            .unwrap();
            let read = s.read().unwrap();
            assert!(
                !crate::seed::row_mark_dropped(&*read).unwrap(),
                "{table} '{past}' read as a dropped mark"
            );
        }
    }
}

/// A follower older than this build read a page mark's `row_id` as a number, so its removal of the mark spelled `'007'`
/// cleared the mark of page 7 while the digest entry of `'7'` stayed. The store keeps its trusted marker `2` and ordinary
/// digest reconciliation sees nothing to repair, so on the next open of this build the scan must find the entry of page 7
/// with no mark and stop trusting the copy, as it does for a fact, a take or a timeline entry.
#[test]
fn a_store_an_older_follower_cleared_a_page_mark_of_refuses_until_a_reseed() {
    let seeded = || {
        let s = store();
        seeded_with_row_marks(&s, "pages");
        s
    };
    // This build's follow removes the `'007'` entry and leaves the mark of page 7: trusted.
    let s = seeded();
    s.replace_relation_rows(
        SEED,
        "owner_only_marks",
        2,
        &[key(2, &[("row_table", "pages"), ("row_id", "007")])],
        &[],
        &[],
    )
    .unwrap();
    let s = reopen(s);
    assert!(
        s.owner_only_mark_state().unwrap().mirror_gap.is_none(),
        "a store only this build followed was distrusted"
    );
    assert!(row_7_hidden(&s, "pages"));

    // The older follower's removal of `'007'` cleared the mark of page 7; the entry of `'7'` stays.
    let s = seeded();
    s.write(|tx| tx.delete(&row_mark("pages", 7))).unwrap();
    assert!(!row_7_hidden(&s, "pages"));
    let s = reopen(s);
    let gap = s.owner_only_mark_state().unwrap().mirror_gap;
    assert!(gap.is_some(), "the lost page mark went unnoticed");
    // A function-form read of any row now refuses instead of reading a copy that lost a mark.
    let read = s.read().unwrap();
    let refused = crate::owner_only::OwnerOnlySources::read(&*read)
        .unwrap()
        .row_hidden(&*read, crate::owner_only::OwnerOnlyForm::Fn, "facts", 9);
    assert_eq!(
        refused.err().map(|e| e.code),
        Some(crate::error::SHADOW_RESEED_REQUIRED)
    );
}
