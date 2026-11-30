//! Tests of the key indexes (`shadow_ref`, `shadow_uniq`): they are kept in step by every write,
//! a store without them reads the relation and gets the same answer, and a mixed run of puts and
//! deletes leaves the same digest entries whichever way the reads go.

use super::super::{Entry, index_keys, index_marker};
use super::*;
use crate::format::{FORMAT_BEFORE_FOLLOW_INDEX, FORMAT_VERSION};
use crate::kv::{Kv, scan_prefix};
use crate::test_support::mem_kv;
use crate::{OpenOptions, StoredFormat, SystemEnv, get_json, keys, put_json};
use std::collections::BTreeMap;
use std::sync::Arc;

/// Every record under `prefix`, key and value.
fn dump(kv: &dyn Kv, prefix: &str) -> BTreeMap<Vec<u8>, Vec<u8>> {
    let mut out = BTreeMap::new();
    let read = kv.snapshot().unwrap();
    scan_prefix(&*read, &keys::meta(prefix), false, &mut |k, v| {
        out.insert(k.to_vec(), v.to_vec());
        true
    })
    .unwrap();
    out
}

/// The records a store keeps of the follower's state besides the key indexes: entries, tombstones
/// and fences. Two paths that agree leave these byte for byte alike.
fn follower_records(kv: &dyn Kv) -> BTreeMap<Vec<u8>, Vec<u8>> {
    let mut all = dump(kv, "shadow_digest/");
    all.extend(dump(kv, "shadow_tomb/"));
    all.extend(dump(kv, "shadow_fence/"));
    all
}

fn index_records(kv: &dyn Kv) -> BTreeMap<Vec<u8>, Vec<u8>> {
    let mut all = dump(kv, "shadow_ref/");
    all.extend(dump(kv, "shadow_uniq/"));
    all
}

/// The index records the digest entries call for, found by reading every entry.
fn rebuilt_index(kv: &dyn Kv) -> BTreeMap<Vec<u8>, Vec<u8>> {
    let mut out = BTreeMap::new();
    for (key, value) in dump(kv, "shadow_digest/") {
        let rest = &key[keys::meta("shadow_digest/").len()..];
        let at = rest.iter().position(|&b| b == b'/').unwrap();
        let relation = std::str::from_utf8(&rest[..at]).unwrap();
        let entry = Entry::decode(&value).unwrap();
        for record in index_keys(relation, &rest[at + 1..], &entry.identity) {
            out.insert(record, Vec::new());
        }
    }
    out
}

fn open_on(kv: &Arc<dyn Kv>) -> Store {
    Store::open_kv(Arc::clone(kv), Arc::new(SystemEnv), OpenOptions::default()).unwrap()
}

fn indexed_marker(kv: &dyn Kv) -> bool {
    kv.snapshot()
        .unwrap()
        .get(&index_marker())
        .unwrap()
        .is_some()
}

/// Makes the store on `kv` look as a store of the format before the index does: no index record,
/// no marker, the older format number. Opening it again upgrades it.
fn strip_to_base_format(kv: &Arc<dyn Kv>, with_records: bool) {
    let mut tx = kv.begin_write().unwrap();
    if with_records {
        for key in index_records(&**kv).into_keys() {
            tx.delete(&key).unwrap();
        }
    }
    tx.delete(&index_marker()).unwrap();
    let mut stored: StoredFormat = get_json(&*tx, &keys::meta("format")).unwrap().unwrap();
    stored.format_version = FORMAT_BEFORE_FOLLOW_INDEX;
    put_json(&mut *tx, &keys::meta("format"), &stored).unwrap();
    tx.commit().unwrap();
}

fn stored_format(kv: &dyn Kv) -> u32 {
    let stored: StoredFormat = get_json(&*kv.snapshot().unwrap(), &keys::meta("format"))
        .unwrap()
        .unwrap();
    stored.format_version
}

/// Pages 7 and 9 and 20 more, each with a chunk, a tag and links, so a delete has dependents in
/// several relations among entries that are not its own.
fn busy_store(kv: &Arc<dyn Kv>) -> Store {
    let s = open_on(kv);
    let import = |relation: &str, rows: Vec<SeedRow>, base: u8| {
        let digests: Vec<DigestInput> = (0..rows.len() as u8).map(|n| dig(base + n)).collect();
        s.import_relation_with_digests(SEED, relation, rows, &digests)
            .unwrap();
    };
    let ids: Vec<String> = (7..30).map(|n| n.to_string()).collect();
    import(
        "pages",
        ids.iter()
            .map(|id| page_row(id, &format!("p/{id}")))
            .collect(),
        1,
    );
    import(
        "tags",
        ids.iter()
            .map(|id| row(&[("page_id", id), ("tag", "yc")]))
            .collect(),
        1,
    );
    import(
        "content_chunks",
        ids.iter()
            .map(|id| chunk_row(&format!("4{id}"), id, "0", "text"))
            .collect(),
        1,
    );
    import(
        "links",
        ids.windows(2)
            .enumerate()
            .map(|(n, w)| link_row(&format!("3{n}"), &w[0], &w[1]))
            .collect(),
        1,
    );
    s
}

fn delete_page(s: &Store, n: u8) -> crate::seed::FollowResult {
    s.replace_relation_rows(
        SEED,
        "pages",
        1,
        &[key(n, &[("id", &(6 + n).to_string())])],
        &[],
        &[],
    )
    .unwrap()
}

#[test]
fn every_write_keeps_the_index_equal_to_the_one_the_entries_call_for() {
    let kv = mem_kv();
    let s = busy_store(&kv);
    assert!(indexed_marker(&*kv));
    assert!(!index_records(&*kv).is_empty());
    assert_eq!(index_records(&*kv), rebuilt_index(&*kv));
    delete_page(&s, 1);
    assert_eq!(index_records(&*kv), rebuilt_index(&*kv));
}

#[test]
fn a_store_of_the_older_format_with_entries_and_no_index_deletes_as_the_indexed_one_does() {
    let (indexed, plain) = (mem_kv(), mem_kv());
    let (a, b) = (busy_store(&indexed), busy_store(&plain));
    drop(b);
    strip_to_base_format(&plain, true);
    assert_eq!(stored_format(&*plain), FORMAT_BEFORE_FOLLOW_INDEX);
    // The open upgrades it to this build's format, and leaves the index absent: it holds entries.
    let b = open_on(&plain);
    assert_eq!(stored_format(&*plain), FORMAT_VERSION);
    assert!(!indexed_marker(&*plain));
    assert!(index_records(&*plain).is_empty());
    for n in [1, 3] {
        let (ra, rb) = (delete_page(&a, n), delete_page(&b, n));
        assert_eq!((ra.deleted, ra.upserted), (rb.deleted, rb.upserted));
    }
    assert_eq!(follower_records(&*indexed), follower_records(&*plain));
    for relation in ["pages", "tags", "content_chunks", "links"] {
        assert_eq!(
            digest_of(&a, relation),
            digest_of(&b, relation),
            "{relation}"
        );
    }
    // The deletes took every dependent: pages 7 and 9 left no chunk, tag or link entry.
    assert_eq!(entries(&b, "content_chunks"), 21);
    assert_eq!(entries(&b, "links"), 19);
}

#[test]
fn a_store_of_the_older_format_with_no_entries_gets_a_complete_index_when_it_opens() {
    let kv = mem_kv();
    drop(open_on(&kv));
    strip_to_base_format(&kv, false);
    drop(open_on(&kv));
    assert_eq!(stored_format(&*kv), FORMAT_VERSION);
    assert!(indexed_marker(&*kv));
}

/// One step of the mixed run: what it writes is a pure function of `n`, so two stores that start
/// level and take the same steps differ only in how they read.
fn step(s: &Store, n: u64) -> Result<crate::seed::FollowResult, String> {
    let r = n
        .wrapping_mul(6364136223846793005)
        .wrapping_add(1442695040888963407)
        >> 33;
    let (id, other) = ((r % 6 + 1) as u8, (r / 6 % 6 + 1) as u8);
    let slug = format!("p/{}", r / 36 % 4);
    let (generation, call) = (n + 1, &format!("{id}"));
    let put = |relation: &str, sort: u8, pk: &[(&str, &str)], row: SeedRow| {
        s.replace_relation_rows(
            SEED,
            relation,
            generation,
            &[key(sort, pk)],
            &[row],
            &[digv(sort, n as u8)],
        )
    };
    let del = |relation: &str, sort: u8, pk: &[(&str, &str)]| {
        s.replace_relation_rows(SEED, relation, generation, &[key(sort, pk)], &[], &[])
    };
    let kind = r / 144 % 9;
    match kind {
        0 | 1 => put("pages", id, &[("id", call)], page_row(call, &slug)),
        2 => del("pages", id, &[("id", call)]),
        3 | 4 => {
            let ty = ["works_at", "founded", "advises"][(r / 7 % 3) as usize];
            let mut link = link_row(&format!("{id}0"), call, &other.to_string());
            link.insert("link_type".into(), Some(ty.into()));
            put("links", 0x40 + id, &[("id", &format!("{id}0"))], link)
        }
        5 => del("links", 0x40 + id, &[("id", &format!("{id}0"))]),
        6 => put(
            "content_chunks",
            0x60 + id,
            &[("id", &format!("4{id}"))],
            chunk_row(
                &format!("4{id}"),
                &other.to_string(),
                &(r / 5 % 2).to_string(),
                "text",
            ),
        ),
        7 => put(
            "tags",
            0x80 + id,
            &[("page_id", call), ("tag", "t")],
            row(&[("page_id", call), ("tag", "t")]),
        ),
        _ => s.replace_interval(
            SEED,
            "pages",
            generation,
            Some(&hex(&[id])),
            Some(&hex(&[id + 1])),
            &[page_row(call, &slug)],
            &[digv(id, n as u8)],
        ),
    }
    .map_err(|e| e.code.to_string())
}

#[test]
fn a_mixed_run_of_puts_and_deletes_leaves_the_same_entries_on_the_indexed_path_and_the_scan() {
    let (indexed, scanned) = (mem_kv(), mem_kv());
    let (a, b) = (open_on(&indexed), open_on(&scanned));
    for s in [&a, &b] {
        s.import_relation_with_digests(SEED, "config", vec![config_row("a", "1")], &[dig(1)])
            .unwrap();
    }
    // The second store keeps its records but reads the relation: no marker.
    let mut tx = scanned.begin_write().unwrap();
    tx.delete(&index_marker()).unwrap();
    tx.commit().unwrap();
    let mut dropped = 0;
    for n in 0..400 {
        let (ra, rb) = (step(&a, n), step(&b, n));
        assert_eq!(ra, rb, "step {n}");
        dropped += ra.map_or(0, |r| r.deleted + r.displaced + r.dropped);
        if n % 20 == 0 {
            assert_eq!(
                follower_records(&*indexed),
                follower_records(&*scanned),
                "step {n}"
            );
            assert_eq!(
                index_records(&*indexed),
                rebuilt_index(&*indexed),
                "step {n}"
            );
        }
    }
    assert!(
        dropped > 20,
        "the run deleted or displaced only {dropped} rows"
    );
    for relation in ["pages", "links", "content_chunks", "tags"] {
        assert_eq!(
            digest_of(&a, relation),
            digest_of(&b, relation),
            "{relation}"
        );
    }
    assert_eq!(follower_records(&*indexed), follower_records(&*scanned));
    assert_eq!(index_records(&*indexed), rebuilt_index(&*indexed));
}
