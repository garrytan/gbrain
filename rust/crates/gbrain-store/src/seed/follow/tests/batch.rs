//! Tests of a batch whose rows mix outcomes: the precheck asks for the holders of every row that
//! takes a key at once, and each row must get the answer of its own key.

use super::*;
use crate::seed::FollowResult;

const HELD: &str = "companies/held-example";
const FREE: &str = "companies/free-example";

/// Page ids and their sort key bytes: the sort of a page is its id.
const UNCHANGED: u8 = 7;
const BLOCKED: u8 = 9;
const ALLOWED: u8 = 11;
const HOLDER: u8 = 20;

fn key_of(id: u8) -> KeyInput {
    key(id, &[("id", &id.to_string())])
}

fn slug_of(id: u8) -> String {
    format!("people/page-{id}")
}

/// Pages 7, 9 and 11 at slugs of their own, every one with an entry of generation 0.
fn three_pages() -> Store {
    let s = configured_native_store();
    let ids = [UNCHANGED, BLOCKED, ALLOWED];
    let rows = ids
        .iter()
        .map(|id| page_row(&id.to_string(), &slug_of(*id)))
        .collect();
    let digests: Vec<DigestInput> = ids.iter().map(|id| digv(*id, *id)).collect();
    s.import_relation_with_digests(SEED, "pages", rows, &digests)
        .unwrap();
    s
}

/// One call at `generation`: each page `(id, slug)` upserted, in the order given.
fn upsert(s: &Store, generation: u64, pages: &[(u8, &str)]) -> FollowResult {
    let keys: Vec<KeyInput> = pages.iter().map(|(id, _)| key_of(*id)).collect();
    let rows: Vec<SeedRow> = pages
        .iter()
        .map(|(id, slug)| page_row(&id.to_string(), slug))
        .collect();
    let digests: Vec<DigestInput> = pages.iter().map(|(id, _)| digv(*id, *id + 100)).collect();
    s.replace_relation_rows(SEED, "pages", generation, &keys, &rows, &digests)
        .unwrap()
}

/// The id of the page stored at `slug`.
fn page_at(s: &Store, slug: &str) -> Option<u64> {
    read_page(s, slug).map(|p| p["page"]["id"].as_u64().unwrap())
}

/// A guard, not a red test: it passes before the batch precheck was changed to keep each holder
/// once, in all six orders. It fails if the precheck marks the wrong row: with `blocked[i] = true`
/// changed to `blocked[takers[0]] = true` it fails on order [11, 9, 7], with (1, 0, 2) where
/// (2, 0, 1) is expected.
#[test]
fn a_batch_with_a_blocked_move_an_allowed_move_and_an_unchanged_row_gives_each_its_own_outcome() {
    let orders: [[u8; 3]; 6] = [
        [UNCHANGED, BLOCKED, ALLOWED],
        [ALLOWED, BLOCKED, UNCHANGED],
        [BLOCKED, UNCHANGED, ALLOWED],
        [ALLOWED, UNCHANGED, BLOCKED],
        [UNCHANGED, ALLOWED, BLOCKED],
        [BLOCKED, ALLOWED, UNCHANGED],
    ];
    for order in orders {
        let s = three_pages();
        // A newer call stored page 20 at the slug page 9 is about to take.
        assert_eq!(upsert(&s, 9, &[(HOLDER, HELD)]).upserted, 1);
        let blocked_digest = digest_of(&s, "pages");
        let pages: Vec<(u8, &str)> = order
            .iter()
            .map(|id| match *id {
                BLOCKED => (BLOCKED, HELD),
                ALLOWED => (ALLOWED, FREE),
                other => (other, ""),
            })
            .map(|(id, slug)| {
                (
                    id,
                    if slug.is_empty() {
                        "people/page-7"
                    } else {
                        slug
                    },
                )
            })
            .collect();
        let r = upsert(&s, 5, &pages);
        // The unchanged row and the allowed move are stored; the blocked move is skipped.
        assert_eq!(
            (r.upserted, r.displaced, r.skipped_older),
            (2, 0, 1),
            "{order:?}"
        );
        // The blocked row keeps its old slug and the holder keeps the slug it holds.
        assert_eq!(page_at(&s, &slug_of(BLOCKED)), Some(9), "{order:?}");
        assert_eq!(page_at(&s, HELD), Some(u64::from(HOLDER)), "{order:?}");
        // The allowed row moved.
        assert_eq!(page_at(&s, FREE), Some(11), "{order:?}");
        assert!(read_page(&s, &slug_of(ALLOWED)).is_none(), "{order:?}");
        // Four pages, each with an entry; only the blocked row's entry is as it was.
        assert_eq!(entries(&s, "pages"), 4, "{order:?}");
        assert_ne!(digest_of(&s, "pages"), blocked_digest, "{order:?}");
    }
}
