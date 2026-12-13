//! The scans that list the tombstones naming a request read each key as its writer built it: the source, then the
//! parts the ledger keys by, each closed by a NUL byte, all valid UTF-8. A key that is not of that shape is not a
//! tombstone to skip or to guess at; it is a corrupt record, and the scan says so.

use crate::Store;
use crate::error::STORE_CORRUPT;
use crate::keys;
use serde_json::json;
use std::collections::BTreeMap;

const SEED: &str = "purge-key-shape";
const REQUEST: &str = "11111111-1111-4111-8111-111111111111";

/// A key under `F <ledger>`: each part closed by a NUL byte.
fn key(ledger: u8, parts: &[&[u8]]) -> Vec<u8> {
    let mut key = vec![keys::FACT, ledger];
    for part in parts {
        key.extend_from_slice(part);
        key.push(0);
    }
    key
}

fn put(store: &Store, key: &[u8], value: serde_json::Value) {
    let bytes = serde_json::to_vec(&value).unwrap();
    store.write(|tx| tx.put(key, &bytes)).unwrap();
}

fn tombstone(store: &Store, ledger: u8, parts: &[&[u8]]) {
    let value = if ledger == 0x0C {
        json!({ "slug": "notes/p", "request_id": REQUEST, "purged_at_us": 1 })
    } else {
        json!({ "request_id": REQUEST, "actor": null, "reason": null, "purged_at_us": 1 })
    };
    put(store, &key(ledger, parts), value);
}

fn scan(store: &Store, ledger: u8) -> crate::Result<serde_json::Value> {
    match ledger {
        0x0F => store.list_named_fact_purge_tombstones(),
        0x10 => store.list_named_take_purge_tombstones(),
        _ => store.list_named_page_purge_tombstones(),
    }
}

/// A fact the seed imports can hold a NUL byte in its entity slug (the Postgres text the seed reads cannot, a row
/// handed to the importer directly can). The page purge builds the tombstone key from that slug, so the key gets one
/// part too many.
#[test]
fn a_page_purge_over_a_fact_with_a_nul_in_its_entity_slug_is_a_corrupt_record_to_the_scan() {
    let store = crate::test_support::store();
    store
        .configure_seed_fingerprint_context(SEED, "en-us-v1")
        .unwrap();
    store.import_relation(SEED, "sources", Vec::new()).unwrap();
    let row: BTreeMap<String, Option<String>> = [
        ("id", "1"),
        ("source_id", "default"),
        ("fact", "a claim"),
        ("source", "fixture"),
        ("visibility", "world"),
        ("entity_slug", "people\u{0}x"),
        ("source_markdown_slug", "notes/p"),
        ("created_at", "2026-01-01 00:00:00+00"),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_string(), Some(v.to_string())))
    .collect();
    store.import_relation(SEED, "facts", vec![row]).unwrap();
    store
        .insert_page_fact_purges("default", "notes/p", REQUEST, "operator")
        .unwrap();
    let error = store.list_named_fact_purge_tombstones().unwrap_err();
    assert_eq!(error.code, STORE_CORRUPT);
}

#[test]
fn a_tombstone_key_of_the_shape_its_writer_builds_is_listed() {
    let store = crate::test_support::store();
    tombstone(&store, 0x0F, &[b"default", b"world", b"*", b"abc"]);
    tombstone(&store, 0x10, &[b"default", b"people/x", b"abc"]);
    tombstone(&store, 0x0C, &[b"default", b"abc"]);
    for ledger in [0x0F, 0x10, 0x0C] {
        let rows = scan(&store, ledger).unwrap();
        assert_eq!(rows.as_array().unwrap().len(), 1, "ledger {ledger:#x}");
    }
}

#[test]
fn a_tombstone_key_with_a_part_too_few_or_too_many_or_bytes_that_are_not_text_is_a_corrupt_record()
{
    let shapes: [(u8, Vec<&[u8]>); 9] = [
        (0x0F, vec![b"default", b"world", b"*"]),
        (0x0F, vec![b"default", b"wor", b"ld", b"*", b"abc"]),
        (0x0F, vec![b"default", b"world", b"*", b"a\xffc"]),
        (0x10, vec![b"default", b"people/x"]),
        (0x10, vec![b"default", b"people/", b"x", b"abc"]),
        (0x10, vec![b"default", b"people/x", b"a\xffc"]),
        (0x0C, vec![b"default"]),
        (0x0C, vec![b"default", b"ab", b"c"]),
        (0x0C, vec![b"default", b"a\xffc"]),
    ];
    for (ledger, parts) in shapes {
        let store = crate::test_support::store();
        tombstone(&store, ledger, &parts);
        let error = scan(&store, ledger).unwrap_err();
        assert_eq!(error.code, STORE_CORRUPT, "ledger {ledger:#x} {parts:?}");
    }
}
