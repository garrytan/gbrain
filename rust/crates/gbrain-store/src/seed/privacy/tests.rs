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

fn import(s: &Store, relation: &str, rows: Vec<SeedRow>) -> ImportResult {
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
    assert!(s.seed_owner_only_held(SEED).unwrap());
    import(&s, "sources", vec![source_row(true)]);
    import(&s, "sources", vec![source_row(false)]);
    assert_eq!(flags(&s), (true, false, false));
}

#[test]
fn the_seed_carry_holds_a_fresh_store_and_a_second_seed_is_refused() {
    let s = crate::test_support::store();
    assert!(!flags(&s).0);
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
fn an_owner_only_mark_needs_a_page_id() {
    let s = crate::test_support::store();
    let err = s
        .import_relation(
            SEED,
            "owner_only_marks",
            vec![row(&[("row_table", "pages"), ("row_id", "seven")])],
        )
        .unwrap_err();
    assert_eq!(err.code, INVALID_ARGUMENT);
    assert!(err.message.contains("owner_only_marks.row_id"));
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
        s.has_covering_fact_withdrawal("default", "world", "legacy-hash", "x", "people/alice")
            .unwrap()
    );
    assert!(
        !s.has_covering_fact_withdrawal("default", "world", "legacy-hash", "x", "people/bob")
            .unwrap()
    );
    let again = import(&s, "fact_withdrawals", rows());
    assert_eq!((again.imported, again.skipped), (0, 2));
}

#[test]
fn a_withdrawal_needs_a_source_and_a_visibility() {
    let s = crate::test_support::store();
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
