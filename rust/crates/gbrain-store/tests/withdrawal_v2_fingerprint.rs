//! A fact withdrawn under the `gbrain_fact_fingerprint_v2` hash of a Postgres brain on `en_US.utf8` (a ledger row a
//! shadow seed copied as it is) counts as withdrawn in the repair reads, as the SQL of
//! `label-repair-reads.ts` and `facts-repair.ts` match the current, v2 and v1 hashes.

mod common;

use common::{TempDir, open};
use gbrain_store::Store;
use gbrain_store::facts::InsertFactsArgs;
use gbrain_store::pages::{PageInput, PutPageOptions};
use serde_json::{Value, json};

const SEG: &str = "cli:extract-conversation-facts";

/// A claim whose v2 hash differs from its current and v1 hashes: U+0085 is whitespace to the current fold and
/// text to the `en_US.utf8` fold.
const CLAIM: &str = "Alpha\u{85}Beta.";

/// `gbrain_fact_fingerprint_v2(CLAIM)` on Postgres 16, `en_US.utf8`.
const CLAIM_V2: &str = "aa0ba198c62bb24a1ec70caff7f8a53d7e423117ac7cb452e1d5e77251bba9ec";

fn args<T: serde::de::DeserializeOwned>(v: Value) -> T {
    serde_json::from_value(v).unwrap()
}

fn withdrawal(hash: &str) -> gbrain_store::seed::SeedRow {
    [
        ("source_id", "default"),
        ("visibility", "private"),
        ("subject", "*"),
        ("fact_hash", hash),
        ("withdrawn_at", "2026-07-01 00:00:00+00"),
    ]
    .iter()
    .map(|(k, v)| ((*k).to_owned(), Some((*v).to_owned())))
    .collect()
}

/// A fresh store a seed owns, so a ledger row can arrive after the facts: a row a seed copies is stored as it is, where a
/// withdrawal written here would also expire the facts it names (and the write-time guard saves a fact it names
/// expired, which is why the row cannot come first).
fn seeded_brain(name: &str) -> (TempDir, Store) {
    let dir = TempDir::new(name);
    let store = open(&dir);
    let imported = store
        .import_relation(
            "seed-1",
            "fact_withdrawals",
            vec![withdrawal(&"0".repeat(64))],
        )
        .unwrap();
    assert_eq!(imported.imported, 1);
    (dir, store)
}

/// The ledger row of `CLAIM` under its v2 hash, for every subject (`*`), copied from a Postgres brain.
fn withdraw_under_v2(store: &Store) {
    let imported = store
        .import_relation("seed-1", "fact_withdrawals", vec![withdrawal(CLAIM_V2)])
        .unwrap();
    assert_eq!(imported.imported, 1);
}

fn page(store: &Store, slug: &str, body: &str) {
    let input: PageInput = args(
        json!({ "type": "note", "title": slug, "compiled_truth": body, "timeline": "", "frontmatter": {} }),
    );
    let options: PutPageOptions = args(json!({ "sourceId": "default" }));
    store.put_page(slug, &input, &options).unwrap();
}

fn fact(store: &Store, text: &str, extra: Value) -> u64 {
    let mut row = json!({
        "fact": text, "visibility": "private", "valid_from": "2026-01-01T00:00:00.000Z",
    });
    for (k, v) in extra.as_object().unwrap() {
        row[k] = v.clone();
    }
    store
        .insert_facts(&args::<InsertFactsArgs>(
            json!({ "rows": [row], "sourceId": "default" }),
        ))
        .unwrap()["ids"][0]
        .as_u64()
        .unwrap()
}

fn label_fact(store: &Store, text: &str, row_num: u32) -> u64 {
    fact(
        store,
        text,
        json!({
            "source": SEG, "source_markdown_slug": "chats/body", "context": "segment 1970-01-01 x",
            "row_num": row_num,
        }),
    )
}

#[test]
fn the_withdrawn_checks_read_the_v2_hash() {
    let (_d, store) = seeded_brain("v2-withdrawn-checks");
    withdraw_under_v2(&store);
    let covered = |claim: &str| {
        store
            .is_fact_withdrawn("default", Some("private"), claim, None, None)
            .unwrap()
    };
    assert!(covered(CLAIM));
    assert!(!covered("Plain claim"));
    assert!(
        store
            .has_covering_fact_withdrawal("default", "private", "no-such-hash", CLAIM, "alice")
            .unwrap()
    );
}

#[test]
fn a_label_candidate_withdrawn_under_the_v2_hash_reads_withdrawn() {
    let (_d, store) = seeded_brain("v2-label-candidates");
    page(&store, "chats/body", "**Date:** today");
    let id = label_fact(&store, CLAIM, 1);
    let other = label_fact(&store, "Plain claim", 2);
    withdraw_under_v2(&store);
    let rows = store
        .list_label_fact_candidates(&args(json!({
            "sourceIds": ["default"], "slug": null, "segmentSource": SEG, "labels": ["date"],
            "terminalSource": "audit:t", "nonExtractableSource": "audit:n",
        })))
        .unwrap();
    let withdrawn: Vec<(u64, bool)> = rows.iter().map(|r| (r.id, r.withdrawn)).collect();
    assert_eq!(withdrawn, vec![(id, true), (other, false)]);
}

#[test]
fn a_label_fact_withdrawn_under_the_v2_hash_is_not_counted() {
    let (_d, store) = seeded_brain("v2-label-count");
    page(&store, "chats/body", "**Date:** today");
    label_fact(&store, CLAIM, 1);
    withdraw_under_v2(&store);
    let count = || {
        store
            .count_label_facts(&args(json!({
                "sourceIds": ["default"], "limit": 100, "segmentSource": SEG,
                "contextContains": "segment 1970-01-01", "labels": ["date"],
                "terminalSource": "audit:t", "nonExtractableSource": "audit:n",
            })))
            .unwrap()
    };
    assert_eq!(count(), 0);
    label_fact(&store, "Plain claim", 2);
    assert_eq!(count(), 1);
}

#[test]
fn a_gone_page_fact_withdrawn_under_the_v2_hash_is_not_counted_and_reads_withdrawn() {
    let (_d, store) = seeded_brain("v2-gone-page");
    let gone = |text: &str| {
        fact(
            &store,
            text,
            json!({ "source": "mcp:put_page", "context": "notes/gone \u{2014} a" }),
        )
    };
    let withdrawn = gone(CLAIM);
    let live = gone("Plain claim");
    withdraw_under_v2(&store);
    let counted = store
        .count_purged_page_facts(&args(json!({ "sourceIds": ["default"], "limit": 100 })))
        .unwrap();
    assert_eq!(counted, vec![false], "only the plain claim counts");
    let rows = store
        .list_purged_page_fact_candidates(&args(json!({ "sourceIds": ["default"] })))
        .unwrap();
    let read: Vec<(u64, bool)> = rows
        .iter()
        .map(|r| (r["id"].as_u64().unwrap(), r["withdrawn"].as_bool().unwrap()))
        .collect();
    assert_eq!(read, vec![(withdrawn, true), (live, false)]);
}
