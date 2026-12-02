//! The follow and guest promotions: the store keeps one promotion per `(guest page, target)`, so a row the primary
//! deleted takes the promotion away only when no other stored row holds the same tuple. A brain whose primary skipped
//! the unique index (`guest_promotions_link_key`, v314) can hold several rows of one tuple.

use super::super::{Entry, read_entry, write_entry};
use super::*;
use crate::get_json;
use crate::guest_promotions::{PromotionRecord, page_promoted, promotion_key};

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
