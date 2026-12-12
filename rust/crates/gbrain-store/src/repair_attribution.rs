//! The plan reads of `gbrain repair attribution-backfill` (`listProvenAttributionTargets`,
//! `countUnfilledAttribution`, `src/core/engine-sql/repair-plan-scans.ts`;
//! rust/docs/store/repair-bookkeeping.md, "Attribution backfill").
//!
//! A row is unfilled while its request id and principal kind are both null: `pages.revision_*`,
//! `page_versions.write_*` (joined to a page of the scope), `facts.write_*`. A committed request
//! proves a page or version row when its `outcome->>'revision'` is the row's knowledge revision,
//! its source is the page's, and it changed the page (a page mutation that reports a change, or
//! a fenced `remember` whose fact is still fenced on the request's page). It proves a fact when it
//! is a committed `remember` that inserted or superseded that fact id in the fact's source. A row
//! is a target only when exactly one request proves it, as the SQL's `HAVING count(*) = 1`.

use crate::Store;
use crate::cli_reads::pg_text::fm_text;
use crate::error::{Result, StoreError};
use crate::facts::{read_fact, source_rows, store_fact_attribution};
use crate::journal::RequestRecord;
use crate::kv::KvRead;
use crate::pages::{PageRecord, VersionRecord, all_pages, proven_revision_actor, read_page_by_id};
use crate::persistence::all_requests;
use crate::trust::tier_reads::all_versions;
use crate::{get_json, keys, put_json};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

const PAGE_OPERATIONS: [&str; 7] = [
    "put_page",
    "capture",
    "edit_page",
    "append_page",
    "delete_page",
    "restore_page",
    "revert_version",
];
const PAGE_STATUSES: [&str; 4] = ["created_or_updated", "restored", "reverted", "soft_deleted"];
const FACT_STATUSES: [&str; 2] = ["inserted", "superseded"];

/// `r.outcome->>key`.
fn outcome_text(r: &RequestRecord, key: &str) -> Option<String> {
    r.outcome
        .as_ref()
        .and_then(Value::as_object)
        .and_then(|o| fm_text(o, key))
}

fn status_in(r: &RequestRecord, statuses: &[&str]) -> bool {
    outcome_text(r, "status").is_some_and(|s| statuses.contains(&s.as_str()))
}

/// `FACT_ID`: `outcome->>'id'` when it is 1 to 18 digits, as a fact id.
fn fact_id(r: &RequestRecord) -> Option<u64> {
    outcome_text(r, "id")
        .filter(|t| (1..=18).contains(&t.len()) && t.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|t| t.parse().ok())
}

/// `MUTATED_PAGE`: the request changed its page to the revision it reports.
fn mutated_page(read: &dyn KvRead, r: &RequestRecord) -> Result<bool> {
    if PAGE_OPERATIONS.contains(&r.operation.as_str())
        && status_in(r, &PAGE_STATUSES)
        && outcome_text(r, "noop").as_deref().unwrap_or("false") != "true"
    {
        return Ok(true);
    }
    if r.operation != "remember" || !status_in(r, &FACT_STATUSES) {
        return Ok(false);
    }
    let Some(id) = fact_id(r) else {
        return Ok(false);
    };
    Ok(read_fact(read, id)?.is_some_and(|f| {
        f.source_id == r.source_id
            && f.row_num.is_some()
            && f.source_markdown_slug.as_deref() == Some(r.slug.as_str())
    }))
}

/// The attribution-backfill tables, checked as the TypeScript phase lookup checks them.
fn checked_table(table: &str) -> Result<&str> {
    match table {
        "pages" | "page_versions" | "facts" => Ok(table),
        other => Err(StoreError::invalid(format!(
            "attribution-backfill: unknown table {other}"
        ))),
    }
}

/// A committed request that proves a row: its journal id, principal and (for a fact) the request's source and slug.
#[derive(Clone)]
struct Proof {
    request: String,
    kind: String,
    principal: String,
    source_id: String,
    slug: String,
}

impl Proof {
    fn of(r: &RequestRecord) -> Self {
        Self {
            request: r.id.clone(),
            kind: r.principal_kind.clone(),
            principal: r.principal_id.clone(),
            source_id: r.source_id.clone(),
            slug: r.slug.clone(),
        }
    }
}

/// One `table` row of the scope with no attribution: its id, the source and slug a proof names it under, and the
/// committed requests that prove it.
struct Entry {
    id: u64,
    /// The page a version row belongs to, so the fill reads its record by key; none for a page or fact row.
    version_page: Option<u64>,
    source_id: String,
    slug: String,
    proofs: Vec<Proof>,
}

/// Each `table` row of the scope with no attribution, with the committed requests that prove it.
fn unfilled_entries(read: &dyn KvRead, table: &str, source_ids: &[String]) -> Result<Vec<Entry>> {
    let scope: BTreeSet<&str> = source_ids.iter().map(String::as_str).collect();
    let committed: Vec<RequestRecord> = all_requests(read)?
        .into_iter()
        .filter(|r| r.state == "committed")
        .collect();
    let mut out = Vec::new();
    if table == "facts" {
        let mut proofs: BTreeMap<(String, u64), Vec<Proof>> = BTreeMap::new();
        for r in &committed {
            if r.operation == "remember"
                && status_in(r, &FACT_STATUSES)
                && let Some(id) = fact_id(r)
            {
                proofs
                    .entry((r.source_id.clone(), id))
                    .or_default()
                    .push(Proof::of(r));
            }
        }
        for source in &scope {
            for f in source_rows(read, source)? {
                if f.receipt.write_request_id.is_none() && f.receipt.write_principal_kind.is_none()
                {
                    let proofs = proofs
                        .get(&(f.source_id.clone(), f.id))
                        .cloned()
                        .unwrap_or_default();
                    out.push(Entry {
                        id: f.id,
                        version_page: None,
                        source_id: f.source_id.clone(),
                        slug: String::new(),
                        proofs,
                    });
                }
            }
        }
        return Ok(out);
    }
    let mut proofs: BTreeMap<(String, String), Vec<&RequestRecord>> = BTreeMap::new();
    for r in &committed {
        if let Some(revision) = outcome_text(r, "revision")
            && mutated_page(read, r)?
        {
            proofs
                .entry((r.source_id.clone(), revision))
                .or_default()
                .push(r);
        }
    }
    let proven = |source: &str, revision: &str| -> Vec<Proof> {
        proofs
            .get(&(source.to_string(), revision.to_string()))
            .map(|rs| rs.iter().map(|r| Proof::of(r)).collect())
            .unwrap_or_default()
    };
    let pages = all_pages(read)?;
    if table == "pages" {
        for p in pages
            .iter()
            .filter(|p| scope.contains(p.source_id.as_str()))
        {
            let receipt = &p.revision_receipt;
            if receipt.request_id.is_none() && receipt.principal_kind.is_none() {
                out.push(Entry {
                    id: p.id,
                    version_page: None,
                    source_id: p.source_id.clone(),
                    slug: p.slug.clone(),
                    proofs: proven(&p.source_id, &p.knowledge_revision),
                });
            }
        }
        return Ok(out);
    }
    let page_of: BTreeMap<u64, &PageRecord> = pages
        .iter()
        .filter(|p| scope.contains(p.source_id.as_str()))
        .map(|p| (p.id, p))
        .collect();
    for v in all_versions(read)? {
        let Some(page) = page_of.get(&v.page_id) else {
            continue;
        };
        let written = &v.receipt.written;
        if written.request_id.is_none() && written.principal_kind.is_none() {
            out.push(Entry {
                id: v.id,
                version_page: Some(v.page_id),
                source_id: page.source_id.clone(),
                slug: page.slug.clone(),
                proofs: proven(&page.source_id, &v.knowledge_revision),
            });
        }
    }
    Ok(out)
}

/// Each unfilled `table` row of the scope with how many committed requests prove it.
fn unfilled_rows(
    read: &dyn KvRead,
    table: &str,
    source_ids: &[String],
) -> Result<Vec<(u64, usize)>> {
    Ok(unfilled_entries(read, table, source_ids)?
        .into_iter()
        .map(|e| (e.id, e.proofs.len()))
        .collect())
}

/// The unfilled rows of ids `first` to `last` that exactly one committed request proves, by id, each with the proof.
fn proven_in_range(
    read: &dyn KvRead,
    table: &str,
    source_ids: &[String],
    first: i64,
    last: i64,
) -> Result<Vec<(Entry, Proof)>> {
    let mut rows: Vec<(Entry, Proof)> = unfilled_entries(read, table, source_ids)?
        .into_iter()
        .filter(|e| i64::try_from(e.id).is_ok_and(|id| first <= id && id <= last))
        .filter_map(|mut e| match e.proofs.len() {
            1 => e.proofs.pop().map(|proof| (e, proof)),
            _ => None,
        })
        .collect();
    rows.sort_by_key(|(e, _)| e.id);
    Ok(rows)
}

impl Store {
    /// `listProvenAttributionTargets(table, sourceIds)`: the ids of the unfilled `table` rows of
    /// the sources that exactly one committed request proves, ascending.
    pub fn list_proven_attribution_targets(
        &self,
        table: &str,
        source_ids: &[String],
    ) -> Result<Value> {
        let table = checked_table(table)?;
        let read = self.read()?;
        let mut ids: Vec<u64> = unfilled_rows(&*read, table, source_ids)?
            .into_iter()
            .filter(|(_, n)| *n == 1)
            .map(|(id, _)| id)
            .collect();
        ids.sort_unstable();
        Ok(json!(ids))
    }

    /// `countUnfilledAttribution(table, sourceIds)`: how many `table` rows of the sources have no
    /// attribution.
    pub fn count_unfilled_attribution(&self, table: &str, source_ids: &[String]) -> Result<Value> {
        let table = checked_table(table)?;
        let read = self.read()?;
        Ok(json!(unfilled_rows(&*read, table, source_ids)?.len()))
    }

    /// `listProvenAttributionBatch(table, sourceIds, first, last)`: `{ source_id, slug }` of each unfilled `table` row of
    /// ids `first` to `last` that exactly one committed request proves, by row id. A fact is named by the request's
    /// source and slug, a page or version row by its page's.
    pub fn list_proven_attribution_batch(
        &self,
        table: &str,
        source_ids: &[String],
        first: i64,
        last: i64,
    ) -> Result<Value> {
        let table = checked_table(table)?;
        let source_texts: Vec<&str> = source_ids.iter().map(String::as_str).collect();
        crate::pg_input::no_nul_pg(&source_texts)?;
        let read = self.read()?;
        let rows = proven_in_range(&*read, table, source_ids, first, last)?;
        Ok(Value::Array(
            rows.into_iter()
                .map(|(e, proof)| {
                    if table == "facts" {
                        json!({ "source_id": proof.source_id, "slug": proof.slug })
                    } else {
                        json!({ "source_id": e.source_id, "slug": e.slug })
                    }
                })
                .collect(),
        ))
    }

    /// `fillProvenAttribution(table, sourceIds, first, last)`: sets the attribution of each row
    /// [`Store::list_proven_attribution_batch`] names from the request that proves it, only while it is still unset;
    /// the ids filled, ascending. Nothing else on the row changes.
    pub fn fill_proven_attribution(
        &self,
        table: &str,
        source_ids: &[String],
        first: i64,
        last: i64,
    ) -> Result<Value> {
        let table = checked_table(table)?;
        // Refuse the whole list before the first write, as the one statement does: no source is filled.
        let source_texts: Vec<&str> = source_ids.iter().map(String::as_str).collect();
        crate::pg_input::no_nul_pg(&source_texts)?;
        self.write(|tx| {
            let rows = proven_in_range(&*tx, table, source_ids, first, last)?;
            let mut filled = Vec::new();
            for (entry, proof) in rows {
                let actor = proven_revision_actor(proof.request, proof.kind, proof.principal);
                let stored = match table {
                    "pages" => match read_page_by_id(&*tx, entry.id)? {
                        Some(mut page) => {
                            // `gbrain_stamp_revision_attribution` keeps the whole old triple while any of its
                            // fields is set (a row imported with only a principal id): the row is still
                            // returned as filled, and still unfilled.
                            let old = &page.revision_receipt;
                            if old.request_id.is_none()
                                && old.principal_kind.is_none()
                                && old.principal_id.is_none()
                            {
                                page.revision_receipt = actor;
                            }
                            put_json(tx, &keys::page(&page.source_id, &page.slug), &page)?;
                            true
                        }
                        None => false,
                    },
                    "page_versions" => match match entry.version_page {
                        Some(page_id) => {
                            get_json::<VersionRecord>(&*tx, &keys::version(page_id, entry.id))?
                                .filter(|v| v.id == entry.id && v.page_id == page_id)
                        }
                        None => None,
                    } {
                        Some(mut version) => {
                            version.receipt.written = actor;
                            put_json(tx, &keys::version(version.page_id, version.id), &version)?;
                            true
                        }
                        None => false,
                    },
                    _ => match read_fact(&*tx, entry.id)? {
                        Some(mut fact) => {
                            // `gbrain_stamp_write_attribution` keeps the whole old triple while any of its
                            // fields is set (a row imported with only a principal id): the row is still
                            // returned as filled, and still unfilled.
                            let receipt = &mut fact.receipt;
                            if receipt.write_request_id.is_none()
                                && receipt.write_principal_kind.is_none()
                                && receipt.write_principal_id.is_none()
                            {
                                receipt.write_request_id = actor.request_id;
                                receipt.write_principal_kind = actor.principal_kind;
                                receipt.write_principal_id = actor.principal_id;
                            }
                            store_fact_attribution(tx, &fact)?;
                            true
                        }
                        None => false,
                    },
                };
                if stored {
                    filled.push(entry.id);
                }
            }
            Ok(json!(filled))
        })
    }
}

#[cfg(test)]
mod tests;
