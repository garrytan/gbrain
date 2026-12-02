//! A connector's facts: the reads and the expiry of connector fact retirement
//! (src/core/persistence/connector-fact-retirement.ts) and of the Apple Contacts remove path
//! (src/core/apple-contacts/person-facts.ts). The SQL is in src/core/engine-sql/repair-bookkeeping.ts.
//!
//! A connector writes facts rows through remember with its provenance in `facts.source`
//! (`apple-contacts:<source id>`); all of them are ordinary `facts` records, so no record kind, format
//! number or write path is added here: the reads walk the facts the store already keeps and the expiry is
//! the same `write_fact` an `expireSourceFactNow` goes through.
//!
//! Members: `readConnectorFactCounts`, `listConnectorFactGroups`, `listOwnedConnectorFacts` and
//! `expireConnectorFacts`. `listConnectorFactGroups` orders by source id then slug with `COLLATE "C"` on
//! Postgres, so every engine answers in byte order. `FOR UPDATE` has no argument: a write transaction already holds the store's one writer.

use super::{FactRecord, for_each_source_fact, read_fact, write_fact};
use crate::Store;
use crate::error::Result;
use crate::kv::KvRead;
use crate::links::no_nul;
use crate::sources::{all_sources, read_source};
use serde_json::{Value, json};
use std::collections::BTreeMap;

/// Calls `f` with each fact of the connector with no `expired_at`, every source's: source by source, a page of ids at a
/// time, so only the matching facts are kept by the caller (a brain's other facts and their embeddings are never held).
fn for_each_active_of(
    read: &dyn KvRead,
    fact_source: &str,
    f: &mut dyn FnMut(&FactRecord) -> Result<()>,
) -> Result<()> {
    let mut failure = None;
    for source in all_sources(read)? {
        for_each_source_fact(read, &source.id, &mut |fact| {
            if fact.source != fact_source || fact.expired_at_us.is_some() {
                return true;
            }
            match f(fact) {
                Ok(()) => true,
                Err(e) => {
                    failure = Some(e);
                    false
                }
            }
        })?;
        if let Some(e) = failure.take() {
            return Err(e);
        }
    }
    Ok(())
}

impl Store {
    /// `readConnectorFactCounts(factSource)`: `{ active, stuck }`. `active` counts the unexpired facts whose
    /// `source` is `fact_source`; `stuck` the ones with no page slug or whose source is archived or gone.
    pub fn read_connector_fact_counts(&self, fact_source: &str) -> Result<Value> {
        no_nul("readConnectorFactCounts", &[("factSource", fact_source)])?;
        let read = self.read()?;
        let mut active = 0u64;
        let mut stuck = 0u64;
        for_each_active_of(&*read, fact_source, &mut |fact| {
            active += 1;
            let live_source = read_source(&*read, &fact.source_id)?.is_some_and(|s| !s.archived);
            if fact.source_markdown_slug.is_none() || !live_source {
                stuck += 1;
            }
            Ok(())
        })?;
        Ok(json!({ "active": active, "stuck": stuck }))
    }

    /// `listConnectorFactGroups(factSource)`: the unexpired facts of `fact_source` that name a page, grouped by
    /// `(source_id, source_markdown_slug)` in that order, each as `{ source_id, slug, ids }` with the ids in id order.
    pub fn list_connector_fact_groups(&self, fact_source: &str) -> Result<Vec<Value>> {
        no_nul("listConnectorFactGroups", &[("factSource", fact_source)])?;
        let read = self.read()?;
        let mut groups: BTreeMap<(String, String), Vec<u64>> = BTreeMap::new();
        for_each_active_of(&*read, fact_source, &mut |fact| {
            if let Some(slug) = &fact.source_markdown_slug {
                groups
                    .entry((fact.source_id.clone(), slug.clone()))
                    .or_default()
                    .push(fact.id);
            }
            Ok(())
        })?;
        for ids in groups.values_mut() {
            ids.sort_unstable();
        }
        Ok(groups
            .into_iter()
            .map(|((source_id, slug), ids)| json!({ "source_id": source_id, "slug": slug, "ids": ids }))
            .collect())
    }

    /// `listOwnedConnectorFacts(sourceId, ids, factSource, slug)`: of the fact `ids` (a negative id names none),
    /// the unexpired ones in `source_id` whose `source` is `fact_source` and whose page is `slug`, each as
    /// `{ id, row_num, source_markdown_slug, source, expired_at }` (`expired_at` is always null) in id order.
    pub fn list_owned_connector_facts(
        &self,
        source_id: &str,
        ids: &[i64],
        fact_source: &str,
        slug: &str,
    ) -> Result<Vec<Value>> {
        no_nul(
            "listOwnedConnectorFacts",
            &[
                ("sourceId", source_id),
                ("factSource", fact_source),
                ("slug", slug),
            ],
        )?;
        let read = self.read()?;
        let mut wanted: Vec<u64> = ids
            .iter()
            .filter_map(|id| u64::try_from(*id).ok())
            .collect();
        wanted.sort_unstable();
        wanted.dedup();
        let mut out = Vec::new();
        for id in wanted {
            if let Some(f) = read_fact(&*read, id)?
                && owned(&f, source_id, fact_source, Some(slug))
            {
                out.push(json!({
                    "id": f.id,
                    "row_num": f.row_num,
                    "source_markdown_slug": f.source_markdown_slug,
                    "source": f.source,
                    "expired_at": Value::Null,
                }));
            }
        }
        Ok(out)
    }

    /// `expireConnectorFacts(sourceId, ids, factSource)`: `UPDATE facts SET expired_at=now(),
    /// valid_until=LEAST(COALESCE(valid_until, now()), now()) WHERE source_id=$1 AND id=ANY($2) AND source=$3 AND
    /// expired_at IS NULL RETURNING id`: the ids changed, in id order. No withdrawal is written.
    pub fn expire_connector_facts(
        &self,
        source_id: &str,
        ids: &[i64],
        fact_source: &str,
    ) -> Result<Vec<u64>> {
        no_nul(
            "expireConnectorFacts",
            &[("sourceId", source_id), ("factSource", fact_source)],
        )?;
        let now = self.env.now_micros();
        let trust = &self.write_trust()?;
        let mut wanted: Vec<u64> = ids
            .iter()
            .filter_map(|id| u64::try_from(*id).ok())
            .collect();
        wanted.sort_unstable();
        wanted.dedup();
        self.write(|tx| {
            let mut changed = Vec::new();
            for id in &wanted {
                let Some(old) = read_fact(tx, *id)? else {
                    continue;
                };
                if !owned(&old, source_id, fact_source, None) {
                    continue;
                }
                let mut new = old.clone();
                new.expired_at_us = Some(now);
                new.valid_until_us = Some(old.valid_until_us.map_or(now, |v| v.min(now)));
                write_fact(tx, trust, Some(&old), &new)?;
                changed.push(*id);
            }
            Ok(changed)
        })
    }
}

/// An unexpired fact of `source_id` carrying `fact_source`, on the page `slug` when one is named.
fn owned(f: &FactRecord, source_id: &str, fact_source: &str, slug: Option<&str>) -> bool {
    f.source_id == source_id
        && f.source == fact_source
        && f.expired_at_us.is_none()
        && slug.is_none_or(|s| f.source_markdown_slug.as_deref() == Some(s))
}
