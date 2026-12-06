//! The keyed lookups stay equal to what the records derive after every kind of write, and every
//! member that reads them answers exactly as the whole-store scan it replaced (`FULL_SCAN`).

use super::*;
use crate::Store;
use crate::alias_fanout_reads::TitleQuery;
use crate::chunks::{ChunkInput, UpsertChunksOptions};
use crate::link_queries::{
    ApplyTemporalInput, CoverageScope, GraphScope, KeysForOriginInput, TitledInput,
};
use crate::links::{AddLinkOptions, RemoveLinkOptions};
use crate::page_ops::DuplicateQuery;
use crate::pages::{PageInput, PutPageOptions};
use crate::sources::SourceInput;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

fn de<T: DeserializeOwned>(v: Value) -> T {
    serde_json::from_value(v).unwrap()
}

/// The index equals what the stored records derive.
fn assert_in_step(store: &Store, at: &str) {
    let read = store.read().unwrap();
    let stored = stored_entries(&*read).unwrap();
    let expected = expected_entries(&*read).unwrap();
    assert_eq!(stored, expected, "keyed index out of step after {at}");
}

/// A tiny deterministic generator (no dependency, same sequence on every run).
struct Lcg(u64);
impl Lcg {
    fn next(&mut self, n: usize) -> usize {
        self.0 = self
            .0
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        ((self.0 >> 33) % n as u64) as usize
    }
}

const SLUGS: &[&str] = &[
    "notes/a", "notes/b", "notes/c", "people/d", "people/e", "notes/f", "notes/g", "notes/h",
];
/// Titles with case variants, a dotted capital I (`to_lowercase` and `pg_lower` differ on it),
/// short titles and one past the raw title limit.
fn titles() -> Vec<String> {
    vec![
        "Acme Launch".into(),
        "acme launch".into(),
        "ACME".into(),
        "İstanbul Trip".into(),
        "ab".into(),
        "Launch".into(),
        "Widget Plan".into(),
        format!("Long {}", "x".repeat(600)),
    ]
}
const HASHES: &[&str] = &["h1", "h2", "h3"];
const FM_IDS: &[Option<&str>] = &[None, Some("doc-1"), Some("doc-2")];

fn basis(i: usize) -> Vec<f64> {
    let mut v = vec![0.0; 1536];
    v[i % 1536] = 1.0;
    v
}

fn put(store: &Store, rng: &mut Lcg, slug: &str, source: &str) -> Option<String> {
    let titles = titles();
    let title = &titles[rng.next(titles.len())];
    let mut frontmatter = json!({});
    if let Some(id) = FM_IDS[rng.next(FM_IDS.len())] {
        frontmatter["id"] = json!(id);
    }
    let input: PageInput = de(json!({
        "type": if rng.next(2) == 0 { "note" } else { "person" },
        "title": title,
        "compiled_truth": format!("{slug} body {}", rng.next(5)),
        "frontmatter": frontmatter,
        "content_hash": HASHES[rng.next(HASHES.len())],
    }));
    let options: PutPageOptions = de(json!({"sourceId": source, "index": false}));
    store
        .put_page(slug, &input, &options)
        .ok()
        .map(|row| row["knowledge_revision"].as_str().unwrap().to_string())
}

/// One random write; `Some(label)` when it ran.
fn step(store: &Store, rng: &mut Lcg) -> Option<String> {
    let slug = SLUGS[rng.next(SLUGS.len())];
    let other = SLUGS[rng.next(SLUGS.len())];
    let source = if rng.next(4) == 0 { "work" } else { "default" };
    match rng.next(11) {
        0..=2 => put(store, rng, slug, source).map(|_| format!("put {source}:{slug}")),
        3 => {
            let rev = put(store, rng, slug, "default")?;
            let n = 1 + rng.next(3);
            let chunks: Vec<Value> = (0..n)
                .map(|i| {
                    let mut c =
                        json!({"chunk_index": i, "chunk_text": format!("c{i}"), "model": "m1"});
                    if rng.next(3) > 0 {
                        c["embedding"] = json!(basis(rng.next(4)));
                    }
                    c
                })
                .collect();
            store
                .upsert_chunks(
                    slug,
                    &de::<Vec<ChunkInput>>(json!(chunks)),
                    &UpsertChunksOptions {
                        expected_revision: Some(rev),
                        seal: rng.next(3) > 0,
                        ..Default::default()
                    },
                )
                .ok()
                .map(|_| format!("chunks {slug}"))
        }
        4 => {
            let link_type = if rng.next(2) == 0 {
                "supersedes"
            } else {
                "cites"
            };
            let options = AddLinkOptions {
                link_type: Some(link_type.into()),
                link_source: Some("manual".into()),
                ..AddLinkOptions::default()
            };
            store
                .add_link(slug, other, &options)
                .ok()
                .map(|_| format!("link {slug}>{other} {link_type}"))
        }
        5 => store
            .remove_link(slug, other, &RemoveLinkOptions::default())
            .ok()
            .map(|_| format!("unlink {slug}>{other}")),
        6 => store
            .soft_delete_page(slug, None)
            .ok()
            .map(|_| format!("soft delete {slug}")),
        7 => store
            .restore_page(slug, None)
            .ok()
            .map(|_| format!("restore {slug}")),
        10 => {
            // Dated evidence the page owns (`applyLinkTemporalRows`): it replaces the page's own
            // transitions of the producer, so rows come and go.
            let page_id = crate::pages::read_page(&*store.read().ok()?, "default", slug)
                .ok()??
                .id;
            let n = rng.next(3);
            let transitions: Vec<Value> = (0..n)
                .map(|i| {
                    json!({
                        "from_slug": slug, "to_slug": other, "link_type": "works_at",
                        "kind": if i % 2 == 0 { "start" } else { "end" },
                        "occurred_on": format!("20{:02}-01-01", 10 + rng.next(10)),
                        "date_precision": "day", "producer": "timeline", "line_hash": format!("h{i}"),
                    })
                })
                .collect();
            let input: ApplyTemporalInput = de(json!({
                "pageId": page_id, "sourceId": "default", "transitions": transitions,
                "producers": ["timeline"], "linkTypes": ["works_at"],
            }));
            store
                .apply_link_temporal_rows(&input)
                .ok()
                .map(|applied| format!("temporal {slug}>{other} x{n}: {applied:?}"))
        }
        8 => store
            .delete_page(slug, Some(source))
            .ok()
            .map(|_| format!("delete {source}:{slug}")),
        _ => store
            .update_slug(slug, other, None)
            .ok()
            .map(|_| format!("rename {slug}>{other}")),
    }
}

/// Runs `read` with the keyed lookups and again as the whole-store scan; both must agree.
fn same<T: PartialEq + std::fmt::Debug>(what: &str, read: impl Fn() -> T) {
    let keyed = read();
    FULL_SCAN.with(|f| f.set(true));
    let scanned = read();
    FULL_SCAN.with(|f| f.set(false));
    assert_eq!(keyed, scanned, "{what}: keyed answer differs from the scan");
}

fn check_readers(store: &Store) {
    let titles = titles();
    let mut norms: Vec<String> = titles.iter().map(|t| t.to_lowercase()).collect();
    norms.push("missing".into());
    same("findPagesByTitles", || {
        store
            .find_pages_by_titles(&TitleQuery {
                title_norms: norms.clone(),
                source_ids: vec!["default".into(), "work".into()],
                types: vec!["note".into(), "person".into()],
                exclude_private: None,
            })
            .unwrap()
    });
    let mut queries: Vec<String> = [
        "the acme launch and widget plan",
        "ab",
        "",
        "acme\u{0}launch",
    ]
    .map(String::from)
    .to_vec();
    // Each lower-casing of each title on its own, inside other text, so neither form hides the other.
    for title in &titles {
        queries.push(format!("about {} today", crate::keyword::pg_lower(title)));
        queries.push(format!("about {} today", title.to_lowercase()));
    }
    for query in &queries {
        same(&format!("listPagesTitledIn {query:?}"), || {
            store
                .list_pages_titled_in(&TitledInput {
                    query_lower: query.clone(),
                    scope: GraphScope::default(),
                })
                .unwrap()
        });
    }
    for hash in HASHES.iter().chain(&["none"]) {
        for fm in FM_IDS {
            for exclude in [None, Some("notes/a")] {
                let q: DuplicateQuery =
                    de(json!({"hash": hash, "frontmatterId": fm, "excludeSlug": exclude}));
                for source in ["default", "work"] {
                    same("findDuplicatePage", || {
                        store.find_duplicate_page(source, &q).unwrap()
                    });
                    same("findDuplicatePages", || {
                        store
                            .find_duplicate_pages(source, std::slice::from_ref(&q))
                            .unwrap()
                    });
                }
            }
        }
    }
    same("hasSupersedeEdges", || store.has_supersede_edges().unwrap());
    let stamp = |name: &str| -> Option<String> {
        let page = crate::pages::read_page(&*store.read().ok()?, "default", name).ok()??;
        Some(crate::env::iso(page.updated_at_us))
    };
    let mid = stamp("notes/c").or_else(|| stamp("notes/a"));
    let mut lists: Vec<Value> = Vec::new();
    for sort in [
        None,
        Some("updated_desc"),
        Some("updated_asc"),
        Some("created_desc"),
        Some("slug"),
    ] {
        for (limit, offset) in [
            (None, None),
            (Some(3), None),
            (Some(2), Some(3)),
            (Some(500), Some(1)),
        ] {
            for include_deleted in [false, true] {
                let mut f = json!({"limit": limit, "offset": offset, "sort": sort, "includeDeleted": include_deleted});
                lists.push(f.clone());
                f["sourceId"] = json!("work");
                lists.push(f.clone());
                if let Some(ts) = &mid {
                    let mut g = f.clone();
                    g.as_object_mut().unwrap().remove("sourceId");
                    g["updated_after"] = json!(ts);
                    lists.push(g.clone());
                    g.as_object_mut().unwrap().remove("updated_after");
                    g["updatedAfterKeyset"] = json!({"updatedAt": ts, "slug": "notes/b"});
                    lists.push(g);
                }
            }
        }
    }
    lists.push(json!({"limit": 0}));
    lists.push(json!({"limit": 4, "excludePrivate": {"honorAliases": true, "entityPrivacy": true, "ownerOnly": "fn"}}));
    lists.push(json!({"limit": 4, "sort": "updated_asc", "excludePrivate": {"honorAliases": true, "entityPrivacy": true, "ownerOnly": "fn"}}));
    lists.push(json!({"type": "person", "limit": 3}));
    lists.push(json!({"slugPrefix": "notes/", "limit": 3}));
    for f in lists {
        let filters: crate::pages::PageFilters = de(f.clone());
        same(&format!("listPages {f}"), || {
            store.list_pages(&filters).unwrap()
        });
    }
    for page_id in 1..30 {
        same("linkRelationshipKeysForOrigin", || {
            store
                .link_relationship_keys_for_origin(&KeysForOriginInput {
                    page_id,
                    link_types: vec!["works_at".into()],
                })
                .unwrap()
        });
    }
    for scope in [
        json!({}),
        json!({"sourceId": "work"}),
        json!({"pageKind": "image"}),
    ] {
        let scope: CoverageScope = de(scope);
        same("readProjectionReadiness", || {
            store.read_projection_readiness(&scope).unwrap()
        });
    }
    let ids: Vec<u64> = (1..40).collect();
    same("cosinesByChunkIds", || {
        store.cosines_by_chunk_ids(&ids, &basis(1)).unwrap()
    });
    same("getEmbeddingsByChunkIds", || {
        store.get_embeddings_by_chunk_ids(&ids).unwrap()
    });
}

fn source(store: &Store, id: &str) {
    let input: SourceInput = de(json!({"id": id, "name": id}));
    store.upsert_source(&input).unwrap();
}

#[test]
fn the_index_stays_in_step_and_the_members_answer_as_the_scans() {
    for seed in [1u64, 7, 42] {
        let store = crate::test_support::store();
        source(&store, "work");
        let mut rng = Lcg(seed);
        let mut ran = 0;
        let mut kinds: BTreeSet<u8> = BTreeSet::new();
        for i in 0..400 {
            if let Some(label) = step(&store, &mut rng) {
                ran += 1;
                assert_in_step(&store, &format!("seed {seed} step {i}: {label}"));
                kinds.extend(
                    stored_entries(&*store.read().unwrap())
                        .unwrap()
                        .iter()
                        .map(|k| k[keys::KEYED_INDEX.len()]),
                );
            }
            if i % 25 == 24 {
                check_readers(&store);
            }
        }
        assert!(ran > 200, "seed {seed}: only {ran} writes ran");
        // The workload reached every lookup kind, so the comparison above was not vacuous.
        assert_eq!(
            kinds,
            [
                CHUNK_ID,
                TITLE,
                UNSERVED,
                SUPERSEDES,
                CONTENT_HASH,
                FRONTMATTER_ID,
                LONG_TITLE,
                TRANSITION_ORIGIN,
                UPDATED
            ]
            .into_iter()
            .collect(),
            "seed {seed}"
        );
    }
}

#[test]
fn a_rolled_back_savepoint_and_transaction_leave_the_index_in_step() {
    let store = crate::test_support::store();
    source(&store, "work");
    let mut rng = Lcg(3);
    for _ in 0..40 {
        step(&store, &mut rng);
    }
    let before = stored_entries(&*store.read().unwrap()).unwrap();
    let tx = store.begin_transaction(false).unwrap();
    for _ in 0..10 {
        step(&tx, &mut rng);
    }
    let depth = tx.savepoint().unwrap();
    for _ in 0..20 {
        step(&tx, &mut rng);
    }
    tx.rollback_savepoint(depth).unwrap();
    assert_in_step(&tx, "a savepoint rollback");
    tx.rollback_transaction().unwrap();
    drop(tx);
    assert_eq!(stored_entries(&*store.read().unwrap()).unwrap(), before);
    assert_in_step(&store, "a transaction rollback");
}

#[test]
fn concurrent_writers_keep_the_index_in_step() {
    let store = crate::test_support::occ_store();
    source(&store, "work");
    std::thread::scope(|scope| {
        for seed in 0..4u64 {
            let store = &store;
            scope.spawn(move || {
                let mut rng = Lcg(100 + seed);
                for _ in 0..60 {
                    step(store, &mut rng);
                }
            });
        }
    });
    assert_in_step(&store, "four concurrent writers");
    check_readers(&store);
}

#[test]
fn rebuild_writes_exactly_the_derived_entries() {
    let store = crate::test_support::store();
    source(&store, "work");
    let mut rng = Lcg(9);
    for _ in 0..120 {
        step(&store, &mut rng);
    }
    let want = stored_entries(&*store.read().unwrap()).unwrap();
    // Drop half the entries and add a stray one, as an index written by another build might be.
    store
        .write(|tx| {
            for key in want.iter().step_by(2) {
                tx.delete(key)?;
            }
            tx.put(&id_entry(UNSERVED, &[999_999]), &[])
        })
        .unwrap();
    store.write(rebuild).unwrap();
    assert_eq!(stored_entries(&*store.read().unwrap()).unwrap(), want);
}

/// A brain built by this build, then turned back into what a format-8 build leaves: no keyed
/// entries and the format record at 8. Returns the record store, the entries the brain had and
/// what its members answered before it was turned back.
fn format_8_brain(
    seed: u64,
) -> (
    std::sync::Arc<dyn crate::kv::Kv>,
    BTreeSet<Vec<u8>>,
    Vec<String>,
) {
    old_format_brain(seed, 8)
}

/// [`format_8_brain`] stamped `version` instead. At 9 it stands for a brain the format-9 build
/// left: here it has no keyed entries at all, so the upgrade must build every one, the
/// updated-order entries included (a format-9 brain's own entries are dropped and rewritten too).
fn old_format_brain(
    seed: u64,
    version: u32,
) -> (
    std::sync::Arc<dyn crate::kv::Kv>,
    BTreeSet<Vec<u8>>,
    Vec<String>,
) {
    old_format_brain_on(crate::test_support::mem_kv(), seed, version)
}

/// [`old_format_brain`] on the record store `kv` (an empty one), for a test that needs the file
/// under it.
fn old_format_brain_on(
    kv: std::sync::Arc<dyn crate::kv::Kv>,
    seed: u64,
    version: u32,
) -> (
    std::sync::Arc<dyn crate::kv::Kv>,
    BTreeSet<Vec<u8>>,
    Vec<String>,
) {
    let env: std::sync::Arc<dyn crate::env::Env> = std::sync::Arc::new(crate::SystemEnv);
    let store = Store::open_kv(kv.clone(), env, crate::OpenOptions::default()).unwrap();
    source(&store, "work");
    let mut rng = Lcg(seed);
    for _ in 0..120 {
        step(&store, &mut rng);
    }
    let want = stored_entries(&*store.read().unwrap()).unwrap();
    assert!(!want.is_empty());
    let said = answers(&store);
    drop(store);
    let mut tx = kv.begin_write().unwrap();
    for key in &want {
        tx.delete(key).unwrap();
    }
    let mut stored: crate::StoredFormat = crate::get_json(&*tx, &keys::meta("format"))
        .unwrap()
        .unwrap();
    stored.format_version = version;
    crate::put_json(&mut *tx, &keys::meta("format"), &stored).unwrap();
    tx.commit().unwrap();
    (kv, want, said)
}

/// Every record of a store, key and value (the commit sequence and other reserved keys aside).
fn dump(kv: &dyn crate::kv::Kv) -> Vec<(Vec<u8>, Vec<u8>)> {
    let mut out = Vec::new();
    kv.snapshot()
        .unwrap()
        .scan(&[], &[0xFF; 64], false, &mut |k, v| {
            out.push((k.to_vec(), v.to_vec()));
            true
        })
        .unwrap();
    out
}

/// What the members that read the keyed lookups answer, for comparing two opens of a brain.
fn answers(store: &Store) -> Vec<String> {
    let ids: Vec<u64> = (1..40).collect();
    let titled = TitledInput {
        query_lower: "the acme launch and widget plan".into(),
        scope: GraphScope::default(),
    };
    let q: DuplicateQuery = de(json!({"hash": "h1", "frontmatterId": "doc-1"}));
    let mut out = vec![
        format!(
            "{:?}",
            store.find_pages_by_titles(&TitleQuery {
                title_norms: titles().iter().map(|t| t.to_lowercase()).collect(),
                source_ids: vec!["default".into(), "work".into()],
                types: vec!["note".into(), "person".into()],
                exclude_private: None,
            })
        ),
        format!("{:?}", store.list_pages_titled_in(&titled)),
        format!("{:?}", store.find_duplicate_page("default", &q)),
        format!("{:?}", store.has_supersede_edges()),
        format!("{:?}", store.read_projection_readiness(&de(json!({})))),
        format!("{:?}", store.cosines_by_chunk_ids(&ids, &basis(1))),
        format!("{:?}", store.list_pages(&de(json!({"limit": 7})))),
        format!(
            "{:?}",
            store.list_pages(&de(
                json!({"limit": 5, "sort": "updated_asc", "includeDeleted": true})
            ))
        ),
    ];
    for page_id in 1..30 {
        out.push(format!(
            "{:?}",
            store.link_relationship_keys_for_origin(&KeysForOriginInput {
                page_id,
                link_types: vec!["works_at".into()],
            })
        ));
    }
    out
}

#[test]
fn a_format_9_brain_gets_every_keyed_lookup_when_it_opens() {
    let (kv, want, said) = old_format_brain(17, 9);
    let env: std::sync::Arc<dyn crate::env::Env> = std::sync::Arc::new(crate::SystemEnv);
    let store = Store::open_kv(kv, env, crate::OpenOptions::default()).unwrap();
    assert_eq!(store.info().format_version, crate::FORMAT_VERSION);
    assert_eq!(stored_entries(&*store.read().unwrap()).unwrap(), want);
    assert!(want.iter().any(|k| k[keys::KEYED_INDEX.len()] == UPDATED));
    assert_eq!(answers(&store), said);
    check_readers(&store);
}

#[test]
fn a_format_8_brain_gets_its_index_when_it_opens() {
    let (kv, want, said) = format_8_brain(11);
    let env: std::sync::Arc<dyn crate::env::Env> = std::sync::Arc::new(crate::SystemEnv);
    let store = Store::open_kv(kv, env, crate::OpenOptions::default()).unwrap();
    assert_eq!(store.info().format_version, crate::FORMAT_VERSION);
    assert_eq!(stored_entries(&*store.read().unwrap()).unwrap(), want);
    assert_eq!(answers(&store), said);
    check_readers(&store);
}

/// The 8 to 9 upgrade fails at its last write (the format record) or at its commit: the open
/// reports the failure, the brain is left exactly as a format-8 build left it (format 8, every
/// record byte for byte, no keyed entry), and the next open upgrades it and every member answers
/// as it did before the brain was turned back to format 8.
/// The upgrade must be one transaction: a step committed on its own would leave keyed entries.
fn upgrade_fails_then_succeeds(op: crate::test_support::FaultOp, from: u32) {
    upgrade_fails_at(
        match op {
            crate::test_support::FaultOp::Commit => &[crate::test_support::FaultOp::Commit],
            _ => &[crate::test_support::FaultOp::Put],
        },
        |key| key == keys::meta("format").as_slice(),
        from,
    );
}

/// [`upgrade_fails_then_succeeds`] with the fault at the calls `ops` on the keys `fail_on` accepts.
fn upgrade_fails_at(
    ops: &'static [crate::test_support::FaultOp],
    fail_on: fn(&[u8]) -> bool,
    from: u32,
) {
    use crate::test_support::FaultyKv;
    let (inner, want, said) = old_format_brain(13, from);
    let env: std::sync::Arc<dyn crate::env::Env> = std::sync::Arc::new(crate::SystemEnv);
    let before = dump(&*inner);
    let faulty: std::sync::Arc<dyn crate::kv::Kv> = std::sync::Arc::new(FaultyKv {
        inner: inner.clone(),
        code: crate::error::STORE_IO,
        ops,
        fail_on,
    });
    let err = Store::open_kv(faulty, env.clone(), crate::OpenOptions::default())
        .err()
        .expect("the open must fail");
    assert_eq!(err.code, crate::error::STORE_IO, "{}", err.message);
    let after = dump(&*inner);
    let stored: crate::StoredFormat =
        crate::get_json(&*inner.snapshot().unwrap(), &keys::meta("format"))
            .unwrap()
            .unwrap();
    assert_eq!(
        stored.format_version, from,
        "the failed upgrade moved the format"
    );
    assert!(
        stored_entries(&*inner.snapshot().unwrap())
            .unwrap()
            .is_empty(),
        "the failed upgrade left keyed entries behind"
    );
    assert!(after == before, "the failed upgrade changed records");
    // The next open runs the upgrade again, and it holds what an upgrade with no failure holds.
    let store = Store::open_kv(inner, env.clone(), crate::OpenOptions::default()).unwrap();
    assert_eq!(store.info().format_version, crate::FORMAT_VERSION);
    assert_eq!(stored_entries(&*store.read().unwrap()).unwrap(), want);
    assert_eq!(answers(&store), said);
    check_readers(&store);
}

#[test]
fn an_upgrade_that_fails_at_its_last_write_leaves_the_format_8_brain_and_runs_again() {
    upgrade_fails_then_succeeds(crate::test_support::FaultOp::Put, 8);
}

#[test]
fn an_upgrade_that_fails_at_its_commit_leaves_the_format_8_brain_and_runs_again() {
    upgrade_fails_then_succeeds(crate::test_support::FaultOp::Commit, 8);
}

/// The same for the upgrade from format 9 to this build's format (`crate::FORMAT_VERSION`): the
/// brain stays readable at format 9, with no entry the new format adds, and the next open upgrades.
#[test]
fn an_upgrade_from_format_9_that_fails_at_its_last_write_leaves_the_brain_at_9_and_runs_again() {
    upgrade_fails_then_succeeds(crate::test_support::FaultOp::Put, 9);
}

#[test]
fn an_upgrade_from_format_9_that_fails_at_its_commit_leaves_the_brain_at_9_and_runs_again() {
    upgrade_fails_then_succeeds(crate::test_support::FaultOp::Commit, 9);
}

/// An updated-order entry (`UPDATED`), the last kind the rebuild writes: when its first put
/// fails, every entry of the other kinds is already written in the upgrade's transaction.
fn is_updated_entry(key: &[u8]) -> bool {
    key.len() > keys::KEYED_INDEX.len()
        && key.starts_with(&keys::KEYED_INDEX)
        && key[keys::KEYED_INDEX.len()] == UPDATED
}

/// The upgrade fails partway through the keyed rebuild, after it wrote the other kinds' entries:
/// the open reports the failure instead of carrying on with a short index, and nothing it wrote is
/// kept. A rebuild that skipped an entry it could not write would open a brain with lookups that
/// miss pages.
#[test]
fn an_upgrade_that_fails_partway_through_the_keyed_rebuild_leaves_the_format_8_brain() {
    upgrade_fails_at(&[crate::test_support::FaultOp::Put], is_updated_entry, 8);
}

#[test]
fn an_upgrade_from_format_9_that_fails_partway_through_the_keyed_rebuild_leaves_the_brain_at_9() {
    upgrade_fails_at(&[crate::test_support::FaultOp::Put], is_updated_entry, 9);
}

/// The upgrade's commit fails on the disk's sync, on the record engine itself (redb over a file
/// whose next sync fails), not a wrapper that drops the transaction. The open reports the failure.
/// The next open of the same bytes finds either the format-8 brain, every record byte for byte,
/// or the whole upgrade (this build's format and every keyed entry), never a mix; it then holds
/// what an upgrade with no failure holds.
#[test]
fn an_upgrade_whose_commit_fails_to_sync_leaves_the_old_brain_or_the_new_one_never_a_mix() {
    use crate::redb_kv::RedbKv;
    use crate::test_support::FlakyFile;
    use std::sync::atomic::Ordering::SeqCst;
    let file = FlakyFile::default();
    let on_file = |file: &FlakyFile| -> std::sync::Arc<dyn crate::kv::Kv> {
        std::sync::Arc::new(RedbKv::open_backend(Box::new(file.clone())).unwrap())
    };
    let (kv, want, said) = old_format_brain_on(on_file(&file), 13, 8);
    let before = dump(&*kv);
    drop(kv);
    let env: std::sync::Arc<dyn crate::env::Env> = std::sync::Arc::new(crate::SystemEnv);
    let kv = on_file(&file);
    file.fail_sync.store(true, SeqCst);
    let err = Store::open_kv(kv, env.clone(), crate::OpenOptions::default())
        .err()
        .expect("the open must fail");
    assert_eq!(err.code, crate::error::STORE_IO, "{}", err.message);
    assert!(!file.fail_sync.load(SeqCst), "the sync fault never fired");
    // The next process opens the same bytes.
    let kv = on_file(&file);
    let stored: crate::StoredFormat =
        crate::get_json(&*kv.snapshot().unwrap(), &keys::meta("format"))
            .unwrap()
            .unwrap();
    if stored.format_version == 8 {
        assert!(dump(&*kv) == before, "the failed upgrade changed records");
    } else {
        assert_eq!(stored.format_version, crate::FORMAT_VERSION);
        assert_eq!(stored_entries(&*kv.snapshot().unwrap()).unwrap(), want);
    }
    let store = Store::open_kv(kv, env, crate::OpenOptions::default()).unwrap();
    assert_eq!(store.info().format_version, crate::FORMAT_VERSION);
    assert_eq!(stored_entries(&*store.read().unwrap()).unwrap(), want);
    assert_eq!(answers(&store), said);
    check_readers(&store);
}

/// A build that opens formats 1 to 9 only (the format-9 build) refuses a brain this build
/// upgraded, before it writes anything, so it cannot leave the updated-order entries stale.
#[test]
fn a_format_9_build_refuses_a_brain_at_this_build_s_format() {
    let (kv, _, _) = old_format_brain(19, 9);
    let env: std::sync::Arc<dyn crate::env::Env> = std::sync::Arc::new(crate::SystemEnv);
    let store = Store::open_kv(kv.clone(), env.clone(), crate::OpenOptions::default()).unwrap();
    assert_eq!(store.info().format_version, crate::FORMAT_VERSION);
    drop(store);
    let before = dump(&*kv);
    let format_9_build: Vec<u32> = (1..=9).collect();
    let err = Store::open_kv_in(
        kv.clone(),
        env,
        crate::OpenOptions::default(),
        &format_9_build,
        crate::OpenMode::Write { dir: None },
    )
    .err()
    .expect("a format-9 build must refuse the upgraded brain");
    assert_eq!(err.code, crate::error::FORMAT_UNKNOWN, "{}", err.message);
    assert!(
        err.message
            .contains(&format!("store format {}", crate::FORMAT_VERSION)),
        "{}",
        err.message
    );
    assert!(dump(&*kv) == before, "the refused open changed records");
}

#[test]
fn a_raw_title_entry_reads_back_its_title_and_page() {
    let key = title_entry("a\u{0}b", 7);
    assert_eq!(raw_title_of(&key), Some((&b"a\0b"[..], 7)));
    let long = "x".repeat(RAW_TITLE_MAX + 1);
    assert_eq!(title_entry(&long, 7)[keys::KEYED_INDEX.len()], LONG_TITLE);
    assert_eq!(
        title_entry(&"x".repeat(RAW_TITLE_MAX), 7)[keys::KEYED_INDEX.len()],
        TITLE
    );
}

/// A write that reads the lookups inside its own statement (`applyLinkTemporalRows` reads the
/// origin's keys after inserting transitions) answers as the scan does: the same seeded workload
/// run with the lookups and with the scans returns the same answer from every write.
#[test]
fn every_write_answers_as_the_scans_inside_its_own_statement() {
    let run = |full_scan: bool| {
        FULL_SCAN.with(|f| f.set(full_scan));
        let store = crate::test_support::store();
        source(&store, "work");
        let mut rng = Lcg(5);
        let labels: Vec<Option<String>> = (0..400).map(|_| step(&store, &mut rng)).collect();
        FULL_SCAN.with(|f| f.set(false));
        labels
    };
    let keyed = run(false);
    let scanned = run(true);
    let temporal = keyed
        .iter()
        .flatten()
        .filter(|l| l.starts_with("temporal") && !l.contains("keys_after: []"))
        .count();
    assert!(
        temporal > 5,
        "only {temporal} temporal writes returned keys"
    );
    assert_eq!(keyed, scanned);
}

/// Transition-only evidence: a new dated relationship with no link between the pages reports its
/// key in `keys_after`, so the caller materializes its relationship state.
#[test]
fn new_transitions_with_no_link_are_in_keys_after() {
    let store = crate::test_support::store();
    let mut rng = Lcg(1);
    put(&store, &mut rng, "people/a", "default");
    put(&store, &mut rng, "companies/b", "default");
    let page_id = crate::pages::read_page(&*store.read().unwrap(), "default", "people/a")
        .unwrap()
        .unwrap()
        .id;
    let to_id = crate::pages::read_page(&*store.read().unwrap(), "default", "companies/b")
        .unwrap()
        .unwrap()
        .id;
    let input: ApplyTemporalInput = de(json!({
        "pageId": page_id, "sourceId": "default", "producers": ["timeline"], "linkTypes": ["works_at"],
        "transitions": [{ "from_slug": "people/a", "to_slug": "companies/b", "link_type": "works_at",
            "kind": "start", "occurred_on": "2020-01-01", "date_precision": "day", "producer": "timeline",
            "line_hash": "h" }],
    }));
    let applied = store.apply_link_temporal_rows(&input).unwrap();
    let want = vec![crate::link_queries::RelationshipKey {
        from_page_id: page_id,
        to_page_id: to_id,
        link_type: "works_at".into(),
    }];
    assert_eq!(applied.inserted, want);
    assert_eq!(applied.keys_after, want);
    // Applying the same evidence again replaces the row: still one key, still reported.
    let again = store.apply_link_temporal_rows(&input).unwrap();
    assert_eq!(again.keys_after, want);
}

/// Pages written in one transaction share one `updated_at`, so `listPages` orders them by its
/// tie-breaks alone (slug, then source, then id). Every sort, limit, offset and cursor over such
/// ties answers as the member's own scan, sort and slice (the walk is off under `FULL_SCAN`).
#[test]
fn list_pages_by_update_time_keeps_its_tie_breaks() {
    let store = crate::test_support::store();
    source(&store, "work");
    let tx = store.begin_transaction(false).unwrap();
    for slug in ["notes/b", "notes/a", "notes/c", "people/a"] {
        for src in ["work", "default"] {
            let input: PageInput =
                de(json!({"type": "note", "title": slug, "compiled_truth": "x"}));
            let options: PutPageOptions = de(json!({"sourceId": src, "index": false}));
            tx.put_page(slug, &input, &options).unwrap();
        }
    }
    tx.commit_transaction().unwrap();
    drop(tx);
    let mut rng = Lcg(23);
    // Pages written later, at other times, around the tied ones.
    for i in 0..30 {
        put(&store, &mut rng, &format!("extra/{i}"), "default");
    }
    let tied = {
        let read = store.read().unwrap();
        crate::env::iso(
            crate::pages::read_page(&*read, "work", "notes/a")
                .unwrap()
                .unwrap()
                .updated_at_us,
        )
    };
    let tie_count = crate::pages::all_pages(&*store.read().unwrap())
        .unwrap()
        .iter()
        .filter(|p| crate::env::iso(p.updated_at_us) == tied)
        .count();
    assert!(
        tie_count >= 8,
        "only {tie_count} pages share the transaction's time"
    );
    for sort in [None, Some("updated_asc")] {
        for (limit, offset) in [
            (Some(1), None),
            (Some(3), Some(2)),
            (Some(5), Some(6)),
            (Some(50), None),
        ] {
            for cursor in [None, Some("notes/a"), Some("notes/b"), Some("people/a")] {
                let mut f = json!({"limit": limit, "offset": offset, "sort": sort});
                if let Some(slug) = cursor {
                    f["updatedAfterKeyset"] = json!({"updatedAt": tied, "slug": slug});
                }
                let filters: crate::pages::PageFilters = de(f.clone());
                same(&format!("listPages over ties {f}"), || {
                    store.list_pages(&filters).unwrap()
                });
            }
        }
    }
}

/// The next format's upgrade (a build one format past this one) does not rebuild the keyed entries
/// again: a record under the keyed tag in a brain at this build's format survives it.
#[test]
fn a_later_format_s_upgrade_does_not_rebuild_the_keyed_entries_again() {
    assert!(crate::FORMAT_VERSIONS.contains(&REBUILT_AT_FORMAT));
    const { assert!(REBUILT_AT_FORMAT <= crate::FORMAT_VERSION) };
    let kv = crate::test_support::mem_kv();
    let store = Store::open_kv(
        kv.clone(),
        std::sync::Arc::new(crate::SystemEnv),
        crate::OpenOptions::default(),
    )
    .unwrap();
    let mut marker = keys::KEYED_INDEX.to_vec();
    marker.extend_from_slice(b"\xffmarker");
    store.write(|w| w.put(&marker, b"")).unwrap();
    drop(store);
    let stored = crate::upgrade_format_to(&*kv, crate::FORMAT_VERSION + 1).unwrap();
    assert_eq!(stored.format_version, crate::FORMAT_VERSION + 1);
    assert!(
        kv.snapshot().unwrap().get(&marker).unwrap().is_some(),
        "the next format's upgrade rebuilt the keyed entries again"
    );
}

/// A title index alone: one raw title entry per `(title, id)`.
fn title_index(titles: &[(String, u64)]) -> crate::kv::counting::Counting {
    let mut kv = crate::kv::counting::Counting::default();
    for (title, id) in titles {
        kv.entries.insert(title_entry(title, *id), Vec::new());
    }
    kv
}

/// The substring title reader as first written: one key range per starting character of the
/// query, each read on its own. The merged reader must find exactly the same ids.
fn titled_within_per_start(read: &dyn KvRead, query: &str, min_chars: usize) -> BTreeSet<u64> {
    let mut ids = BTreeSet::new();
    for (start, _) in query.char_indices() {
        let rest = &query[start..];
        let Some(lead_end) = rest
            .char_indices()
            .nth(min_chars.max(1) - 1)
            .map(|(i, c)| i + c.len_utf8())
        else {
            break;
        };
        let from = raw_title_prefix(&rest[..lead_end]);
        let to = crate::kv::prefix_end(&raw_title_prefix(rest)).unwrap();
        read.scan(&from, &to, false, &mut |k, _| {
            if let Some((title, id)) = raw_title_of(k)
                && rest.as_bytes().starts_with(title)
            {
                ids.insert(id);
            }
            true
        })
        .unwrap();
    }
    ids
}

/// Short titles and queries over a small alphabet (two-byte and three-byte characters included),
/// so titles repeat, overlap and run into the ends of the query: the substring title reader finds
/// the same pages as one range read per starting character.
#[test]
fn the_substring_title_reader_finds_what_one_range_per_character_finds() {
    const CHARS: &[&str] = &["a", "b", "é", "ẞ", "z"];
    let mut rng = Lcg(29);
    let word = |rng: &mut Lcg, len: usize| -> String {
        (0..len).map(|_| CHARS[rng.next(CHARS.len())]).collect()
    };
    let mut titles: Vec<(String, u64)> = Vec::new();
    for id in 1..=300 {
        let len = 1 + rng.next(5);
        titles.push((word(&mut rng, len), id));
    }
    let kv = title_index(&titles);
    let mut queries: Vec<String> = Vec::new();
    for _ in 0..400 {
        let len = rng.next(14);
        queries.push(word(&mut rng, len));
    }
    queries.extend([
        "a".repeat(40),
        "ab".repeat(20),
        "é".repeat(30),
        format!("{}z", "a".repeat(60)),
        format!("{}ẞ", "a".repeat(45)),
        String::new(),
    ]);
    for query in &queries {
        for min_chars in 0..=4 {
            let want = titled_within_per_start(&kv, query, min_chars);
            let got = title_ids_within(&kv, query, min_chars).unwrap();
            assert_eq!(got, Some(want), "query {query:?}, min_chars {min_chars}");
        }
    }
    assert_eq!(title_ids_within(&kv, "a\0b", 3).unwrap(), None);
    let too_long = "a".repeat(RAW_TITLE_MAX + 1);
    assert_eq!(title_ids_within(&kv, &too_long, 3).unwrap(), None);
}

/// A query that repeats one character reads each title entry once. 512 `a` characters over 300
/// pages titled `aaa` once read the same 300 entries for each of the 510 starting characters.
#[test]
fn a_long_repeated_query_reads_each_title_entry_once() {
    let titles: Vec<(String, u64)> = (1..=300).map(|id| ("aaa".to_string(), id)).collect();
    let kv = title_index(&titles);
    let query = "a".repeat(RAW_TITLE_MAX);
    let ids = title_ids_within(&kv, &query, 3).unwrap().unwrap();
    assert_eq!(ids, (1..=300).collect::<BTreeSet<u64>>());
    assert!(
        kv.delivered.get() <= titles.len(),
        "read {} title entries for {} pages",
        kv.delivered.get(),
        titles.len()
    );
}

/// MF-2: the upgrade reads the records a page at a time, and a page ends at its byte bound as well as its record count,
/// so a brain whose manifest rows are large never holds thousands of them at once.
#[test]
fn the_upgrade_reads_records_in_pages_bounded_by_bytes_and_visits_each_once() {
    let store = crate::test_support::store();
    let prefix = vec![crate::keys::PAGE_BODY, crate::page_body::MANIFEST];
    let value = vec![1u8; BUILD_PAGE_BYTES / 3 + 1];
    let mut seen = Vec::new();
    let mut largest = 0;
    store
        .write(|tx| {
            for i in 0..10u8 {
                let mut key = prefix.clone();
                key.push(i);
                tx.put(&key, &value)?;
            }
            for_each_page(tx, &prefix, &mut |_, page| {
                largest = largest.max(page.len());
                seen.extend(page.iter().map(|(k, _)| *k.last().unwrap()));
                Ok(())
            })
        })
        .unwrap();
    assert_eq!(seen, (0..10u8).collect::<Vec<_>>());
    assert_eq!(largest, 3, "a page holds the records up to its byte bound");
}
