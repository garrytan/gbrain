//! `listLexicalContestCandidates` reads only the entity's facts (the `BY_ENTITY` index), not every fact of the source
//! with its embedding, and answers exactly as the whole-source filter it replaced.

use super::contest::LexicalContestQuery;
use super::{InsertFactsArgs, ROW, source_rows};
use crate::error::Result;
use crate::kv::{Kv, KvRead, KvWrite};
use crate::{OpenOptions, Store, SystemEnv, keys};
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};

/// A read that counts its point reads of fact rows.
struct FactReads(Box<dyn KvRead>, Arc<AtomicUsize>);

impl KvRead for FactReads {
    fn get(&self, key: &[u8]) -> Result<Option<Vec<u8>>> {
        if key.starts_with(&[keys::FACT, ROW]) {
            self.1.fetch_add(1, SeqCst);
        }
        self.0.get(key)
    }

    fn scan(
        &self,
        start: &[u8],
        end: &[u8],
        reverse: bool,
        f: &mut dyn FnMut(&[u8], &[u8]) -> bool,
    ) -> Result<()> {
        self.0.scan(start, end, reverse, f)
    }
}

struct CountingKv(Arc<dyn Kv>, Arc<AtomicUsize>);

impl Kv for CountingKv {
    fn snapshot(&self) -> Result<Box<dyn KvRead>> {
        Ok(Box::new(FactReads(self.0.snapshot()?, self.1.clone())))
    }
    fn versioned_snapshot(&self) -> Result<(Box<dyn KvRead + Send>, u64)> {
        self.0.versioned_snapshot()
    }
    fn begin_write(&self) -> Result<Box<dyn KvWrite>> {
        self.0.begin_write()
    }
    fn version(&self) -> Result<u64> {
        self.0.version()
    }
}

const OTHER_ROWS: usize = 60;

#[test]
fn lexical_contest_reads_only_the_entitys_facts_and_answers_as_the_source_filter() {
    let reads = Arc::new(AtomicUsize::new(0));
    let kv = CountingKv(crate::test_support::mem_kv(), reads.clone());
    let store = Store::open_kv(Arc::new(kv), Arc::new(SystemEnv), OpenOptions::default()).unwrap();
    let mut rows: Vec<Value> = (0..OTHER_ROWS)
        .map(|i| json!({ "fact": format!("other {i}"), "entity_slug": "people/bob-example", "visibility": "world", "source": "t" }))
        .collect();
    for (i, (entity, kind, visibility)) in [
        ("people/alice-example", "fact", "world"),
        ("people/alice-example", "fact", "world"),
        ("people/alice-example", "preference", "world"),
        ("people/alice-example", "fact", "private"),
        ("people/alice-example-2", "fact", "world"),
    ]
    .into_iter()
    .enumerate()
    {
        rows.push(json!({ "fact": format!("alice {i}"), "entity_slug": entity, "kind": kind, "visibility": visibility, "source": "t" }));
    }
    store
        .insert_facts(
            &serde_json::from_value::<InsertFactsArgs>(
                json!({ "sourceId": "default", "rows": rows }),
            )
            .unwrap(),
        )
        .unwrap();
    let q = LexicalContestQuery {
        source_id: "default".into(),
        entity_slug: "people/alice-example".into(),
        kind: "fact".into(),
        visibility: "world".into(),
        page_slug: None,
        writer: "nobody".into(),
    };

    let before = reads.load(SeqCst);
    let got = store.list_lexical_contest_candidates(&q).unwrap();
    let used = reads.load(SeqCst) - before;

    let read = store.read().unwrap();
    let mut want: Vec<_> = source_rows(&*read, "default")
        .unwrap()
        .into_iter()
        .filter(|r| {
            r.entity_slug.as_deref() == Some("people/alice-example")
                && r.kind == "fact"
                && r.visibility == "world"
                && !r.on_owned_memory_page()
        })
        .collect();
    want.sort_by_key(|r| std::cmp::Reverse(r.id));
    let want: Vec<Value> = want
        .iter()
        .map(|r| json!({ "id": r.id, "fact": r.fact, "trust_tier": r.tier().as_str() }))
        .collect();
    assert_eq!(got.len(), 2);
    assert_eq!(
        serde_json::to_string(&got).unwrap(),
        serde_json::to_string(&want).unwrap()
    );
    assert!(used <= 4, "read {used} fact rows for an entity with 4");
}
