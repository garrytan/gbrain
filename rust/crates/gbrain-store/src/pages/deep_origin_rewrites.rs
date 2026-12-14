//! A page or version stored with a write origin nested 128 deep (part 8 R1) stays writable: every
//! secondary write that rewrites the record in place (purge, version repair, the segmented hash
//! stamp, the managed sync's unbound clear, restore's rebase) keeps the origin's own depth room, as
//! the SQL `UPDATE` leaves `write_origin` untouched. Readers of such a record either read the origin
//! through the plain origin decoder or skip it with serde_json's iterative `ignore_value`.

use serde::Deserialize;
use serde_json::{Value, json};

use crate::facts::purge_tx::{PurgeVersionBodyArgs, RedactReasonsArgs};
use crate::kv::KvWrite;
use crate::pages::{
    PageInput, PageRecord, PutPageOptions, VersionRecord, all_pages, read_page, versions_of,
};
use crate::test_support::store;
use crate::write_trust::{WRITE_ORIGIN, WRITE_TRUST_TIER};
use crate::{Store, keys};

/// An origin whose JSON nests `depth` containers deep.
fn origin(depth: usize) -> String {
    format!(
        r#"{{"origin":{}0{}}}"#,
        "[".repeat(depth - 1),
        "]".repeat(depth - 1)
    )
}

/// Writes `slug` in `source` (with `source_path` when given) under a 128-deep origin, then two snapshots
/// with reasons; the page id and the two version ids.
fn seed(store: &Store, source: &str, slug: &str, source_path: Option<&str>) -> (u64, u64, u64) {
    let names = [WRITE_TRUST_TIER.to_string(), WRITE_ORIGIN.to_string()];
    store
        .apply_write_trust(&names, &["operator_curated".into(), origin(128)])
        .unwrap();
    let mut ids = Vec::new();
    for (body, reason) in [
        ("v1 secret", "kept version"),
        ("v2 secret", "pruned secret"),
    ] {
        let input: PageInput = serde_json::from_value(json!({
            "type": "note", "title": "Deep origin", "compiled_truth": body, "source_path": source_path,
        }))
        .unwrap();
        let options: PutPageOptions =
            serde_json::from_value(json!({ "sourceId": source })).unwrap();
        store.put_page(slug, &input, &options).unwrap();
        let created = store.create_version(slug, Some(source)).unwrap();
        ids.push(created["id"].as_u64().unwrap());
        let page = page(store, source, slug);
        store
            .write(|tx| {
                let mut v = version(&*tx, page.id, ids[ids.len() - 1]);
                v.change_reason = Some(reason.into());
                raw_put(tx, &keys::version(page.id, v.id), &v)
            })
            .unwrap();
    }
    store.clear_write_trust();
    let page = page(store, source, slug);
    assert!(crate::json_depth(&serde_json::to_vec(&page).unwrap()) > crate::READABLE_JSON_DEPTH);
    (page.id, ids[0], ids[1])
}

/// Stores `record` as is, past `put_json`'s depth guard: a seeded fixture, not a store write.
fn raw_put<T: serde::Serialize>(tx: &mut dyn KvWrite, key: &[u8], record: &T) -> crate::Result<()> {
    tx.put(key, &serde_json::to_vec(record)?)
}

fn page(store: &Store, source: &str, slug: &str) -> PageRecord {
    read_page(&*store.read().unwrap(), source, slug)
        .unwrap()
        .unwrap()
}

fn version(read: &dyn crate::kv::KvRead, page: u64, id: u64) -> VersionRecord {
    versions_of(read, page)
        .unwrap()
        .into_iter()
        .find(|v| v.id == id)
        .unwrap()
}

fn deep(value: Option<&Value>) -> bool {
    value.is_some_and(|v| serde_json::to_string(v).unwrap() == origin(128))
}

#[test]
fn a_purge_rewrites_a_deep_origin_version_body_and_reason_in_place() {
    let store = store();
    let (page_id, v1, v2) = seed(&store, "default", "notes/deep", None);
    store
        .set_purge_version_body(&PurgeVersionBodyArgs {
            version_id: v1 as f64,
            compiled: "[purged body]".into(),
            timeline: None,
        })
        .unwrap();
    let redacted = store
        .redact_version_change_reasons(&RedactReasonsArgs {
            source_id: "default".into(),
            needle: "secret".into(),
            reason_needle: "secret".into(),
        })
        .unwrap();
    assert_eq!(redacted, [v2]);
    let read = store.read().unwrap();
    let (first, second) = (version(&*read, page_id, v1), version(&*read, page_id, v2));
    assert_eq!(first.compiled_truth, "[purged body]");
    assert_eq!(second.change_reason.as_deref(), Some("[purged]"));
    assert!(deep(first.write_origin.as_ref()) && deep(second.write_origin.as_ref()));
}

#[test]
fn moving_and_stamping_deep_origin_versions_keeps_the_origin() {
    let store = store();
    let (from, v1, v2) = seed(&store, "default", "notes/deep", None);
    let (to, _, _) = seed(&store, "default", "notes/twin", None);
    store
        .write(|tx| {
            let mut v = version(&*tx, from, v1);
            (v.body_storage, v.body_generation) = (Some("segmented".into()), Some(7));
            raw_put(tx, &keys::version(from, v1), &v)
        })
        .unwrap();
    store
        .set_segmented_version_hash(from as i64, 7, "hash-example", 42)
        .unwrap();
    let stamped = version(&*store.read().unwrap(), from, v1);
    assert_eq!(
        (stamped.content_hash.as_deref(), stamped.body_bytes),
        (Some("hash-example"), Some(42))
    );
    assert_eq!(
        store.move_page_versions(from as i64, to as i64).unwrap(),
        [v1, v2]
    );
    let read = store.read().unwrap();
    assert!(versions_of(&*read, from).unwrap().is_empty());
    for id in [v1, v2] {
        let moved = version(&*read, to, id);
        assert_eq!(moved.page_id, to);
        assert!(deep(moved.write_origin.as_ref()));
    }
}

#[test]
fn the_managed_unbound_clear_rewrites_a_deep_origin_page_in_place() {
    let store = store();
    seed(&store, "default", "notes/deep", None);
    store
        .write(|tx| {
            let mut record = page_in(&*tx, "notes/deep");
            record.database_only_reason = Some("unbound_source".into());
            raw_put(tx, &keys::page("default", "notes/deep"), &record)
        })
        .unwrap();
    store
        .sync_store_write(
            "page_clear_unbound",
            &[json!("default"), json!("notes/deep")],
        )
        .unwrap();
    let after = page(&store, "default", "notes/deep");
    assert_eq!(after.database_only_reason, None);
    assert!(deep(after.write_origin.as_ref()));
}

fn page_in(read: &dyn crate::kv::KvRead, slug: &str) -> PageRecord {
    read_page(read, "default", slug).unwrap().unwrap()
}

/// The reader sweep's two decode paths on a record past serde_json's depth limit: the full record types
/// read the origin with the plain origin decoder, and a partial head skips it with `ignore_value`.
#[test]
fn every_page_and_version_decode_path_reads_a_deep_origin_record() {
    #[derive(Deserialize)]
    struct Head {
        slug: String,
        #[serde(default)]
        frontmatter: serde_json::Map<String, Value>,
    }
    let store = store();
    let (page_id, v1, _) = seed(&store, "default", "notes/deep", None);
    let read = store.read().unwrap();
    let bytes = read
        .get(&keys::page("default", "notes/deep"))
        .unwrap()
        .unwrap();
    let head: Head = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(
        (head.slug.as_str(), head.frontmatter.len()),
        ("notes/deep", 0)
    );
    assert!(
        serde_json::from_slice::<Value>(&bytes).is_err(),
        "the generic visitor stops at the limit"
    );
    assert!(
        all_pages(&*read)
            .unwrap()
            .iter()
            .all(|p| deep(p.write_origin.as_ref()))
    );
    assert!(deep(version(&*read, page_id, v1).write_origin.as_ref()));
    let rows = store
        .get_versions("notes/deep", &crate::pages::VersionsOptions::default())
        .unwrap();
    assert_eq!(rows.len(), 2);
}
