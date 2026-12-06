//! The follow and guest promotions: the store keeps one promotion per `(guest page, target)`, so a row the primary
//! deleted takes the promotion away only when no other stored row holds the same tuple. A brain whose primary skipped
//! the unique index (`guest_promotions_link_key`, v314) can hold several rows of one tuple.

use super::super::{Entry, read_entry, write_entry};
use super::*;
use crate::guest_promotions::{PromotionRecord, page_promoted, promotion_key};
use crate::{get_json, put_json};

const SLUG: &str = "notes/a";

/// A promotion row of guest page 7 at `default/notes/a`.
fn promotion(id: &str) -> SeedRow {
    row(&[
        ("id", id),
        ("guest_page_id", "7"),
        ("target_source_id", "default"),
        ("target_slug", SLUG),
        ("promoted_by_kind", "cli"),
        ("promoted_by_id", "local"),
        ("promoted_at", "2026-01-03 03:04:05+00"),
        ("request_id", "00000000-0000-4000-8000-000000000002"),
    ])
}

/// Page 7 and the rows `ids`, in one import: the record holds the row stored last.
fn promoted(ids: &[u8]) -> Store {
    let s = linked_pages();
    let rows = ids.iter().map(|n| promotion(&n.to_string())).collect();
    let digests: Vec<DigestInput> = ids.iter().map(|n| dig(*n)).collect();
    s.import_relation_with_digests(SEED, "guest_promotions", rows, &digests)
        .unwrap();
    s
}

fn record(s: &Store) -> Option<u64> {
    get_json::<PromotionRecord>(&*s.read().unwrap(), &promotion_key(7, "default", SLUG))
        .unwrap()
        .map(|r| r.id)
}

/// Whether the record of the tuple is marked as held by no proven row.
fn unproven(s: &Store) -> bool {
    get_json::<PromotionRecord>(&*s.read().unwrap(), &promotion_key(7, "default", SLUG))
        .unwrap()
        .is_some_and(|r| r.holder_unproven)
}

fn holds(s: &Store) -> bool {
    page_promoted(&*s.read().unwrap(), 7).unwrap()
}

fn delete_row(s: &Store, id: u8) {
    s.replace_relation_rows(
        SEED,
        "guest_promotions",
        1,
        &[key(id, &[("id", &id.to_string())])],
        &[],
        &[],
    )
    .unwrap();
}

/// A primary update that moves every row of one tuple to another target (the slug-spelling repair rewrites
/// `guest_promotions.target_slug`) leaves no row at the old tuple: the store must not keep a promotion there.
#[test]
fn moving_every_row_of_a_tuple_to_another_target_leaves_no_promotion_at_the_old_one() {
    let s = promoted(&[5, 6]);
    assert_eq!(record(&s), Some(6));
    let moved = |id: &str| {
        let mut r = promotion(id);
        r.insert("target_slug".into(), Some("notes/b".into()));
        r
    };
    s.replace_relation_rows(
        SEED,
        "guest_promotions",
        1,
        &[key(5, &[("id", "5")]), key(6, &[("id", "6")])],
        &[moved("5"), moved("6")],
        &[digv(5, 50), digv(6, 60)],
    )
    .unwrap();
    let read = s.read().unwrap();
    let at =
        |slug: &str| crate::guest_promotions::stored_promotion(&*read, 7, "default", slug).unwrap();
    assert!(at("notes/b").is_some(), "the rows now hold notes/b");
    assert_eq!(
        at(SLUG).map(|r| (r.id, r.holder_unproven)),
        None,
        "no primary row holds notes/a any more"
    );
}

#[test]
fn deleting_one_of_two_rows_with_one_tuple_keeps_the_promotion_for_the_other() {
    let s = promoted(&[5, 6]);
    assert_eq!(record(&s), Some(6));
    delete_row(&s, 6);
    assert!(holds(&s), "the row 5 still holds the tuple");
    assert_eq!(record(&s), Some(5), "the record names a live row");
}

#[test]
fn a_reconcile_interval_that_drops_one_of_two_rows_with_one_tuple_keeps_the_promotion() {
    let s = promoted(&[5, 6]);
    s.replace_interval(
        SEED,
        "guest_promotions",
        1,
        Some("06"),
        Some("07"),
        &[],
        &[],
    )
    .unwrap();
    assert!(holds(&s));
    assert_eq!(record(&s), Some(5));
}

#[test]
fn deleting_the_last_row_of_the_tuple_takes_the_promotion_away() {
    let s = promoted(&[5, 6]);
    delete_row(&s, 6);
    delete_row(&s, 5);
    assert!(!holds(&s));
    assert_eq!(record(&s), None);
}

#[test]
fn deleting_the_row_the_record_does_not_name_leaves_the_record_alone() {
    let s = promoted(&[5, 6]);
    delete_row(&s, 5);
    assert!(holds(&s));
    assert_eq!(record(&s), Some(6));
    delete_row(&s, 6);
    assert!(!holds(&s), "the row 6 was the last of the tuple");
}

/// The entry of row `id` as a build before the tuple was in the identity wrote it.
fn old_entry(s: &Store, id: u8) {
    s.write(|tx| {
        let sort = [id];
        let mut entry = read_entry(&*tx, "guest_promotions", &sort)?.unwrap();
        entry.identity.retain(|column, _| column == "id");
        write_entry(tx, "guest_promotions", &sort, &entry)
    })
    .unwrap();
}

fn identity(s: &Store, id: u8) -> Vec<String> {
    let entry: Entry = read_entry(&*s.read().unwrap(), "guest_promotions", &[id])
        .unwrap()
        .unwrap();
    entry.identity.into_keys().collect()
}

#[test]
fn an_entry_written_before_the_tuple_was_in_the_identity_removes_the_promotion_by_its_id() {
    let s = promoted(&[6]);
    old_entry(&s, 6);
    assert_eq!(identity(&s, 6), ["id"]);
    delete_row(&s, 6);
    assert!(!holds(&s));
}

#[test]
fn a_reconcile_over_unchanged_rows_gives_every_entry_the_tuple() {
    let s = promoted(&[5, 6]);
    old_entry(&s, 5);
    old_entry(&s, 6);
    s.replace_interval(
        SEED,
        "guest_promotions",
        1,
        None,
        None,
        &[promotion("5"), promotion("6")],
        &[dig(5), dig(6)],
    )
    .unwrap();
    let all = ["guest_page_id", "id", "target_slug", "target_source_id"];
    assert_eq!(identity(&s, 5), all);
    assert_eq!(identity(&s, 6), all);
}

/// Row `id` of the tuple, replayed at `generation` as the follower gets it from the primary.
fn replay(s: &Store, generation: u64, id: u8) {
    s.replace_relation_rows(
        SEED,
        "guest_promotions",
        generation,
        &[key(id, &[("id", &id.to_string())])],
        &[promotion(&id.to_string())],
        &[dig(id)],
    )
    .unwrap();
}

fn delete_row_at(s: &Store, generation: u64, id: u8) {
    s.replace_relation_rows(
        SEED,
        "guest_promotions",
        generation,
        &[key(id, &[("id", &id.to_string())])],
        &[],
        &[],
    )
    .unwrap();
}

/// The shape a brain followed by an older build has: rows 5 and 6 of one tuple, the record naming row 5 (that build let
/// the older row's replay overwrite the record) and both entries holding only their ids.
fn replayed_by_an_older_build() -> Store {
    let s = linked_pages();
    replay(&s, 6, 6);
    replay(&s, 4, 5);
    s.write(|tx| {
        let mut stored =
            get_json::<PromotionRecord>(&*tx, &promotion_key(7, "default", SLUG))?.unwrap();
        stored.id = 5;
        put_json(tx, &promotion_key(7, "default", SLUG), &stored)
    })
    .unwrap();
    assert_eq!(record(&s), Some(5));
    old_entry(&s, 5);
    old_entry(&s, 6);
    s
}

#[test]
fn a_delete_of_the_older_row_keeps_the_promotion_the_newer_row_holds_when_the_entries_have_no_tuple()
 {
    let s = replayed_by_an_older_build();
    delete_row_at(&s, 5, 5);
    assert!(holds(&s), "row 6 still holds the tuple");
    // Row 6 has no tuple, so it may be a row of another promotion: the record names no row of it and is marked.
    assert_eq!(record(&s), Some(5));
    assert!(unproven(&s), "which row holds the tuple is not known");
    delete_row_at(&s, 7, 6);
    assert!(!holds(&s), "row 6 was the last of the tuple");
}

#[test]
fn a_delete_of_a_row_with_a_tuple_keeps_the_promotion_a_row_with_no_tuple_holds() {
    let s = replayed_by_an_older_build();
    // A reconcile gave row 5 its tuple; row 6 still holds only its id.
    s.write(|tx| {
        let mut entry = read_entry(&*tx, "guest_promotions", &[5])?.unwrap();
        entry.identity.extend([
            ("guest_page_id".to_owned(), "7".to_owned()),
            ("target_source_id".to_owned(), "default".to_owned()),
            ("target_slug".to_owned(), SLUG.to_owned()),
        ]);
        write_entry(tx, "guest_promotions", &[5], &entry)
    })
    .unwrap();
    delete_row_at(&s, 5, 5);
    assert!(holds(&s));
    assert_eq!(
        record(&s),
        Some(5),
        "row 6 has no tuple, so the record does not name it"
    );
    assert!(unproven(&s));
    delete_row_at(&s, 7, 6);
    assert!(!holds(&s), "row 6 was the last row that may hold the tuple");
}

#[test]
fn entries_with_no_tuple_on_different_tuples_keep_each_promotion_until_the_last_of_them_goes() {
    let s = linked_pages();
    let other = row(&[
        ("id", "8"),
        ("guest_page_id", "7"),
        ("target_source_id", "default"),
        ("target_slug", "notes/b"),
        ("promoted_by_kind", "cli"),
        ("promoted_by_id", "local"),
        ("promoted_at", "2026-01-03 03:04:05+00"),
        ("request_id", "00000000-0000-4000-8000-000000000002"),
    ]);
    s.import_relation_with_digests(
        SEED,
        "guest_promotions",
        vec![promotion("5"), other],
        &[dig(5), dig(8)],
    )
    .unwrap();
    old_entry(&s, 5);
    old_entry(&s, 8);
    delete_row_at(&s, 1, 5);
    assert!(
        holds_at(&s, SLUG),
        "row 8 has no tuple, so it may hold this one whatever record names it"
    );
    assert!(holds_at(&s, "notes/b"), "row 8 holds the other tuple");
    delete_row_at(&s, 1, 8);
    assert!(
        !holds_at(&s, SLUG),
        "no row is left that may hold the tuple"
    );
    assert!(!holds(&s));
}

fn holds_at(s: &Store, slug: &str) -> bool {
    get_json::<PromotionRecord>(&*s.read().unwrap(), &promotion_key(7, "default", slug))
        .unwrap()
        .is_some()
}

/// Row `id` of the tuple, promoted by `by`.
fn promotion_by(id: u8, by: &str) -> SeedRow {
    let mut r = promotion(&id.to_string());
    r.insert("promoted_by_id".to_owned(), Some(by.to_owned()));
    r
}

fn replay_by(s: &Store, generation: u64, id: u8, by: &str) {
    s.replace_relation_rows(
        SEED,
        "guest_promotions",
        generation,
        &[key(id, &[("id", &id.to_string())])],
        &[promotion_by(id, by)],
        &[dig(id)],
    )
    .unwrap();
}

fn promoted_by(s: &Store) -> Option<String> {
    get_json::<PromotionRecord>(&*s.read().unwrap(), &promotion_key(7, "default", SLUG))
        .unwrap()
        .map(|r| r.promoted_by_id)
}

#[test]
fn an_older_generation_row_does_not_overwrite_the_record_of_a_newer_row_with_the_same_tuple() {
    let s = linked_pages();
    replay_by(&s, 6, 6, "newer");
    replay_by(&s, 4, 5, "older");
    assert_eq!(record(&s), Some(6), "the newer row keeps the record");
    assert_eq!(promoted_by(&s).as_deref(), Some("newer"));
    // The older row is still a row of the tuple: it holds the promotion when the newer one is deleted.
    delete_row_at(&s, 7, 6);
    assert!(holds(&s));
    assert_eq!(record(&s), Some(5));
    delete_row_at(&s, 8, 5);
    assert!(!holds(&s));
}

#[test]
fn a_newer_generation_row_overwrites_the_record_of_an_older_row_with_the_same_tuple() {
    let s = linked_pages();
    replay_by(&s, 4, 5, "older");
    replay_by(&s, 6, 6, "newer");
    assert_eq!(record(&s), Some(6));
    assert_eq!(promoted_by(&s).as_deref(), Some("newer"));
    replay_by(&s, 9, 5, "newest");
    assert_eq!(
        record(&s),
        Some(5),
        "a row replayed at a newer generation takes the record"
    );
    assert_eq!(promoted_by(&s).as_deref(), Some("newest"));
}

#[test]
fn a_row_changed_at_an_older_generation_than_the_holder_leaves_the_holders_record_alone() {
    let s = linked_pages();
    replay_by(&s, 4, 5, "older");
    replay_by(&s, 6, 6, "newer");
    replay_by(&s, 5, 5, "changed");
    assert_eq!(record(&s), Some(6));
    assert_eq!(promoted_by(&s).as_deref(), Some("newer"));
}

/// Row `id` of guest page 7 at `default/notes/b`, replayed at `generation`.
fn replay_other(s: &Store, generation: u64, id: u8) {
    let other = row(&[
        ("id", &id.to_string()),
        ("guest_page_id", "7"),
        ("target_source_id", "default"),
        ("target_slug", "notes/b"),
        ("promoted_by_kind", "cli"),
        ("promoted_by_id", "local"),
        ("promoted_at", "2026-01-03 03:04:05+00"),
        ("request_id", "00000000-0000-4000-8000-000000000002"),
    ]);
    s.replace_relation_rows(
        SEED,
        "guest_promotions",
        generation,
        &[key(id, &[("id", &id.to_string())])],
        &[other],
        &[dig(id)],
    )
    .unwrap();
}

/// Rows 4 and 9 of `default/notes/b` as an older build left them: the record names row 9, both entries hold only their
/// ids, and row 4 (replayed at generation `four_at`) owns no record anywhere.
fn other_tuple_left_by_an_older_build(s: &Store, four_at: u64) {
    replay_other(s, 2, 9);
    replay_other(s, four_at, 4);
    s.write(|tx| {
        let key = promotion_key(7, "default", "notes/b");
        let mut stored = get_json::<PromotionRecord>(&*tx, &key)?.unwrap();
        stored.id = 9;
        put_json(tx, &key, &stored)
    })
    .unwrap();
    old_entry(s, 4);
    old_entry(s, 9);
}

#[test]
fn a_row_of_the_same_tuple_takes_the_record_over_a_row_with_no_tuple_from_another_promotion() {
    let s = linked_pages();
    other_tuple_left_by_an_older_build(&s, 3);
    replay_by(&s, 4, 6, "six");
    replay_by(&s, 6, 5, "five");
    assert_eq!(record(&s), Some(5));
    delete_row_at(&s, 10, 5);
    assert_eq!(
        record(&s),
        Some(6),
        "row 6 is the row of this tuple that lives, not row 4 of notes/b"
    );
    assert_eq!(promoted_by(&s).as_deref(), Some("five"));
    assert!(holds_at(&s, "notes/b"), "rows 4 and 9 still hold notes/b");
}

#[test]
fn a_change_to_the_surviving_row_of_a_tuple_lands_after_a_row_of_another_promotion_was_newer() {
    let s = linked_pages();
    other_tuple_left_by_an_older_build(&s, 9);
    replay_by(&s, 4, 6, "six");
    replay_by(&s, 6, 5, "five");
    delete_row_at(&s, 7, 5);
    replay_by(&s, 8, 6, "six changed");
    assert_eq!(record(&s), Some(6));
    assert_eq!(
        promoted_by(&s).as_deref(),
        Some("six changed"),
        "the change to row 6 is not skipped because of row 4 of notes/b"
    );
}

#[test]
fn a_delete_leaves_no_row_of_another_promotion_holding_the_record_when_every_survivor_has_no_tuple()
{
    // Rows 5 and 6 of the tuple and row 4 of notes/b all hold only their ids; row 4 is newer than anything below.
    let s = replayed_by_an_older_build();
    other_tuple_left_by_an_older_build(&s, 9);
    delete_row_at(&s, 7, 5);
    assert!(holds_at(&s, SLUG), "row 6 may still hold the tuple");
    assert_ne!(record(&s), Some(4), "row 4 is a row of notes/b");
    assert!(unproven(&s));
    replay_by(&s, 8, 6, "six changed");
    assert_eq!(record(&s), Some(6));
    assert!(!unproven(&s), "row 6's own row now holds the record");
    assert_eq!(
        promoted_by(&s).as_deref(),
        Some("six changed"),
        "the change to row 6 is not skipped because of row 4 of notes/b"
    );
}

#[test]
fn a_promotion_kept_for_rows_with_no_tuple_goes_once_none_of_them_is_left() {
    let s = replayed_by_an_older_build();
    other_tuple_left_by_an_older_build(&s, 9);
    delete_row_at(&s, 7, 5);
    delete_row_at(&s, 8, 6);
    assert!(
        holds_at(&s, SLUG),
        "row 4 has no tuple, so it may hold this one"
    );
    delete_row_at(&s, 10, 4);
    assert!(
        holds_at(&s, SLUG),
        "row 9 has no tuple, so it may hold this one whatever record names it"
    );
    assert!(holds_at(&s, "notes/b"), "row 9 holds notes/b");
    delete_row_at(&s, 11, 9);
    assert!(
        !holds_at(&s, SLUG),
        "no row is left that may hold the tuple"
    );
    assert!(!holds_at(&s, "notes/b"));
}

#[test]
fn a_marked_promotion_goes_when_its_last_row_with_no_tuple_is_changed_to_another_promotion() {
    let s = replayed_by_an_older_build();
    delete_row_at(&s, 5, 5);
    assert!(
        holds_at(&s, SLUG) && unproven(&s),
        "row 6 may still hold the tuple"
    );
    replay_other(&s, 7, 6);
    assert!(
        !holds_at(&s, SLUG),
        "no row is left that may hold the tuple"
    );
    assert!(holds_at(&s, "notes/b"), "row 6 now holds notes/b");
}

#[test]
fn a_marked_promotion_is_held_again_when_its_last_row_with_no_tuple_is_stored_again() {
    let s = replayed_by_an_older_build();
    delete_row_at(&s, 5, 5);
    replay_by(&s, 7, 6, "six again");
    assert_eq!(record(&s), Some(6));
    assert!(!unproven(&s));
    assert_eq!(promoted_by(&s).as_deref(), Some("six again"));
}

// ---- the optional mark (`PromotionRecord::holder_unproven`) is harmless ---------------------------------------------
// The stored-bytes, read-out and older-build proofs of the record itself are in `guest_promotions/holder_unproven_tests.rs`.

/// What 345113728f's seed import stored for the row `promotion_row("5", Some(request))` (the commit before the field,
/// from a temporary test run in a detached worktree of it).
const OLD_SEED_WITH_REQUEST: &str = r#"{"id":5,"promoted_by_kind":"cli","promoted_by_id":"local","promoted_at_us":1767409445000000,"request_id":"00000000-0000-4000-8000-000000000002"}"#;
/// The same for the row `promotion_row("6", None)`.
const OLD_SEED_NO_REQUEST: &str = r#"{"id":6,"promoted_by_kind":"cli","promoted_by_id":"local","promoted_at_us":1767409445000000}"#;

fn promotion_row(id: &str, request: Option<&str>) -> SeedRow {
    let mut pairs = vec![
        ("id", id),
        ("guest_page_id", "7"),
        ("target_source_id", "default"),
        ("target_slug", SLUG),
        ("promoted_by_kind", "cli"),
        ("promoted_by_id", "local"),
        ("promoted_at", "2026-01-03 03:04:05+00"),
    ];
    if let Some(request) = request {
        pairs.push(("request_id", request));
    }
    row(&pairs)
}

fn stored_bytes(s: &Store) -> String {
    let bytes = s
        .read()
        .unwrap()
        .get(&promotion_key(7, "default", SLUG))
        .unwrap()
        .unwrap();
    String::from_utf8(bytes).unwrap()
}

/// Sets or clears the mark of the record at the tuple, as a stored row would.
fn set_mark(s: &Store, marked: bool) {
    s.write(|tx| {
        let key = promotion_key(7, "default", SLUG);
        let mut stored = get_json::<PromotionRecord>(&*tx, &key)?.unwrap();
        stored.holder_unproven = marked;
        put_json(tx, &key, &stored)
    })
    .unwrap();
}

#[test]
fn the_seed_import_stores_the_bytes_the_build_before_the_mark_wrote() {
    for (id, request, expected) in [
        (
            "5",
            Some("00000000-0000-4000-8000-000000000002"),
            OLD_SEED_WITH_REQUEST,
        ),
        ("6", None, OLD_SEED_NO_REQUEST),
    ] {
        let s = linked_pages();
        s.import_relation_with_digests(
            SEED,
            "guest_promotions",
            vec![promotion_row(id, request)],
            &[dig(5)],
        )
        .unwrap();
        assert_eq!(stored_bytes(&s), expected);
        assert!(!unproven(&s));
    }
}

#[test]
fn the_mark_is_in_neither_the_relation_digest_nor_the_relation_entries_nor_the_answers_about_the_tuple()
 {
    let s = replayed_by_an_older_build();
    delete_row_at(&s, 5, 5);
    assert!(unproven(&s), "the follower marked the record");
    let read = |s: &Store| {
        let digest = s
            .relation_digest(SEED, "guest_promotions", None, None)
            .unwrap();
        let entries = s
            .relation_entries(SEED, "guest_promotions", None, None, 100)
            .unwrap();
        (
            serde_json::to_value((digest, entries)).unwrap(),
            holds(s),
            record(s),
        )
    };
    let marked = read(&s);
    set_mark(&s, false);
    assert!(!unproven(&s));
    let plain = read(&s);
    assert_eq!(marked, plain);
    assert!(!marked.0.to_string().contains("holder_unproven"));
}

#[test]
fn a_row_the_primary_still_has_is_stored_over_a_marked_record_and_clears_the_mark() {
    // An unmarked record that equals the row is not stored again; a marked one is not equal to it, so the row replaces it.
    let s = promoted(&[5]);
    let again = |s: &Store| {
        s.import_relation_with_digests(
            SEED,
            "guest_promotions",
            vec![promotion(&5.to_string())],
            &[dig(5)],
        )
        .unwrap()
    };
    let plain = again(&s);
    assert_eq!((plain.imported, plain.skipped), (0, 1));
    set_mark(&s, true);
    let over_a_mark = again(&s);
    assert_eq!((over_a_mark.imported, over_a_mark.skipped), (1, 0));
    assert!(!unproven(&s));
    assert_eq!(record(&s), Some(5));
}

/// A brain the build before 767d41f457 followed: deleting row 5 of `notes/a` handed the record to row 4, the smallest
/// row with no tuple that owned no record, though row 4 is a row of `notes/b`.
fn record_handed_to_a_row_of_another_promotion() -> Store {
    let s = replayed_by_an_older_build();
    other_tuple_left_by_an_older_build(&s, 9);
    delete_row_at(&s, 7, 5);
    s.write(|tx| {
        let key = promotion_key(7, "default", SLUG);
        let mut stored = get_json::<PromotionRecord>(&*tx, &key)?.unwrap();
        stored.id = 4;
        stored.holder_unproven = false;
        put_json(tx, &key, &stored)
    })
    .unwrap();
    assert_eq!(record(&s), Some(4));
    s
}

#[test]
fn a_record_an_older_build_handed_to_a_row_of_another_promotion_does_not_take_that_promotion_away()
{
    let s = record_handed_to_a_row_of_another_promotion();
    delete_row_at(&s, 8, 6);
    delete_row_at(&s, 10, 9);
    assert!(
        holds_at(&s, "notes/b"),
        "row 4 is a row of notes/b and still lives, whatever record names it"
    );
    delete_row_at(&s, 11, 4);
    assert!(
        !holds_at(&s, "notes/b"),
        "no row is left that may hold notes/b"
    );
    assert!(!holds_at(&s, SLUG), "no row is left that may hold notes/a");
}

/// Row `id` of guest page 7 at `default/<slug>`.
fn promotion_at(id: u8, slug: &str) -> SeedRow {
    let mut r = promotion(&id.to_string());
    r.insert("target_slug".to_owned(), Some(slug.to_owned()));
    r
}

#[test]
fn a_reconcile_that_gives_the_last_rows_with_no_tuple_their_tuples_takes_away_a_promotion_none_of_them_holds()
 {
    let s = linked_pages();
    s.import_relation_with_digests(
        SEED,
        "guest_promotions",
        vec![
            promotion_at(5, SLUG),
            promotion_at(8, "notes/b"),
            promotion_at(9, "notes/c"),
        ],
        &[dig(5), dig(8), dig(9)],
    )
    .unwrap();
    for id in [5, 8, 9] {
        old_entry(&s, id);
    }
    delete_row_at(&s, 2, 5);
    assert!(
        holds_at(&s, SLUG) && unproven(&s),
        "rows 8 and 9 have no tuple, so either may hold it"
    );
    s.replace_interval(
        SEED,
        "guest_promotions",
        3,
        None,
        None,
        &[promotion_at(8, "notes/b"), promotion_at(9, "notes/c")],
        &[dig(8), dig(9)],
    )
    .unwrap();
    assert!(!holds_at(&s, SLUG), "rows 8 and 9 now name other tuples");
    assert!(holds_at(&s, "notes/b") && holds_at(&s, "notes/c"));
    delete_row_at(&s, 4, 8);
    delete_row_at(&s, 5, 9);
    assert!(!holds(&s), "no promotion is left");
}

#[test]
fn a_row_two_records_name_does_not_keep_either_promotion_once_no_row_may_hold_it() {
    let s = record_handed_to_a_row_of_another_promotion();
    s.write(|tx| {
        let key = promotion_key(7, "default", "notes/b");
        let mut stored = get_json::<PromotionRecord>(&*tx, &key)?.unwrap();
        stored.id = 4;
        put_json(tx, &key, &stored)
    })
    .unwrap();
    delete_row_at(&s, 11, 4);
    assert!(
        holds_at(&s, SLUG) && holds_at(&s, "notes/b"),
        "rows 6 and 9 have no tuple, so either may hold either promotion"
    );
    delete_row_at(&s, 12, 6);
    delete_row_at(&s, 13, 9);
    assert!(!holds(&s), "no row is left that may hold a promotion");
}

#[test]
fn a_reconcile_takes_away_a_record_an_older_build_handed_to_a_row_of_another_promotion_once_no_row_may_hold_it()
 {
    let s = record_handed_to_a_row_of_another_promotion();
    delete_row_at(&s, 8, 6);
    s.replace_interval(
        SEED,
        "guest_promotions",
        12,
        None,
        None,
        &[promotion_at(4, "notes/b"), promotion_at(9, "notes/b")],
        &[dig(4), dig(9)],
    )
    .unwrap();
    assert!(
        !holds_at(&s, SLUG),
        "rows 4 and 9 both hold notes/b, so no row may hold notes/a"
    );
    assert!(holds_at(&s, "notes/b"));
    delete_row_at(&s, 13, 4);
    delete_row_at(&s, 14, 9);
    assert!(!holds(&s), "no promotion is left");
}

/// `import_guest_promotion` raises the id counter past every row it stores, so the store never hands out an id the
/// primary used. A row an older call brings, whose tuple a newer row's record holds, is skipped (the store keeps one
/// record per tuple), but its id is still the primary's: the counter must still move past it, as a dropped chunk's does.
#[test]
fn an_older_row_a_newer_record_shadows_still_moves_the_counter_past_its_id() {
    let s = linked_pages();
    s.replace_relation_rows(
        SEED,
        "guest_promotions",
        2,
        &[key(6, &[("id", "6")])],
        &[promotion("6")],
        &[dig(6)],
    )
    .unwrap();
    s.replace_relation_rows(
        SEED,
        "guest_promotions",
        1,
        &[key(100, &[("id", "100")])],
        &[promotion("100")],
        &[dig(100)],
    )
    .unwrap();
    assert_eq!(record(&s), Some(6), "the newer row keeps the record");
    let c = check_of(&s, "guest_promotions", Some("100"));
    assert!(
        c.ok,
        "the guest_promotions counter stayed at {}, at or below the primary's id 100",
        c.counter
    );
}
