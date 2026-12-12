//! The reads the restore's purge-mirror replay makes (`src/core/belief/purge-mirror.ts`, statements in
//! `src/core/engine-sql/part7b-7375-r.ts`): the restored page a page purge names, the live facts, takes and pages a
//! fact purge names, the belief events and source incarnations that tell a replay what the ledger already holds, and
//! the purge tombstones the mirror file is rebuilt from.
//!
//! Every method answers what its statement selects. Where a statement has no `ORDER BY` the rows come back in a fixed
//! order here (id, or key order for the tombstones); the callers sort or take one row.

use super::belief_events::{CLAIMS, part_key};
use super::belief_history::{id_range, index_entries, load_event, subject_kind_prefix};
use super::belief_lifetimes::{LifetimeRecord, canonical_uuid, record_key};
use crate::env::{is_uuid, iso};
use crate::error::{Result, StoreError};
use crate::facts::purge::outcome_marker;
use crate::facts::source_rows;
use crate::jsonb::ordered;
use crate::kv::{KvRead, prefix_end, scan_prefix};
use crate::pages::all_pages;
use crate::pg_input::no_nul_pg;
use crate::sources::all_sources;
use crate::takes::page_takes;
use crate::trust::fingerprint::WithdrawalMatcher;
use crate::{Store, get_json, keys};
use serde_json::{Value, json};
use std::collections::BTreeSet;

/// The instant as `Date#toISOString` prints it (milliseconds, truncated): what the caller reads a Postgres timestamp as.
fn iso_millis(micros: i64) -> String {
    let full = iso(micros);
    format!("{}Z", &full[..full.len() - 4])
}

/// The `(incarnation, id)` of every coverage event of the source, under every subject key, by id (newest first when
/// `newest_first`): the statements filter by subject kind, and an event writer takes any subject key of that kind.
fn coverage_entries(
    read: &dyn KvRead,
    source_id: &str,
    newest_first: bool,
) -> Result<Vec<(String, u64)>> {
    let start = subject_kind_prefix(source_id, "coverage");
    let end = prefix_end(&start).unwrap_or_else(|| start.clone());
    let mut entries = index_entries(read, (start, end), false)?;
    entries.sort_by_key(|(_, id)| *id);
    if newest_first {
        entries.reverse();
    }
    Ok(entries)
}

/// Whether a tombstone of the purge ledger `F <ledger>` carries `request`. The replay asks once per candidate request,
/// so this reads only each record's request id and stops at the first match, instead of building every row of the
/// ledger as the listing does.
fn ledger_names_request(read: &dyn KvRead, ledger: u8, request: &str) -> Result<bool> {
    #[derive(serde::Deserialize)]
    struct Named {
        request_id: Option<String>,
    }
    let mut found = false;
    let mut failure = None;
    scan_prefix(read, &[keys::FACT, ledger], false, &mut |_, v| {
        match serde_json::from_slice::<Named>(v) {
            Ok(record) => found = record.request_id.as_deref() == Some(request),
            Err(e) => failure = Some(StoreError::from(e)),
        }
        !found && failure.is_none()
    })?;
    failure.map_or(Ok(found), Err)
}

/// `text::uuid` of a request id, lower-cased as Postgres stores it.
fn request_uuid(op: &str, text: &str) -> Result<String> {
    if is_uuid(text) {
        Ok(text.to_lowercase())
    } else {
        Err(StoreError::invalid(format!(
            "{op}: invalid input syntax for type uuid: \"{text}\""
        )))
    }
}

impl Store {
    /// `readReplayedPage(intent, ledger)`: the page of `source_id` whose content hash is among `content_hashes` or, with
    /// a `ledger`, that a lifetime among `lifetimes` (of the source) was minted for; the page at `slug` first, then
    /// the lowest id. Soft-deleted pages answer. `{ id, slug, source_path }` or null.
    pub fn read_replayed_page(
        &self,
        source_id: &str,
        content_hashes: &[String],
        lifetimes: &[String],
        slug: Option<&str>,
        ledger: bool,
    ) -> Result<Value> {
        no_nul_pg(
            &[Some(source_id), slug]
                .into_iter()
                .flatten()
                .chain(content_hashes.iter().map(String::as_str))
                .chain(lifetimes.iter().map(String::as_str))
                .collect::<Vec<_>>(),
        )?;
        // The SQL casts `lifetimes::uuid[]` whatever the scope, so a text that is no uuid is the error with or without a ledger.
        let lifetimes = lifetimes
            .iter()
            .map(|lifetime| canonical_uuid(lifetime))
            .collect::<Result<Vec<_>>>()?;
        let read = self.read()?;
        let mut by_lifetime: BTreeSet<i64> = BTreeSet::new();
        if ledger {
            for lifetime in &lifetimes {
                if let Some(record) = get_json::<LifetimeRecord>(&*read, &record_key(lifetime))?
                    && record.source_id == source_id
                    && let Some(page_id) = record.page_id
                {
                    by_lifetime.insert(i64::from(page_id));
                }
            }
        }
        let hashes: BTreeSet<&str> = content_hashes.iter().map(String::as_str).collect();
        let mut found: Vec<_> = all_pages(&*read)?
            .into_iter()
            .filter(|p| {
                p.source_id == source_id
                    && (p
                        .content_hash
                        .as_deref()
                        .is_some_and(|h| hashes.contains(h))
                        || by_lifetime.contains(&(p.id as i64)))
            })
            .collect();
        found.sort_by_key(|p| (Some(p.slug.as_str()) != slug, p.id));
        Ok(found.first().map_or(
            Value::Null,
            |p| json!({ "id": p.id, "slug": p.slug, "source_path": p.source_path }),
        ))
    }

    /// `listFactsByFingerprint(sourceId, factHash, visibility, subject)`: `{ id, fact, slug }` of each fact of the
    /// source with the fingerprint and visibility, for entity `subject` or every one when it is `*`, outcome markers
    /// apart, by id.
    pub fn list_facts_by_fingerprint(
        &self,
        source_id: &str,
        fact_hash: &str,
        visibility: &str,
        subject: &str,
    ) -> Result<Value> {
        no_nul_pg(&[source_id, fact_hash, visibility, subject])?;
        let read = self.read()?;
        let matcher = WithdrawalMatcher::load(&*read)?;
        let mut rows: Vec<_> = source_rows(&*read, source_id)?
            .into_iter()
            .filter(|r| {
                r.visibility == visibility
                    && matcher.current(&r.fact) == fact_hash
                    && (subject == "*" || r.entity_slug.as_deref() == Some(subject))
                    && !outcome_marker(r)
            })
            .collect();
        rows.sort_by_key(|r| r.id);
        Ok(Value::Array(
            rows.into_iter()
                .map(|r| json!({ "id": r.id, "fact": r.fact, "slug": r.source_markdown_slug }))
                .collect(),
        ))
    }

    /// `listTakesByFingerprint(sourceId, claimHash, subject)`: `{ id, claim, page_id }` of each take of the source's
    /// pages whose claim has the fingerprint, for the page at `subject` or every one when it is `*`, by id.
    pub fn list_takes_by_fingerprint(
        &self,
        source_id: &str,
        claim_hash: &str,
        subject: &str,
    ) -> Result<Value> {
        no_nul_pg(&[source_id, claim_hash, subject])?;
        let read = self.read()?;
        let matcher = WithdrawalMatcher::load(&*read)?;
        let mut rows = Vec::new();
        for page in all_pages(&*read)? {
            if page.source_id != source_id || (subject != "*" && page.slug != subject) {
                continue;
            }
            for take in page_takes(&*read, page.id)? {
                if matcher.current(&take.claim) == claim_hash {
                    rows.push((take.id, take.claim, page.id));
                }
            }
        }
        rows.sort_by_key(|r| r.0);
        Ok(Value::Array(
            rows.into_iter()
                .map(|(id, claim, page_id)| json!({ "id": id, "claim": claim, "page_id": page_id }))
                .collect(),
        ))
    }

    /// `listPagesBySlugsOrIds(sourceId, slugs, pageIds)`: `{ slug, page_id, revision }` of each page of the source
    /// named by slug or by id, soft-deleted ones too, by id.
    pub fn list_pages_by_slugs_or_ids(
        &self,
        source_id: &str,
        slugs: &[String],
        page_ids: &[i64],
    ) -> Result<Value> {
        let texts: Vec<&str> = std::iter::once(source_id)
            .chain(slugs.iter().map(String::as_str))
            .collect();
        no_nul_pg(&texts)?;
        let read = self.read()?;
        let slugs: BTreeSet<&str> = slugs.iter().map(String::as_str).collect();
        let ids: BTreeSet<i64> = page_ids.iter().copied().collect();
        let mut pages: Vec<_> = all_pages(&*read)?
            .into_iter()
            .filter(|p| {
                p.source_id == source_id
                    && (slugs.contains(p.slug.as_str()) || ids.contains(&(p.id as i64)))
            })
            .collect();
        pages.sort_by_key(|p| p.id);
        Ok(Value::Array(
            pages
                .into_iter()
                .map(|p| {
                    json!({ "slug": p.slug, "page_id": p.id, "revision": p.knowledge_revision })
                })
                .collect(),
        ))
    }

    /// `readKnownFactBeliefKey(sourceId, claimFp)`: `{ subject_key, slug, page_lifetime }` of the newest fact belief
    /// event of the source with the claim fingerprint (any incarnation), or null.
    pub fn read_known_fact_belief_key(&self, source_id: &str, claim_fp: &str) -> Result<Value> {
        const OP: &str = "readKnownFactBeliefKey";
        no_nul_pg(&[source_id, claim_fp])?;
        let read = self.read()?;
        let prefix = part_key(&[keys::TRUST, CLAIMS], &[source_id, claim_fp], None);
        for (incarnation, id) in index_entries(&*read, id_range(&prefix, 0, None), true)? {
            let e = load_event(&*read, OP, source_id, &incarnation, id)?;
            if e.subject_kind == "fact" {
                return Ok(json!({ "subject_key": e.subject_key,
                    "slug": e.slug,
                    "page_lifetime": e.page_lifetime,
                }));
            }
        }
        Ok(Value::Null)
    }

    /// `hasPurgeTombstoneForRequest(requestId)`: whether a fact, take or page purge tombstone carries the request.
    pub fn has_purge_tombstone_for_request(&self, request_id: &str) -> Result<bool> {
        no_nul_pg(&[request_id])?;
        let request = request_uuid("hasPurgeTombstoneForRequest", request_id)?;
        let read = self.read()?;
        // The fact purge ledger (`F 0x0F`), the take purge ledger (`F 0x10`) and the page purge ledger (`F 0x0C`).
        for ledger in [0x0F, 0x10, 0x0C] {
            if ledger_names_request(&*read, ledger, &request)? {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// `hasCoverageBeliefEvent(sourceId, incarnation)`: whether the source incarnation has a coverage belief event.
    pub fn has_coverage_belief_event(&self, source_id: &str, incarnation: &str) -> Result<bool> {
        no_nul_pg(&[source_id, incarnation])?;
        let incarnation = canonical_uuid(incarnation)?;
        let read = self.read()?;
        // The statement filters by subject kind alone: a coverage event under any subject key counts.
        Ok(coverage_entries(&*read, source_id, false)?
            .iter()
            .any(|(inc, _)| *inc == incarnation))
    }

    /// `listRestoreCoverageEvents()`: `{ source_id, cause, recorded_at }` of each source's newest `coverage.restored`
    /// event of its current incarnation, by source id (byte order).
    pub fn list_restore_coverage_events(&self) -> Result<Value> {
        const OP: &str = "listRestoreCoverageEvents";
        let read = self.read()?;
        let mut sources = all_sources(&*read)?;
        sources.sort_by(|a, b| a.id.cmp(&b.id));
        let mut rows = Vec::new();
        for source in sources {
            for (inc, id) in coverage_entries(&*read, &source.id, true)? {
                if inc != source.incarnation {
                    continue;
                }
                let e = load_event(&*read, OP, &source.id, &inc, id)?;
                if e.event_type == "coverage.restored" {
                    rows.push(json!({
                        "source_id": source.id,
                        "cause": ordered(&e.cause),
                        "recorded_at": iso_millis(e.recorded_at_us),
                    }));
                    break;
                }
            }
        }
        Ok(Value::Array(rows))
    }

    /// `listFactPurgeTombstones()` (native `listNamedFactPurgeTombstones`): every fact purge tombstone that names a request, in key order.
    pub fn list_named_fact_purge_tombstones(&self) -> Result<Value> {
        Ok(Value::Array(crate::facts::purge_ledger::named_tombstones(
            &*self.read()?,
        )?))
    }

    /// `listTakePurgeTombstones()` (native `listNamedTakePurgeTombstones`): every take purge tombstone that names a request, in key order.
    pub fn list_named_take_purge_tombstones(&self) -> Result<Value> {
        Ok(Value::Array(crate::facts::take_purges::named_tombstones(
            &*self.read()?,
        )?))
    }

    /// `listPagePurgeTombstones()` (native `listNamedPagePurgeTombstones`): every page purge tombstone that names a request, in key order.
    pub fn list_named_page_purge_tombstones(&self) -> Result<Value> {
        Ok(Value::Array(crate::facts::page_purges::named_tombstones(
            &*self.read()?,
        )?))
    }

    /// `listAllSourceIncarnations()`: `{ id, incarnation }` of every source, archived or not, by id (byte order).
    pub fn list_all_source_incarnations(&self) -> Result<Value> {
        let read = self.read()?;
        let mut sources = all_sources(&*read)?;
        sources.sort_by(|a, b| a.id.cmp(&b.id));
        Ok(Value::Array(
            sources
                .into_iter()
                .map(|s| json!({ "id": s.id, "incarnation": s.incarnation }))
                .collect(),
        ))
    }
}
