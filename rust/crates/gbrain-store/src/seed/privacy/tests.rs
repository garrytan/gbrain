//! Read-back tests of the privacy relations: each imports rows and reads them back through the
//! family's own reads, then retries the batch.

use super::super::decode::timestamp_us;
use super::super::{ImportResult, KeyInput, SeedRow};
use crate::Store;
use crate::error::{INVALID_ARGUMENT, SOURCE_NOT_FOUND};
use crate::facts::InsertFactsArgs;
use crate::facts::repair::PurgedCountArgs;
use crate::trust::withdrawals::WithdrawalClaim;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const SEED: &str = "seed-1";

fn row(pairs: &[(&str, &str)]) -> SeedRow {
    pairs
        .iter()
        .map(|(k, v)| ((*k).to_owned(), Some((*v).to_owned())))
        .collect()
}

fn ensure_native_context(s: &Store) {
    if crate::get_json::<super::super::SeedManifest>(
        &*s.read().unwrap(),
        &crate::keys::meta(super::super::MANIFEST),
    )
    .unwrap()
    .is_none()
    {
        s.configure_seed_fingerprint_context(SEED, "native-v1")
            .unwrap();
    }
}

fn import(s: &Store, relation: &str, rows: Vec<SeedRow>) -> ImportResult {
    if crate::get_json::<super::super::SeedManifest>(
        &*s.read().unwrap(),
        &crate::keys::meta(super::super::MANIFEST),
    )
    .unwrap()
    .is_none()
    {
        s.configure_seed_fingerprint_context(SEED, "native-v1")
            .unwrap();
    }
    s.import_relation(SEED, relation, rows).unwrap()
}

fn us(text: &str) -> i64 {
    timestamp_us(text).unwrap()
}

#[test]
fn owner_only_marks_keep_page_and_row_marks_and_drop_the_other_tables() {
    let s = crate::test_support::store();
    let rows = || {
        vec![
            row(&[
                ("row_table", "pages"),
                ("row_id", "7"),
                ("marked_at", "2026-03-01 00:00:00+00"),
            ]),
            row(&[("row_table", "pages"), ("row_id", "9")]),
            row(&[("row_table", "facts"), ("row_id", "3")]),
            row(&[("row_table", "sources"), ("row_id", "vault")]),
        ]
    };
    let r = import(&s, "owner_only_marks", rows());
    assert_eq!((r.imported, r.skipped, r.dropped), (3, 0, 1));
    assert_eq!(r.unmapped_columns, ["marked_at"]);
    assert_eq!(r.losses["owner_only_mark_not_a_page"], 1);
    {
        let read = s.read().unwrap();
        assert!(crate::owner_only_marks::any_marked(&*read).unwrap());
        assert!(crate::owner_only_marks::is_marked(&*read, 7).unwrap());
        assert!(crate::owner_only_marks::is_marked(&*read, 9).unwrap());
        assert!(!crate::owner_only_marks::is_marked(&*read, 3).unwrap());
        assert!(crate::owner_only_marks::is_row_marked(&*read, "facts", 3).unwrap());
        assert!(!crate::owner_only_marks::is_row_marked(&*read, "takes", 3).unwrap());
    }
    let again = import(&s, "owner_only_marks", rows());
    assert_eq!((again.imported, again.skipped, again.dropped), (0, 3, 1));
}

#[test]
fn a_dropped_mark_does_not_hold_alone_and_global_marks_close_lineage() {
    // A mark of a table the store has no place for is dropped, and the seed takes the held flag from the primary's
    // catalog only, so a dropped mark alone does not hold. A global mark is kept and closes lineage, and it reaches
    // the state the reads check (they refuse rather than read open); it holds only with the primary's flag.
    let s = crate::test_support::store();
    let state = s.owner_only_mark_state().unwrap();
    assert_eq!(
        (state.held, state.closed, state.row_security),
        (false, false, false)
    );
    let r = import(
        &s,
        "owner_only_marks",
        vec![row(&[("row_table", "sources"), ("row_id", "vault")])],
    );
    assert_eq!((r.imported, r.dropped), (0, 1));
    let state = s.owner_only_mark_state().unwrap();
    assert_eq!(
        (state.held, state.closed, state.row_security),
        (false, false, false)
    );
    import(
        &s,
        "owner_only_marks",
        vec![row(&[("row_table", "*"), ("row_id", "unguarded")])],
    );
    let state = s.owner_only_mark_state().unwrap();
    assert_eq!(
        (state.held, state.closed, state.row_security),
        (false, true, false)
    );
    import(
        &s,
        "owner_only_marks",
        vec![row(&[("row_table", "*"), ("row_id", "row_security")])],
    );
    let state = s.owner_only_mark_state().unwrap();
    assert_eq!(
        (state.held, state.closed, state.row_security),
        (false, true, true)
    );
}

/// SQL's open guard reads the primary's held flag, which the seed copies: a global mark alone never turns the guard on.
#[test]
fn a_global_mark_without_the_primary_flag_does_not_hold() {
    let s = crate::test_support::store();
    import(
        &s,
        "owner_only_marks",
        vec![
            row(&[("row_table", "*"), ("row_id", "row_security")]),
            row(&[("row_table", "*"), ("row_id", "unguarded")]),
        ],
    );
    assert_eq!(flags(&s), (false, true, true));
}

/// The control: with the primary's flag copied, the guard is on, and it stays on when the global mark is removed.
#[test]
fn a_global_mark_with_the_primary_flag_still_holds_after_removal() {
    let s = crate::test_support::store();
    ensure_native_context(&s);
    assert!(s.seed_owner_only_held(SEED).unwrap());
    import(&s, "owner_only_marks", vec![mark("*", "unguarded")]);
    assert_eq!(flags(&s), (true, true, false));
    let key = KeyInput {
        sort: "01".to_owned(),
        key: [
            ("row_table".to_owned(), "*".to_owned()),
            ("row_id".to_owned(), "unguarded".to_owned()),
        ]
        .into_iter()
        .collect(),
    };
    let r = s
        .replace_relation_rows(SEED, "owner_only_marks", 1, &[key], &[], &[])
        .unwrap();
    assert_eq!(r.deleted, 1);
    assert_eq!(flags(&s), (true, false, false));
}

/// `(held, closed, row_security)` of the store's mark state.
fn flags(s: &Store) -> (bool, bool, bool) {
    let state = s.owner_only_mark_state().unwrap();
    (state.held, state.closed, state.row_security)
}

fn mark(table: &str, id: &str) -> SeedRow {
    row(&[("row_table", table), ("row_id", id)])
}

fn source_row(owner_only: bool) -> SeedRow {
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
        ("incarnation", "22222222-2222-4222-8222-222222222222"),
        ("created_at", "2025-12-31 23:59:59+00"),
    ])
}

#[test]
fn a_global_unguarded_mark_closes_lineage() {
    let s = crate::test_support::store();
    let r = import(&s, "owner_only_marks", vec![mark("*", "unguarded")]);
    assert_eq!((r.imported, r.dropped), (1, 0));
    assert_eq!(flags(&s), (false, true, false));
}

#[test]
fn a_global_row_security_mark_is_row_security_and_not_closed() {
    let s = crate::test_support::store();
    import(&s, "owner_only_marks", vec![mark("*", "row_security")]);
    assert_eq!(flags(&s), (false, false, true));
}

#[test]
fn an_unknown_global_mark_closes_lineage_like_the_v328_read_mode() {
    let s = crate::test_support::store();
    import(&s, "owner_only_marks", vec![mark("*", "x-unknown")]);
    assert_eq!(flags(&s), (false, true, false));
}

/// The seed copies the primary's held flag from its catalog (`seed_owner_only_held`): a row it imports holds nothing, as a
/// restore with triggers off can leave a mark or an owner-only source the primary never held for.
#[test]
fn a_mark_of_another_table_is_dropped_and_only_the_primary_flag_holds() {
    let s = crate::test_support::store();
    let r = import(&s, "owner_only_marks", vec![mark("sources", "3")]);
    assert_eq!((r.imported, r.dropped), (0, 1));
    assert_eq!(r.losses["owner_only_mark_not_a_page"], 1);
    assert_eq!(flags(&s), (false, false, false));
    ensure_native_context(&s);
    assert!(s.seed_owner_only_held(SEED).unwrap());
    assert_eq!(flags(&s), (true, false, false));
}

#[test]
fn an_owner_only_source_made_open_in_the_seed_is_held_only_by_the_primary_flag() {
    let s = crate::test_support::store();
    import(&s, "sources", vec![source_row(true)]);
    assert!(flags(&s).0);
    import(&s, "sources", vec![source_row(false)]);
    assert_eq!(flags(&s), (false, false, false));

    let s = crate::test_support::store();
    ensure_native_context(&s);
    assert!(s.seed_owner_only_held(SEED).unwrap());
    import(&s, "sources", vec![source_row(true)]);
    import(&s, "sources", vec![source_row(false)]);
    assert_eq!(flags(&s), (true, false, false));
}

#[test]
fn the_seed_carry_holds_a_fresh_store_and_a_second_seed_is_refused() {
    let s = crate::test_support::store();
    assert!(!flags(&s).0);
    ensure_native_context(&s);
    assert!(s.seed_owner_only_held(SEED).unwrap());
    assert_eq!(flags(&s), (true, false, false));
    // Writing it again changes nothing; a store of another seed refuses.
    assert!(!s.seed_owner_only_held(SEED).unwrap());
    let err = s.seed_owner_only_held("seed-2").unwrap_err();
    assert_eq!(err.code, crate::error::INVALID_STATE);
    // The store is still seed-1's: its rows go on importing.
    import(&s, "owner_only_marks", vec![mark("pages", "7")]);
}

#[test]
fn a_new_seed_writes_the_mirror_stamp_and_an_old_seed_reads_closed_and_held() {
    let s = crate::test_support::store();
    import(&s, "owner_only_marks", vec![]);
    let stamp = crate::keys::meta("owner_only_mirror");
    assert!(
        crate::kv::KvRead::get(&*s.read().unwrap(), &stamp)
            .unwrap()
            .is_some()
    );
    assert_eq!(flags(&s), (false, false, false));
    let guard = |s: &Store| {
        let read = s.read().unwrap();
        let sources = crate::owner_only::OwnerOnlySources::read(&*read).unwrap();
        (
            sources.guarded(),
            sources
                .fact_hidden(
                    &*read,
                    crate::owner_only::OwnerOnlyForm::Closed,
                    1,
                    "default",
                )
                .unwrap(),
        )
    };
    assert_eq!(guard(&s), (false, false));
    // A store seeded before the stamp existed: its dropped marks are unknown.
    s.write(|tx| tx.delete(&stamp)).unwrap();
    assert_eq!(flags(&s), (true, true, false));
    // The reads take the same guard, not only the reported state: a closed-form read hides, as the held primary does.
    assert_eq!(guard(&s), (true, true));
}

#[test]
fn a_mark_whose_page_is_gone_reserves_its_page_id() {
    // A mark outlives a hard-deleted page, so it can name an id above every surviving page; the next page written must not take it
    // (it would inherit the deleted page's owner-only mark and be hidden from non-owner reads).
    let s = crate::test_support::store();
    import(
        &s,
        "owner_only_marks",
        vec![
            row(&[("row_table", "pages"), ("row_id", "7")]),
            row(&[("row_table", "facts"), ("row_id", "40")]),
        ],
    );
    // A mark of a fact reserves the fact's id, not a page's.
    let next = s
        .write(|tx| crate::pages::next_id(tx, crate::pages::NEXT_PAGE_ID))
        .unwrap();
    assert_eq!(next, 8);
    let read = s.read().unwrap();
    assert!(!crate::owner_only_marks::is_marked(&*read, next).unwrap());
}

#[test]
fn slug_rename_history_keeps_every_old_to_new_pair() {
    let s = crate::test_support::store();
    let rows = || {
        vec![
            row(&[
                ("source_id", "default"),
                ("old_slug", "people/al"),
                ("new_slug", "people/alice"),
                ("created_at", "2026-03-01 00:00:00+00"),
            ]),
            row(&[
                ("source_id", "default"),
                ("old_slug", "people/al"),
                ("new_slug", "people/alicia"),
            ]),
        ]
    };
    let r = import(&s, "slug_rename_history", rows());
    assert_eq!((r.imported, r.skipped), (2, 0));
    assert_eq!(r.unmapped_columns, ["created_at"]);
    {
        let read = s.read().unwrap();
        assert_eq!(
            crate::aliases::renamed_to(&*read, "default", "people/al").unwrap(),
            ["people/alice", "people/alicia"]
        );
        assert!(
            crate::aliases::renamed_to(&*read, "default", "people/alice")
                .unwrap()
                .is_empty()
        );
    }
    let again = import(&s, "slug_rename_history", rows());
    assert_eq!((again.imported, again.skipped), (0, 2));
}

#[test]
fn a_rename_of_a_missing_source_is_refused() {
    let s = crate::test_support::store();
    ensure_native_context(&s);
    let err = s
        .import_relation(
            SEED,
            "slug_rename_history",
            vec![row(&[
                ("source_id", "nowhere"),
                ("old_slug", "a"),
                ("new_slug", "b"),
            ])],
        )
        .unwrap_err();
    assert_eq!(err.code, SOURCE_NOT_FOUND);
}

fn sha256_hex(text: &str) -> String {
    Sha256::digest(text.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

#[test]
fn fact_withdrawals_keep_the_primary_hash_and_time() {
    let s = crate::test_support::store();
    // A hash that is not the fingerprint of any claim: it is stored as given, not re-fingerprinted.
    let rows = || {
        vec![
            row(&[
                ("source_id", "default"),
                ("visibility", "private"),
                ("subject", "*"),
                ("fact_hash", &sha256_hex("owes acme money")),
                ("withdrawn_at", "2026-03-04 05:06:07.123456+00"),
            ]),
            row(&[
                ("source_id", "default"),
                ("visibility", "world"),
                ("subject", "people/alice"),
                ("fact_hash", "legacy-hash"),
                ("withdrawn_at", "2026-04-05 00:00:00+00"),
            ]),
        ]
    };
    let r = import(&s, "fact_withdrawals", rows());
    assert_eq!((r.imported, r.skipped), (2, 0));
    assert!(r.unmapped_columns.is_empty());
    let claim = |text: &str, visibility: &str| WithdrawalClaim {
        row_num: 1,
        claim: text.into(),
        visibility: visibility.into(),
    };
    let dates = s
        .list_fact_withdrawal_dates("default", &[claim("Owes  ACME money", "private")], None)
        .unwrap();
    assert_eq!(dates.len(), 1);
    assert_eq!(
        timestamp_us(&dates[0].withdrawn_at),
        Some(us("2026-03-04 05:06:07.123456+00"))
    );
    assert!(
        s.list_fact_withdrawal_dates("default", &[claim("owes acme money", "world")], None)
            .unwrap()
            .is_empty()
    );
    assert!(
        s.has_covering_fact_withdrawal(
            "default",
            "private",
            "unused",
            "owes acme money",
            "people/bob"
        )
        .unwrap()
    );
    assert!(
        s.has_covering_fact_withdrawal("default", "world", "legacy-hash", "", "people/alice")
            .unwrap()
    );
    assert!(
        !s.has_covering_fact_withdrawal("default", "world", "legacy-hash", "", "people/bob")
            .unwrap()
    );
    let again = import(&s, "fact_withdrawals", rows());
    assert_eq!((again.imported, again.skipped), (0, 2));
}

#[test]
fn a_withdrawal_needs_a_source_and_a_visibility() {
    let s = crate::test_support::store();
    ensure_native_context(&s);
    let base = [
        ("source_id", "default"),
        ("visibility", "private"),
        ("subject", "*"),
        ("fact_hash", "h"),
        ("withdrawn_at", "2026-03-04 05:06:07+00"),
    ];
    let with = |col: &str, value: &str| {
        let mut r = row(&base);
        r.insert(col.to_owned(), Some(value.to_owned()));
        r
    };
    let err = s
        .import_relation(SEED, "fact_withdrawals", vec![with("source_id", "nowhere")])
        .unwrap_err();
    assert_eq!(err.code, SOURCE_NOT_FOUND);
    let err = s
        .import_relation(SEED, "fact_withdrawals", vec![with("visibility", "secret")])
        .unwrap_err();
    assert_eq!(err.code, INVALID_ARGUMENT);
}

/// A Postgres primary on glibc `en_US.utf8` folds whitespace and case by its locale: it leaves U+0085 in a claim, folds
/// U+1680, and lowercases code points PGLite keeps (U+24B6 and others). Its `gbrain_fact_fingerprint` and
/// `gbrain_fact_fingerprint_v1` of such a claim differ from the store's, and the seed copies its ledger hashes as they
/// are. A later insert of the claim must still be saved expired at the withdrawal time, as the primary's
/// `facts_preserve_withdrawal` trigger saves it.
fn assert_seeded_withdrawal_covers(claim: &str, primary_hash: &str) {
    const AT: &str = "2026-03-04 05:06:07.123456+00";
    let s = crate::test_support::store();
    s.configure_seed_fingerprint_context(SEED, "en-us-v1")
        .unwrap();
    let r = import(
        &s,
        "fact_withdrawals",
        vec![row(&[
            ("source_id", "default"),
            ("visibility", "private"),
            ("subject", "*"),
            ("fact_hash", primary_hash),
            ("withdrawn_at", AT),
        ])],
    );
    assert_eq!((r.imported, r.skipped), (1, 0), "{claim:?}");
    // Repair, label repair and open facts ask `withdrawn_claim`, as the primary's EXISTS over the same row.
    assert!(
        crate::trust::withdrawals::withdrawn_claim(
            &*s.read().unwrap(),
            "default",
            "private",
            claim,
            None
        )
        .unwrap(),
        "withdrawn_claim {claim:?}"
    );
    let expiry = |id: u64| {
        let read = s.read().unwrap();
        let row = crate::facts::read_fact(&*read, id).unwrap().unwrap();
        (row.expired_at_us, row.valid_until_us)
    };
    let withdrawn = Some(us(AT));
    // insertFact: write_fact runs the trigger's twin.
    let one: crate::facts::InsertFactArgs = serde_json::from_value(json!({
        "input": { "fact": claim, "visibility": "private", "source": "chat" },
        "sourceId": "default",
    }))
    .unwrap();
    let id = s.insert_fact(&one).unwrap()["id"].as_u64().unwrap();
    assert_eq!(
        expiry(id),
        (withdrawn, withdrawn),
        "insertFact row {claim:?}"
    );
    // insertFacts: the fence batch runs the same guard.
    let batch: InsertFactsArgs = serde_json::from_value(json!({
        "rows": [{ "fact": claim, "visibility": "private", "source": "mcp:put_page", "row_num": 1,
            "source_markdown_slug": "notes/a" }],
        "sourceId": "default",
    }))
    .unwrap();
    let ids: Vec<u64> =
        serde_json::from_value(s.insert_facts(&batch).unwrap()["ids"].clone()).unwrap();
    assert_eq!(
        expiry(ids[0]),
        (withdrawn, withdrawn),
        "insertFacts row {claim:?}"
    );
}

/// The hashes were probed on Postgres 16 in a database with `datcollate` and `datctype` `en_US.utf8` (glibc 2.39).
#[test]
fn a_seeded_en_us_withdrawal_still_expires_a_new_row_of_its_claim() {
    for (claim, primary_hash) in [
        // gbrain_fact_fingerprint: U+0085 kept, the sentence dot dropped.
        (
            "Alpha\u{85}Beta.",
            "aa0ba198c62bb24a1ec70caff7f8a53d7e423117ac7cb452e1d5e77251bba9ec",
        ),
        // gbrain_fact_fingerprint_v1 (a ledger row from before v174): U+0085 and the dot kept.
        (
            "Alpha\u{85}Beta.",
            "1307b1a4c5c4075976f02e9a9e958d15637aef9411454ed9b48008db1507d28d",
        ),
        // U+1680 folds to a space.
        (
            "Alpha\u{1680}Beta.",
            "1a989ea86150171c687b0727f218eedbb94c4665a7da9b0add1bf5de607f2bf1",
        ),
        (
            "Alpha\u{1680}Beta.",
            "1764b1b906e9be477ba15605fb175e52ddfd4126ced91a4382af71b2c0f6207a",
        ),
        // U+24B6 lowercases to U+24D0, which PGLite keeps.
        (
            "\u{24B6}lpha Beta.",
            "cd57259eaff5d4e5cfd1628ed5da065f1b98afdfb79ca296b57174dbbe95d0f9",
        ),
        (
            "\u{24B6}lpha Beta.",
            "ff67afe19b76c13047c36475d91c269a5c98758715e019622ee2776fe78dffe2",
        ),
        // Code points above the BMP and the single-code-point ranges of the table.
        (
            "\u{10570} x \u{2C2F}\u{A7F5}.",
            "763524609a0e26f9481506a683b146e0fa639745b01a39b3d456303acacf8dc0",
        ),
        (
            " \u{10570}\u{85}x\u{2C2F}\u{1680}\u{A7C0} ",
            "2a983942761ba688ca70423a16b670931c8357ffa7dda9655d0bc40d846ea0e7",
        ),
        // The last two ranges of the table, alone in a claim.
        (
            "\u{1058C}",
            "233cc7723542d8a639a56c60c8b300771699697954f36a4968e4ee96d9350ad2",
        ),
        (
            "x \u{10595} y.",
            "f759f081c8ab9edffcfa96138f14ccb7951ccc34fb189f83cdb6933690fbee6a",
        ),
    ] {
        assert_seeded_withdrawal_covers(claim, primary_hash);
    }
}

#[test]
fn page_purges_keep_the_tombstone_the_purge_count_reads() {
    let s = crate::test_support::store();
    let facts: Vec<Value> = ["early", "purged", "notes/gone"]
        .iter()
        .map(|c| {
            json!({ "fact": format!("claim {c}"), "visibility": "private", "source": "mcp:put_page",
                "valid_from": "2026-01-01T00:00:00.000Z", "context": format!("{c} \u{2014} x") })
        })
        .collect();
    let insert: InsertFactsArgs =
        serde_json::from_value(json!({ "rows": facts, "sourceId": "default" })).unwrap();
    // The facts go in after the seed: a store that holds them is not fresh.
    let rows = || {
        vec![
            row(&[
                ("source_id", "default"),
                ("content_hash", "h1"),
                ("slug", "early"),
                ("request_id", "0a1b2c3d-0000-4000-8000-00000000000a"),
                ("purged_at", "1970-01-01 00:00:00+00"),
            ]),
            row(&[
                ("source_id", "default"),
                ("content_hash", "h2"),
                ("slug", "purged"),
                ("purged_at", "2999-01-01 00:00:00+00"),
            ]),
        ]
    };
    let r = import(&s, "page_purges", rows());
    assert_eq!((r.imported, r.skipped), (2, 0));
    assert!(r.unmapped_columns.is_empty());
    s.insert_facts(&insert).unwrap();
    // `early` was purged before its fact and has no `/`; `purged` is evidenced; `notes/gone` has no tombstone.
    let count = s
        .count_purged_page_facts(&PurgedCountArgs {
            source_ids: vec!["default".into()],
            limit: 10,
        })
        .unwrap();
    assert_eq!(count, vec![true, false]);
    let read = s.read().unwrap();
    // The trunk's fact-family rows end each text part with a NUL (`facts::text_key`).
    let mut key = vec![crate::keys::FACT, 0x0C];
    for part in ["default", "h1"] {
        key.extend_from_slice(part.as_bytes());
        key.push(0);
    }
    let stored: Value = crate::get_json(&*read, &key).unwrap().unwrap();
    assert_eq!(
        stored,
        json!({ "slug": "early", "request_id": "0a1b2c3d-0000-4000-8000-00000000000a", "purged_at_us": 0 })
    );
    drop(read);
    let again = import(&s, "page_purges", rows());
    assert_eq!((again.imported, again.skipped), (0, 2));
}

#[test]
fn oauth_clients_keep_the_spend_columns_and_report_the_rest() {
    let s = crate::test_support::store();
    let rows = || {
        vec![
            row(&[
                ("client_id", "c-agent"),
                ("client_name", "Agent One"),
                ("scope", "read agent"),
                ("budget_usd_per_day", "5.00"),
                ("client_secret_hash", "abc"),
                ("redirect_uris", "{https://example.test/cb}"),
                ("grant_types", "{client_credentials}"),
                ("federated_read", "{}"),
                ("bound_max_concurrent", "1"),
                ("grant_revision", "0"),
                ("private_pages", "none"),
                ("created_at", "2026-01-02 03:04:05+00"),
            ]),
            row(&[
                ("client_id", "c-bound"),
                ("client_name", "Bound"),
                ("bound_tools", "{search,\"get page\"}"),
            ]),
            row(&[
                ("client_id", "c-gone"),
                ("client_name", "Gone"),
                ("scope", "agent"),
                ("deleted_at", "2026-02-03 04:05:06+00"),
            ]),
            row(&[("client_id", "c-plain"), ("client_name", "Plain")]),
        ]
    };
    let r = import(&s, "oauth_clients", rows());
    assert_eq!((r.imported, r.skipped), (4, 0));
    assert_eq!(
        r.unmapped_columns,
        ["client_secret_hash", "created_at", "redirect_uris"]
    );
    assert_eq!(
        s.read_client_budget_usd("c-agent").unwrap().as_deref(),
        Some("5.00")
    );
    assert_eq!(s.read_client_budget_usd("c-plain").unwrap(), None);
    // The admin spend view lists live clients that hold the agent scope or are bound to tools.
    let listed = s.read_agent_client_spend().unwrap();
    let ids: Vec<&str> = listed
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["client_id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["c-agent", "c-bound"]);
    assert_eq!(listed[0]["client_name"], "Agent One");
    assert_eq!(listed[0]["cap_usd_per_day"], 5.0);
    assert_eq!(listed[1]["cap_usd_per_day"], Value::Null);
    let again = import(&s, "oauth_clients", rows());
    assert_eq!((again.imported, again.skipped), (0, 4));
}

// ---- marks of facts, takes and timeline entries ------------------------------------------------

/// A seeded store with a public holding page and two otherwise equal rows of each kind.
struct Rows {
    s: Store,
    facts: [u64; 2],
    takes: [u64; 2],
    timeline: [u64; 2],
}

fn de<T: serde::de::DeserializeOwned>(v: Value) -> T {
    serde_json::from_value(v).unwrap()
}

/// The Fn-form non-owner policy, or the `off` form a read run by the owner renders.
fn policy(form: &str) -> Value {
    json!({ "honorAliases": true, "entityPrivacy": true, "ownerOnly": form })
}

/// `primary_held`: the seed copied the primary's held flag before any row, as it does for a held primary.
fn rows_store(primary_held: bool) -> Rows {
    let s = crate::test_support::store();
    if primary_held {
        ensure_native_context(&s);
        assert!(s.seed_owner_only_held(SEED).unwrap());
    } else {
        import(&s, "owner_only_marks", vec![]);
    }
    let page: crate::pages::PageInput =
        de(json!({ "type": "note", "title": "Holder", "compiled_truth": "x" }));
    let page_id = s
        .put_page("notes/holder", &page, &Default::default())
        .unwrap()["id"]
        .as_u64()
        .unwrap();
    let inserts: Vec<Value> = ["alpha", "beta"]
        .iter()
        .map(|name| {
            json!({
                "fact": format!("{name} heron"), "entity_slug": "notes/holder",
                "visibility": "world", "source": "fence", "valid_from": "2026-01-01T00:00:00.000Z",
            })
        })
        .collect();
    let facts: crate::facts::InsertFactsArgs =
        de(json!({ "sourceId": "default", "rows": inserts }));
    s.insert_facts(&facts).unwrap();
    let takes: Vec<crate::takes::TakeInput> = ["alpha", "beta"]
        .iter()
        .enumerate()
        .map(|(n, name)| {
            de(json!({
                "page_id": page_id, "row_num": n + 1, "claim": format!("heron {name}"),
                "kind": "take", "holder": "alice-example", "weight": 0.5, "active": true,
            }))
        })
        .collect();
    s.add_takes_batch(&takes).unwrap();
    for (day, name) in ["alpha", "beta"].iter().enumerate() {
        let entry: crate::timeline::TimelineInput = de(json!({
            "date": format!("2026-02-0{}", day + 1), "summary": format!("heron {name}"),
        }));
        assert!(
            s.add_timeline_entry("notes/holder", &entry, &Default::default())
                .unwrap()
        );
    }
    let mut rows = Rows {
        s,
        facts: [0; 2],
        takes: [0; 2],
        timeline: [0; 2],
    };
    // Row ids in the order the rows were written: alpha first, beta second.
    let ids = |rows: Vec<Value>| -> [u64; 2] {
        let mut ids: Vec<u64> = rows.iter().map(|r| r["id"].as_u64().unwrap()).collect();
        ids.sort_unstable();
        ids.try_into().unwrap()
    };
    rows.facts = ids(fact_rows(&rows.s, None));
    rows.takes = ids(take_rows(&rows.s, None));
    rows.timeline = ids(timeline_rows(&rows.s, None));
    rows
}

fn fact_rows(s: &Store, form: Option<&str>) -> Vec<Value> {
    let mut query = json!({ "sourceId": "default", "entitySlug": "notes/holder", "activeOnly": true, "limit": 50 });
    if let Some(form) = form {
        query["excludePrivate"] = policy(form);
    }
    s.list_facts_by_entity(&de(query)).unwrap()
}

fn take_rows(s: &Store, form: Option<&str>) -> Vec<Value> {
    let mut query = json!({ "page_slug": "notes/holder", "active": null, "limit": 100 });
    if let Some(form) = form {
        query["exclude_private"] = policy(form);
    }
    s.list_takes(&de(query)).unwrap()
}

fn take_hits(s: &Store, form: Option<&str>) -> Vec<Value> {
    let mut query = json!({ "query": "heron", "limit": 10 });
    if let Some(form) = form {
        query["exclude_private"] = policy(form);
    }
    s.search_takes(&de(query)).unwrap()
}

fn timeline_rows(s: &Store, form: Option<&str>) -> Vec<Value> {
    let mut query = json!({ "limit": 50 });
    if let Some(form) = form {
        query["excludePrivate"] = policy(form);
    }
    s.get_timeline("notes/holder", &de(query)).unwrap()
}

fn texts(rows: &[Value], field: &str) -> Vec<String> {
    let mut out: Vec<String> = rows
        .iter()
        .map(|r| r[field].as_str().unwrap().to_owned())
        .collect();
    out.sort();
    out
}

fn mark_row(rows: &Rows, table: &str, id: u64) {
    let r = import(
        &rows.s,
        "owner_only_marks",
        vec![mark(table, &id.to_string())],
    );
    assert_eq!(
        (r.imported, r.dropped),
        (1, 0),
        "the mark of a {table} row was not kept"
    );
}

#[test]
fn a_seeded_fact_mark_hides_the_fact_from_a_non_owner() {
    let rows = rows_store(true);
    mark_row(&rows, "facts", rows.facts[0]);
    let alpha_beta = ["alpha heron", "beta heron"];
    // The Fn non-owner read returns only the unmarked fact; the owner and the off form read both.
    assert_eq!(
        texts(&fact_rows(&rows.s, Some("fn")), "fact"),
        ["beta heron"]
    );
    assert_eq!(texts(&fact_rows(&rows.s, None), "fact"), alpha_beta);
    assert_eq!(texts(&fact_rows(&rows.s, Some("off")), "fact"), alpha_beta);
}

#[test]
fn a_seeded_take_mark_hides_the_take_from_native_list_and_search() {
    let rows = rows_store(true);
    mark_row(&rows, "takes", rows.takes[0]);
    let claims = |rows: Vec<Value>| texts(&rows, "claim");
    assert_eq!(claims(take_rows(&rows.s, Some("fn"))), ["heron beta"]);
    assert_eq!(claims(take_hits(&rows.s, Some("fn"))), ["heron beta"]);
    for form in [None, Some("off")] {
        assert_eq!(
            claims(take_rows(&rows.s, form)),
            ["heron alpha", "heron beta"]
        );
        assert_eq!(
            claims(take_hits(&rows.s, form)),
            ["heron alpha", "heron beta"]
        );
    }
}

#[test]
fn a_seeded_timeline_mark_hides_the_entry_from_get_timeline() {
    let rows = rows_store(true);
    mark_row(&rows, "timeline_entries", rows.timeline[0]);
    let summaries = |rows: Vec<Value>| texts(&rows, "summary");
    assert_eq!(
        summaries(timeline_rows(&rows.s, Some("fn"))),
        ["heron beta"]
    );
    for form in [None, Some("off")] {
        assert_eq!(
            summaries(timeline_rows(&rows.s, form)),
            ["heron alpha", "heron beta"]
        );
    }
}

/// SQL's open guard (`gbrain_owner_only_lineage()`) reads only an owner-only source or the held flag, and the seed copies the
/// primary's flag: a mark of a row alone turns nothing on, so the Fn reads return both rows and the state is not held.
#[test]
fn a_row_mark_without_the_held_flag_hides_nothing() {
    let rows = rows_store(false);
    mark_row(&rows, "facts", rows.facts[0]);
    mark_row(&rows, "takes", rows.takes[0]);
    mark_row(&rows, "timeline_entries", rows.timeline[0]);
    assert_eq!(flags(&rows.s), (false, false, false));
    assert_eq!(fact_rows(&rows.s, Some("fn")).len(), 2);
    assert_eq!(take_rows(&rows.s, Some("fn")).len(), 2);
    assert_eq!(take_hits(&rows.s, Some("fn")).len(), 2);
    assert_eq!(timeline_rows(&rows.s, Some("fn")).len(), 2);
}

#[test]
fn a_followed_mark_removal_shows_the_row_again() {
    let rows = rows_store(true);
    let marks = [
        ("facts", rows.facts[0]),
        ("takes", rows.takes[0]),
        ("timeline_entries", rows.timeline[0]),
    ];
    for (table, id) in marks {
        mark_row(&rows, table, id);
    }
    assert_eq!(fact_rows(&rows.s, Some("fn")).len(), 1);
    assert_eq!(take_rows(&rows.s, Some("fn")).len(), 1);
    assert_eq!(timeline_rows(&rows.s, Some("fn")).len(), 1);
    for (n, (table, id)) in marks.into_iter().enumerate() {
        let key = KeyInput {
            sort: format!("{:02x}", n + 1),
            key: [
                ("row_table".to_owned(), table.to_owned()),
                ("row_id".to_owned(), id.to_string()),
            ]
            .into_iter()
            .collect(),
        };
        let r = rows
            .s
            .replace_relation_rows(SEED, "owner_only_marks", 1, &[key], &[], &[])
            .unwrap();
        assert_eq!(r.deleted, 1, "{table}");
    }
    assert_eq!(fact_rows(&rows.s, Some("fn")).len(), 2);
    assert_eq!(take_rows(&rows.s, Some("fn")).len(), 2);
    assert_eq!(timeline_rows(&rows.s, Some("fn")).len(), 2);
    // The held flag is sticky: removing the marks does not turn it off.
    assert!(flags(&rows.s).0);
}

/// A mark can name a row the seed has not imported yet (the marks come first): the id counter moves past it, so the
/// next row written never takes an id the primary already used.
#[test]
fn a_row_mark_reserves_the_id_of_its_row() {
    let s = crate::test_support::store();
    import(
        &s,
        "owner_only_marks",
        vec![
            mark("facts", "40"),
            mark("takes", "50"),
            mark("timeline_entries", "60"),
        ],
    );
    let next = |counter: &str| s.write(|tx| crate::pages::next_id(tx, counter)).unwrap();
    assert_eq!(next(crate::facts::COUNTER), 41);
    assert_eq!(next(crate::takes::NEXT_TAKE_ID), 51);
    assert_eq!(next(crate::timeline::NEXT_TIMELINE_ID), 61);
}

// ---- the reads of takes and timeline entries that do not go through list, search or get_timeline ----

/// The ids of the two takes in `rows`, embedded on the two axes: alpha on the first, beta on the second.
fn embed_takes(rows: &Rows) {
    rows.s.set_config("embedding_dimensions", "2").unwrap();
    for (n, vector) in [[1.0, 0.0], [0.9, 0.1]].into_iter().enumerate() {
        let row = crate::embeddings::TakeEmbeddingInput {
            take_id: rows.takes[n],
            embedding: vector.to_vec(),
            claim: ["heron alpha", "heron beta"][n].to_owned(),
            model: "openai:text-embedding-3-large".to_owned(),
        };
        assert_eq!(rows.s.update_take_embeddings(&[row]).unwrap(), 1);
    }
}

fn take_vector_hits(s: &Store, form: Option<&str>) -> Vec<String> {
    let mut options = json!({ "limit": 10 });
    if let Some(form) = form {
        options["exclude_private"] = policy(form);
    }
    let found = s.search_takes_vector(&[1.0, 0.0], &de(options)).unwrap();
    found
        .iter()
        .map(|r| r["claim"].as_str().unwrap().to_owned())
        .collect()
}

#[test]
fn a_seeded_take_mark_hides_the_take_from_vector_search() {
    let rows = rows_store(true);
    embed_takes(&rows);
    mark_row(&rows, "takes", rows.takes[0]);
    assert_eq!(take_vector_hits(&rows.s, Some("fn")), ["heron beta"]);
    // The owner, the off form and a read with no policy still rank both takes.
    for form in [None, Some("off")] {
        assert_eq!(
            take_vector_hits(&rows.s, form),
            ["heron alpha", "heron beta"]
        );
    }
}

/// Resolves both takes of `rows` the way an MCP caller does, and counts them under `form`.
fn resolved_count(rows: &Rows, form: Option<&str>) -> u64 {
    let mut input = json!({});
    if let Some(form) = form {
        input["excludePrivate"] = policy(form);
    }
    rows.s.count_mcp_resolved_takes(&de(input)).unwrap()
}

#[test]
fn a_seeded_take_mark_hides_the_take_from_the_resolved_count() {
    let rows = rows_store(true);
    let page_id = take_rows(&rows.s, None)[0]["page_id"].as_u64().unwrap();
    for row_num in [1, 2] {
        let input: crate::takes::ResolveTakeInput = de(json!({
            "page_id": page_id, "row_num": row_num,
            "resolution": { "quality": "correct", "outcome": true, "resolved_by": "mcp:test" },
        }));
        assert_eq!(rows.s.resolve_take(&input).unwrap(), "ok");
    }
    mark_row(&rows, "takes", rows.takes[0]);
    assert_eq!(resolved_count(&rows, Some("fn")), 1);
    for form in [None, Some("off")] {
        assert_eq!(resolved_count(&rows, form), 2);
    }
}

/// The timeline reads that join entries to their pages, with the entry of `rows.timeline[0]` marked: each must leave it out
/// under the Fn form and keep it for the owner and the off form.
fn dated(rows: &Rows, form: Option<&str>) -> [Vec<String>; 4] {
    let with = |mut options: Value| {
        if let Some(form) = form {
            options["excludePrivate"] = policy(form);
        }
        options
    };
    let summaries = |found: Vec<Value>| {
        found
            .iter()
            .map(|r| r["summary"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    let on_day = rows
        .s
        .get_timeline_for_date("2026-02-01", &de(with(json!({}))))
        .unwrap();
    let since = rows
        .s
        .get_since("2026-01-01", &de(with(json!({ "limit": 50 }))))
        .unwrap();
    let this_day = rows
        .s
        .get_on_this_day(&de(with(json!({ "date": "2027-02-01" }))))
        .unwrap();
    let seen = rows
        .s
        .get_last_seen("notes/holder", &de(with(json!({ "asof": "2026-02-01" }))))
        .unwrap();
    [
        summaries(on_day),
        summaries(since),
        summaries(this_day),
        vec![seen["last_date"].as_str().unwrap_or("none").to_owned()],
    ]
}

#[test]
fn a_seeded_timeline_mark_hides_the_entry_from_the_dated_reads() {
    let rows = rows_store(true);
    mark_row(&rows, "timeline_entries", rows.timeline[0]);
    let [on_day, since, this_day, seen] = dated(&rows, Some("fn"));
    assert!(on_day.is_empty(), "get_timeline_for_date: {on_day:?}");
    assert_eq!(since, ["heron beta"], "get_since");
    assert!(this_day.is_empty(), "get_on_this_day: {this_day:?}");
    // The marked entry is the only one on or before the day, so nothing was seen.
    assert_eq!(seen, ["none"], "get_last_seen");
    for form in [None, Some("off")] {
        let [on_day, since, this_day, seen] = dated(&rows, form);
        assert_eq!(on_day, ["heron alpha"]);
        assert_eq!(since, ["heron alpha", "heron beta"]);
        assert_eq!(this_day, ["heron alpha"]);
        assert_eq!(seen, ["2026-02-01"]);
    }
}

#[test]
fn a_seeded_timeline_mark_hides_an_entry_that_has_an_event_page() {
    let rows = rows_store(true);
    let page: crate::pages::PageInput =
        de(json!({ "type": "note", "title": "Event", "compiled_truth": "y" }));
    rows.s
        .put_page("notes/event", &page, &Default::default())
        .unwrap();
    let projected = rows
        .s
        .upsert_event_projection(&de(json!({
            "depthSlug": "notes/holder", "eventSlug": "notes/event",
            "date": "2026-03-01", "summary": "heron event",
        })))
        .unwrap();
    assert_eq!(projected["projected"], true);
    let event_entry = timeline_rows(&rows.s, None)
        .iter()
        .find(|r| r["summary"] == "heron event")
        .map(|r| r["id"].as_u64().unwrap())
        .expect("the projected entry is listed");
    mark_row(&rows, "timeline_entries", event_entry);
    let since = |form: Option<&str>| {
        let mut options = json!({ "limit": 50 });
        if let Some(form) = form {
            options["excludePrivate"] = policy(form);
        }
        let found = rows.s.get_since("2026-01-01", &de(options)).unwrap();
        texts(&found, "summary")
    };
    assert_eq!(since(Some("fn")), ["heron alpha", "heron beta"]);
    assert_eq!(since(None), ["heron alpha", "heron beta", "heron event"]);
    let day = rows
        .s
        .get_timeline_for_date("2026-03-01", &de(json!({ "excludePrivate": policy("fn") })))
        .unwrap();
    assert!(day.is_empty());
}

// ---- the held flag comes only from the primary ------------------------------------------------

/// One mark row and its digest, for a follow call: the sort key byte is `n`.
fn followed_mark(n: u8, table: &str, id: u64) -> (KeyInput, SeedRow, crate::seed::DigestInput) {
    let row = mark(table, &id.to_string());
    let key = KeyInput {
        sort: format!("{n:02x}"),
        key: [
            ("row_table".to_owned(), table.to_owned()),
            ("row_id".to_owned(), id.to_string()),
        ]
        .into_iter()
        .collect(),
    };
    let digest = crate::seed::DigestInput {
        sort: format!("{n:02x}"),
        digest: format!("{n:064x}"),
    };
    (key, row, digest)
}

fn follow_marks(rows: &Rows, marks: &[(&str, u64)]) {
    for (n, (table, id)) in marks.iter().enumerate() {
        let (key, row, digest) = followed_mark(n as u8 + 1, table, *id);
        let r = rows
            .s
            .replace_relation_rows(SEED, "owner_only_marks", 1, &[key], &[row], &[digest])
            .unwrap();
        assert_eq!(r.upserted, 1, "{table}");
    }
}

fn unfollow_marks(rows: &Rows, marks: &[(&str, u64)]) {
    for (n, (table, id)) in marks.iter().enumerate() {
        let (key, _, _) = followed_mark(n as u8 + 1, table, *id);
        let r = rows
            .s
            .replace_relation_rows(SEED, "owner_only_marks", 1, &[key], &[], &[])
            .unwrap();
        assert_eq!(r.deleted, 1, "{table}");
    }
}

/// How many rows each Fn-form read returns: facts, takes, timeline entries.
fn visible(rows: &Rows) -> (usize, usize, usize) {
    (
        fact_rows(&rows.s, Some("fn")).len(),
        take_rows(&rows.s, Some("fn")).len(),
        timeline_rows(&rows.s, Some("fn")).len(),
    )
}

/// A mark the follow inserts for a row never turns the guard on: from a seed whose primary was not held, the store stays
/// not held, hides nothing, and still hides nothing after the mark is removed.
#[test]
fn a_followed_row_mark_never_holds_a_store_the_primary_did_not_hold() {
    let rows = rows_store(false);
    let marks = [
        ("facts", rows.facts[0]),
        ("takes", rows.takes[0]),
        ("timeline_entries", rows.timeline[0]),
    ];
    assert_eq!(flags(&rows.s), (false, false, false));
    follow_marks(&rows, &marks);
    assert_eq!(flags(&rows.s), (false, false, false));
    assert_eq!(visible(&rows), (2, 2, 2));
    unfollow_marks(&rows, &marks);
    assert_eq!(flags(&rows.s), (false, false, false));
    assert_eq!(visible(&rows), (2, 2, 2));
}

/// With the primary's flag copied, the same followed marks hide their rows, and removing them shows the rows again while the
/// flag stays on.
#[test]
fn a_followed_row_mark_hides_while_the_primary_is_held_and_the_flag_stays_after_removal() {
    let rows = rows_store(true);
    let marks = [
        ("facts", rows.facts[0]),
        ("takes", rows.takes[0]),
        ("timeline_entries", rows.timeline[0]),
    ];
    follow_marks(&rows, &marks);
    assert_eq!(flags(&rows.s), (true, false, false));
    assert_eq!(visible(&rows), (1, 1, 1));
    unfollow_marks(&rows, &marks);
    assert_eq!(flags(&rows.s), (true, false, false));
    assert_eq!(visible(&rows), (2, 2, 2));
}

/// A global mark the follow inserts is no more a hold than a row mark is: the held flag is copied from the primary alone.
#[test]
fn a_followed_global_mark_never_holds_a_store_the_primary_did_not_hold() {
    let rows = rows_store(false);
    follow_marks(&rows, &[("*", 1)]);
    assert!(!flags(&rows.s).0);
    unfollow_marks(&rows, &[("*", 1)]);
    assert!(!flags(&rows.s).0);
}

// ---- an id a database cannot hold ---------------------------------------------------------------

fn counter(s: &Store, name: &str) -> Option<Vec<u8>> {
    s.read().unwrap().get(&crate::keys::meta(name)).unwrap()
}

#[test]
fn a_mark_with_an_id_beyond_the_database_range_is_dropped_and_moves_no_counter() {
    let s = crate::test_support::store();
    import(&s, "owner_only_marks", vec![]);
    let counters = [
        ("pages", crate::pages::NEXT_PAGE_ID),
        ("facts", crate::facts::COUNTER),
        ("takes", crate::takes::NEXT_TAKE_ID),
        ("timeline_entries", crate::timeline::NEXT_TIMELINE_ID),
    ];
    let before: Vec<_> = counters.iter().map(|(_, c)| counter(&s, c)).collect();
    // One past a bigint, and the largest unsigned number: the second one made the counter's `id + 1` overflow. No row of
    // the primary has such an id, so the mark protects none and the import goes on.
    for id in ["9223372036854775808", "18446744073709551615"] {
        for (table, _) in counters {
            let r = import(&s, "owner_only_marks", vec![mark(table, id)]);
            assert_eq!((r.imported, r.dropped), (0, 1), "{table} {id}");
            assert_eq!(r.losses["owner_only_mark_not_a_row_id"], 1, "{table} {id}");
        }
    }
    let after: Vec<_> = counters.iter().map(|(_, c)| counter(&s, c)).collect();
    assert_eq!(before, after);
    assert_eq!(flags(&s), (false, false, false));
    // The next allocation still works, and a mark within range is still taken.
    let next = |name: &str| s.write(|tx| crate::pages::next_id(tx, name)).unwrap();
    assert_eq!(next(crate::facts::COUNTER), 1);
    assert_eq!(next(crate::takes::NEXT_TAKE_ID), 1);
    let r = import(
        &s,
        "owner_only_marks",
        vec![mark("takes", "9223372036854775806")],
    );
    assert_eq!((r.imported, r.dropped), (1, 0));
    assert_eq!(next(crate::takes::NEXT_TAKE_ID), 9223372036854775807);
}

// ---- a mark whose text names no row ----------------------------------------------------------------

/// `owner_only_marks.row_id` is text on the primary and matches a row only as `id::text`, so text that is no id there
/// protects no row.
const NO_ROW_TEXTS: [&str; 7] = ["abc", "", "0", "-5", " 7", "7.0", "9223372036854775808"];

const MARKED_TABLES: [&str; 4] = ["pages", "facts", "takes", "timeline_entries"];

#[test]
fn a_mark_whose_row_id_is_not_a_number_is_dropped_hides_nothing_and_the_import_goes_on() {
    for table in MARKED_TABLES {
        for text in NO_ROW_TEXTS {
            let rows = rows_store(true);
            let counters = [
                counter(&rows.s, crate::pages::NEXT_PAGE_ID),
                counter(&rows.s, crate::facts::COUNTER),
                counter(&rows.s, crate::takes::NEXT_TAKE_ID),
                counter(&rows.s, crate::timeline::NEXT_TIMELINE_ID),
            ];
            let r = import(
                &rows.s,
                "owner_only_marks",
                vec![mark(table, text), mark("facts", &rows.facts[0].to_string())],
            );
            let what = format!("{table} {text:?}");
            assert_eq!((r.imported, r.dropped), (1, 1), "{what}");
            assert_eq!(r.losses["owner_only_mark_not_a_row_id"], 1, "{what}");
            // Only the mark after it took effect: the dropped one hides no row and moves no counter.
            assert_eq!(visible(&rows), (1, 2, 2), "{what}");
            let read = rows.s.read().unwrap();
            assert!(
                !crate::owner_only_marks::is_marked(&*read, 1).unwrap(),
                "{what}"
            );
            drop(read);
            let after = [
                counter(&rows.s, crate::pages::NEXT_PAGE_ID),
                counter(&rows.s, crate::facts::COUNTER),
                counter(&rows.s, crate::takes::NEXT_TAKE_ID),
                counter(&rows.s, crate::timeline::NEXT_TIMELINE_ID),
            ];
            assert_eq!(counters, after, "{what}");
        }
    }
}

#[test]
fn a_followed_mark_whose_row_id_is_not_a_number_is_dropped_and_its_removal_changes_nothing() {
    for table in MARKED_TABLES {
        let rows = rows_store(true);
        let key = KeyInput {
            sort: "01".to_owned(),
            key: [
                ("row_table".to_owned(), table.to_owned()),
                ("row_id".to_owned(), "abc".to_owned()),
            ]
            .into_iter()
            .collect(),
        };
        let digest = crate::seed::DigestInput {
            sort: "01".to_owned(),
            digest: format!("{:064x}", 1),
        };
        let r = rows
            .s
            .replace_relation_rows(
                SEED,
                "owner_only_marks",
                1,
                std::slice::from_ref(&key),
                &[mark(table, "abc")],
                &[digest],
            )
            .unwrap();
        assert_eq!((r.upserted, r.dropped), (0, 1), "{table}");
        assert_eq!(visible(&rows), (2, 2, 2), "{table}");
        let r = rows
            .s
            .replace_relation_rows(SEED, "owner_only_marks", 1, &[key], &[], &[])
            .unwrap();
        assert_eq!(r.deleted, 1, "{table}");
        assert_eq!(visible(&rows), (2, 2, 2), "{table}");
    }
}

#[test]
fn a_seeded_store_says_shared_only_from_a_holder_it_holds() {
    let s = crate::test_support::store();
    let r = import(
        &s,
        "oauth_clients",
        vec![
            row(&[
                ("client_id", "c-own"),
                ("client_name", "Own"),
                ("member_id", "owner-a"),
            ]),
            row(&[("client_id", "c-free"), ("client_name", "Free")]),
        ],
    );
    assert_eq!((r.imported, r.unmapped_columns.len()), (2, 0));
    assert_eq!(s.list_unbound_client_ids().unwrap(), ["c-free"]);
    // The seed copies no access members, so a seeded store that finds no other holder cannot say whether the brain is
    // shared: whoami reads null.
    let refused = s.has_non_owner_access_holder("owner-a").unwrap_err();
    assert_eq!(refused.code, crate::error::INVALID_STATE);
    import(
        &s,
        "oauth_clients",
        vec![row(&[
            ("client_id", "c-bob"),
            ("client_name", "Bob"),
            ("member_id", "bob-example"),
        ])],
    );
    assert_eq!(s.list_unbound_client_ids().unwrap(), ["c-free"]);
    // A live app bound to another member shows the brain is shared, whatever the seed left out.
    assert!(s.has_non_owner_access_holder("owner-a").unwrap());
    // With bob-example as owner, the app bound to owner-a is the other holder.
    assert!(s.has_non_owner_access_holder("bob-example").unwrap());
    let nul = s.import_relation(
        SEED,
        "oauth_clients",
        vec![row(&[
            ("client_id", "c-nul"),
            ("client_name", "Nul"),
            ("member_id", "a\0b"),
        ])],
    );
    assert_eq!(nul.unwrap_err().code, INVALID_ARGUMENT);
}

// Independent primary digests: sha256 of en_US current U+0085 and ASCII current, respectively.
const LOCALE_U85: &str = "aa0ba198c62bb24a1ec70caff7f8a53d7e423117ac7cb452e1d5e77251bba9ec";
const LOCALE_ASCII: &str = "1a989ea86150171c687b0727f218eedbb94c4665a7da9b0add1bf5de607f2bf1";
const LOCALE_AT: &str = "2026-03-04 05:06:07+00";

fn locale_ledger(s: &Store, hash: &str, subject: &str) {
    s.configure_seed_fingerprint_context(SEED, "en-us-v1")
        .unwrap();
    import(
        s,
        "fact_withdrawals",
        vec![row(&[
            ("source_id", "default"),
            ("visibility", "private"),
            ("subject", subject),
            ("fact_hash", hash),
            ("withdrawn_at", LOCALE_AT),
        ])],
    );
}

fn locale_insert(s: &Store, claim: &str) -> u64 {
    let args = serde_json::from_value(json!({
        "input": {"fact":claim,"visibility":"private","source":"chat"},
        "sourceId":"default"
    }))
    .unwrap();
    s.insert_fact(&args).unwrap()["id"].as_u64().unwrap()
}

#[test]
fn locale_regression_native_ogham_does_not_expire_a_distinct_claim() {
    let s = crate::test_support::store();
    s.insert_fact_withdrawal("default", "private", "Alpha Beta", "*", None)
        .unwrap();
    let id = locale_insert(&s, "Alpha\u{1680}Beta");
    assert!(
        crate::facts::read_fact(&*s.read().unwrap(), id)
            .unwrap()
            .unwrap()
            .expired_at_us
            .is_none()
    );
    assert!(
        !crate::trust::withdrawals::withdrawn_claim(
            &*s.read().unwrap(),
            "default",
            "private",
            "Alpha\u{1680}Beta",
            None
        )
        .unwrap()
    );
}

#[test]
fn locale_regression_native_circled_case_does_not_expire_a_distinct_claim() {
    let s = crate::test_support::store();
    s.insert_fact_withdrawal("default", "private", "ⓐ", "*", None)
        .unwrap();
    let id = locale_insert(&s, "Ⓐ");
    assert!(
        crate::facts::read_fact(&*s.read().unwrap(), id)
            .unwrap()
            .unwrap()
            .expired_at_us
            .is_none()
    );
}

#[test]
fn locale_regression_seeded_is_withdrawn_agrees_with_insert() {
    let s = crate::test_support::store();
    locale_ledger(&s, LOCALE_U85, "*");
    assert!(
        s.is_fact_withdrawn("default", Some("private"), "Alpha\u{85}Beta.", None, None)
            .unwrap()
    );
    let id = locale_insert(&s, "Alpha\u{85}Beta.");
    assert!(
        crate::facts::read_fact(&*s.read().unwrap(), id)
            .unwrap()
            .unwrap()
            .expired_at_us
            .is_some()
    );
}

#[test]
fn locale_regression_seeded_member_page_guard_refuses_the_claim() {
    let s = crate::test_support::store();
    locale_ledger(&s, LOCALE_U85, "memory/members/member-example");
    let args = serde_json::from_value(json!({
        "sourceId":"default", "visibility":"private", "fact":"Alpha\u{85}Beta.",
        "page":"memory/members/member-example", "policy":{"honorAliases":true,"entityPrivacy":true}
    }))
    .unwrap();
    assert!(s.read_member_page_withdrawal(&args).unwrap().is_some());
}

#[test]
fn locale_regression_seeded_cross_fold_claim_stays_active() {
    let s = crate::test_support::store();
    locale_ledger(&s, LOCALE_ASCII, "*");
    let id = locale_insert(&s, "Alpha\u{85}Beta.");
    assert!(
        crate::facts::read_fact(&*s.read().unwrap(), id)
            .unwrap()
            .unwrap()
            .expired_at_us
            .is_none()
    );
    assert!(
        !s.is_fact_withdrawn("default", Some("private"), "Alpha\u{85}Beta.", None, None)
            .unwrap()
    );
}

#[test]
fn locale_regression_seeded_covering_includes_current_when_supplied_hash_differs() {
    let s = crate::test_support::store();
    locale_ledger(&s, LOCALE_U85, "people/subject-example");
    assert!(
        s.has_covering_fact_withdrawal(
            "default",
            "private",
            "different-hash",
            "Alpha\u{85}Beta.",
            "people/subject-example"
        )
        .unwrap()
    );
}

#[test]
fn locale_regression_seeded_dates_include_subject_scoped_en_us() {
    let s = crate::test_support::store();
    locale_ledger(&s, LOCALE_U85, "people/subject-example");
    let claims = [WithdrawalClaim {
        row_num: 1,
        claim: "Alpha\u{85}Beta.".into(),
        visibility: "private".into(),
    }];
    assert_eq!(
        s.list_fact_withdrawal_dates("default", &claims, Some("people/subject-example"))
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn locale_regression_seeded_anchor_checks_en_us() {
    let s = crate::test_support::store();
    locale_ledger(&s, LOCALE_U85, "*");
    let id = locale_insert(&s, "Alpha\u{85}Beta.");
    let q = serde_json::from_value(json!({"factId":id,"sourceId":"default"})).unwrap();
    assert_eq!(
        s.read_withdrawal_anchor(&q).unwrap().unwrap()["withdrawn"],
        true
    );
}

#[test]
fn locale_regression_seeded_refusal_row_checks_en_us() {
    let s = crate::test_support::store();
    locale_ledger(&s, LOCALE_U85, "*");
    let q = serde_json::from_value(
        json!({"fact":"Alpha\u{85}Beta.", "visibility":"private", "sourceId":"default"}),
    )
    .unwrap();
    assert!(s.read_fact_withdrawn_row(&q).unwrap().is_some());
}

#[test]
fn locale_seeded_local_writes_keep_the_source_fold_after_reopen() {
    let kv = crate::test_support::mem_kv();
    let s = Store::open_kv(
        kv.clone(),
        std::sync::Arc::new(crate::SystemEnv),
        Default::default(),
    )
    .unwrap();
    s.configure_seed_fingerprint_context(SEED, "en-us-v1")
        .unwrap();
    s.insert_fact_withdrawal("default", "private", "Alpha\u{85}Beta.", "*", None)
        .unwrap();
    let keys = s.list_fact_withdrawal_keys("default", 10).unwrap();
    assert_eq!(keys[0].fact_hash, LOCALE_U85);
    drop(s);
    let s = Store::open_kv(
        kv,
        std::sync::Arc::new(crate::SystemEnv),
        Default::default(),
    )
    .unwrap();
    assert!(
        s.is_fact_withdrawn("default", Some("private"), "Alpha\u{85}Beta.", None, None)
            .unwrap()
    );
    assert!(
        !s.is_fact_withdrawn("default", Some("private"), "Alpha\u{1680}Beta.", None, None)
            .unwrap()
    );
    let id = locale_insert(&s, "Alpha\u{85}Beta.");
    assert!(
        crate::facts::read_fact(&*s.read().unwrap(), id)
            .unwrap()
            .unwrap()
            .expired_at_us
            .is_some()
    );
    let distinct = locale_insert(&s, "Alpha\u{1680}Beta.");
    assert!(
        crate::facts::read_fact(&*s.read().unwrap(), distinct)
            .unwrap()
            .unwrap()
            .expired_at_us
            .is_none()
    );
}

#[test]
fn locale_native_bulk_insert_keeps_distinct_unicode_claims_active() {
    let s = crate::test_support::store();
    for claim in ["Alpha Beta", "ⓐ"] {
        s.insert_fact_withdrawal("default", "private", claim, "*", None)
            .unwrap();
    }
    let batch = serde_json::from_value(json!({
        "sourceId":"default", "rows":[
            {"fact":"Alpha\u{1680}Beta", "visibility":"private", "source":"chat"},
            {"fact":"Ⓐ", "visibility":"private", "source":"chat"}
        ]
    }))
    .unwrap();
    let ids = s.insert_facts(&batch).unwrap();
    for id in ids["ids"].as_array().unwrap() {
        let read = s.read().unwrap();
        assert!(
            crate::facts::read_fact(&*read, id.as_u64().unwrap())
                .unwrap()
                .unwrap()
                .expired_at_us
                .is_none()
        );
    }
}

fn locale_private_backing_store(claim: &str, hash: &str) -> Store {
    let s = crate::test_support::store();
    s.configure_seed_fingerprint_context(SEED, "en-us-v1")
        .unwrap();
    s.import_relation(SEED, "sources", Vec::new()).unwrap();
    let page = serde_json::from_value(json!({
        "type":"note", "title":"Private fixture", "compiled_truth":"fixture",
        "frontmatter":{"visibility":"private"}
    }))
    .unwrap();
    s.put_page("notes/private-example", &page, &Default::default())
        .unwrap();
    let args = serde_json::from_value(json!({"sourceId":"default", "rows":[{
        "fact":claim,"visibility":"private","source":"chat","source_markdown_slug":"notes/private-example"
    }]})).unwrap();
    let id = s.insert_facts(&args).unwrap()["ids"][0].as_u64().unwrap();
    s.expire_fact(&serde_json::from_value(json!({"id":id})).unwrap())
        .unwrap();
    locale_ledger(&s, hash, "*");
    s
}

/// The backing check matches each fact by its own hashes, as SQL's `fact_hash IN (fp, fp_v1)` does: the ledger's v1
/// hash is the claim's with its period, the stored fact has none, so the backing is not hidden.
#[test]
fn locale_regression_seeded_backing_matches_each_fact_by_its_own_hashes() {
    let s = locale_private_backing_store(
        "Alpha\u{85}Beta",
        "1307b1a4c5c4075976f02e9a9e958d15637aef9411454ed9b48008db1507d28d",
    );
    let q = serde_json::from_value(json!({
        "sourceId":"default", "visibility":"private", "fact":"Alpha\u{85}Beta.",
        "remoteFloor":{"honorAliases":true,"restricted":false,"ownerOnly":"fn"}
    }))
    .unwrap();
    assert_eq!(
        s.read_fact_withdrawn_backing(&q).unwrap(),
        json!({"visible":false,"hidden":false})
    );
    // No backing fact matches the ledger row, so the withdrawal itself stays in force, as SQL reads it.
    assert_eq!(
        s.read_fact_withdrawn_row(&q).unwrap().unwrap()["subject"],
        "*"
    );
}

#[test]
fn locale_regression_seeded_claim_does_not_disclose_private_subject_through_another_fold() {
    let s = locale_private_backing_store("Alpha\u{1680}Beta.", LOCALE_ASCII);
    let public = serde_json::from_value(
        json!({"type":"note","title":"Public fixture","compiled_truth":"fixture","frontmatter":{}}),
    )
    .unwrap();
    s.put_page("notes/public-example", &public, &Default::default())
        .unwrap();
    let batch = serde_json::from_value(json!({"sourceId":"default","rows":[{
        "fact":"Alpha\u{85}Beta.", "visibility":"private", "source":"chat", "source_markdown_slug":"notes/public-example"
    }]})).unwrap();
    let id = s.insert_facts(&batch).unwrap()["ids"][0].as_u64().unwrap();
    s.expire_fact(&serde_json::from_value(json!({"id":id})).unwrap())
        .unwrap();
    let q = serde_json::from_value(json!({
        "sourceId":"default", "visibility":"private", "fact":"Alpha\u{1680}Beta.",
        "excludePrivate":{"honorAliases":true,"entityPrivacy":true,"ownerOnly":"fn"}
    }))
    .unwrap();
    assert_eq!(
        s.read_claim_withdrawal(&q).unwrap(),
        json!({"hidden":true,"row":null})
    );
}
