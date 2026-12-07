//! The deletes of a page purge's sweep in the write gate (`deletePurgedPageHolds` and `deletePurgedPageGateReceipts`, SQL in
//! src/core/engine-sql/page-purge-sweep.ts): the holds a purged page owns in a source (bound to its page id, or unbound at its slug when no other page of its reach exists), and the receipts that name a page, its facts,
//! its takes or those holds; and `deletePurgedSlugHolds` (engine-sql/purge-slug-stores.ts), the same holds of several pages
//! up to each page's deletion time, with the receipts of the holds it deleted. Neither table has a foreign key, so nothing
//! else removes them with the page.

use super::binding::{owned_by_deleted_page, source_holds};
use super::{
    HOLD, HoldRecord, ReceiptRecord, all_receipts, by_id, delete_hold_indexes, delete_receipt,
    receipts_of,
};
use crate::Store;
use crate::error::{Result, StoreError};
use crate::kv::KvWrite;
use crate::links::no_nul;
use crate::persistence::parse_timestamptz;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashSet;

/// One purged page of `deletePurgedSlugHolds`: its slug, its id when the caller has it, and, for a tombstone expiry, the instant
/// it was soft deleted (ISO text, microseconds kept). The id decides which holds the page owns: a hold bound to it goes
/// wherever it was renamed to, and a hold bound to another page is left alone.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PurgedSlugPage {
    pub slug: String,
    #[serde(default)]
    pub id: Option<i64>,
    #[serde(default)]
    pub deleted_at: Option<String>,
}

/// One purged page as the deletes read it: slug, id when known, and the cut-off (the later of a hold's created and last seen
/// must be up to it; None is no cut-off).
#[derive(Debug, Clone)]
pub(crate) struct PurgedPage<'a> {
    pub slug: &'a str,
    pub id: Option<u64>,
    pub upto: Option<i64>,
}

/// A page's `deletedAt` as microseconds: what `::timestamptz` makes of the text the callers send (Postgres `deleted_at::text`,
/// `2026-11-18 02:37:05.215+00`, or ISO with `Z` or an offset), microseconds kept. Text that is not a time is refused with
/// Postgres's own wording, before anything is deleted.
fn deleted_at_micros(text: &str) -> Result<i64> {
    parse_timestamptz(text, "deletedAt").map_err(|_| {
        StoreError::invalid(format!(
            "deletePurgedSlugHolds deletedAt: invalid input syntax for type timestamp with time zone: {text:?}"
        ))
    })
}

/// The deletes of `deletePurgedSlugHolds` inside a caller's transaction (`holdOwnedByDeletedPageSql` with the `upto` rule): a
/// hold of the source goes when some purged page owns it (bound to that page, or unbound and reaching its slug with no other
/// page row reachable) and the hold was last seen (the later of created and last seen) up to that page's cut-off, with its
/// dedupe keys and the receipts of the hold. The source's holds are read once through the dedupe index, so the store is
/// never loaded whole. The page hard deletes (`deletePages`, `purgeDeletedPages`, page_ops.rs) call it, after removing the
/// pages, with the pages they removed. Returns (holds, receipts) deleted.
pub(crate) fn delete_slug_holds(
    tx: &mut dyn KvWrite,
    source_id: &str,
    pages: &[PurgedPage<'_>],
) -> Result<(u64, u64)> {
    let mut holds = 0u64;
    let mut receipts = 0u64;
    if pages.is_empty() {
        return Ok((holds, receipts));
    }
    for hold in source_holds(&*tx, source_id)? {
        let last = hold.created_at_us.max(hold.last_seen_at_us);
        let mut owned = false;
        for page in pages {
            if page.upto.is_some_and(|upto| last > upto) {
                continue;
            }
            if owned_by_deleted_page(&*tx, &hold, page.id, page.slug)? {
                owned = true;
                break;
            }
        }
        if !owned {
            continue;
        }
        delete_hold_indexes(tx, &hold)?;
        tx.delete(&by_id(HOLD, hold.id))?;
        holds += 1;
        for receipt in receipts_of(&*tx, "write_gate_holds", &hold.id.to_string())? {
            delete_receipt(tx, &receipt)?;
            receipts += 1;
        }
    }
    Ok((holds, receipts))
}

impl Store {
    /// `deletePurgedPageHolds(sourceId, slug, pageId)`: deletes the holds a purge of the page owns (`holdOwnedByDeletedPageSql`:
    /// bound to `page_id`, or unbound and reaching the slug with no other page row reachable), with their dedupe keys; the ids
    /// as text in id order. Without a page id only unbound holds are owned.
    pub fn delete_purged_page_holds(
        &self,
        source_id: &str,
        slug: &str,
        page_id: Option<i64>,
    ) -> Result<Vec<String>> {
        no_nul(
            "deletePurgedPageHolds",
            &[("sourceId", source_id), ("slug", slug)],
        )?;
        let page_id = page_id.and_then(|id| u64::try_from(id).ok());
        self.write(|tx| {
            let mut holds: Vec<HoldRecord> = Vec::new();
            for h in source_holds(&*tx, source_id)? {
                if owned_by_deleted_page(&*tx, &h, page_id, slug)? {
                    holds.push(h);
                }
            }
            holds.sort_by_key(|h| h.id);
            for h in &holds {
                delete_hold_indexes(tx, h)?;
                tx.delete(&by_id(HOLD, h.id))?;
            }
            Ok(holds.into_iter().map(|h| h.id.to_string()).collect())
        })
    }

    /// `deletePurgedSlugHolds(sourceId, pages)`: deletes the holds the purged pages own, with their dedupe keys, and the receipts
    /// of the holds deleted. A page with `deletedAt` loses only the holds last seen (the later of created and last seen) up to
    /// it, so a hold that arrived after the soft delete stays; one without loses every hold it owns. A hold bound to another
    /// page is left alone. `{ write_gate_holds, write_gate_receipts }`.
    ///
    /// The store keeps no candidate pages and no recheck notes, so the SQL engines' rules for a hold marked with candidates, and
    /// the note they leave for a hold kept for a surviving page, have no rows here. The deletes are `delete_slug_holds`, which
    /// the page hard deletes also run inside their own transaction.
    pub fn delete_purged_slug_holds(
        &self,
        source_id: &str,
        pages: &[PurgedSlugPage],
    ) -> Result<Value> {
        let op = "deletePurgedSlugHolds";
        no_nul(op, &[("sourceId", source_id)])?;
        let mut purged: Vec<PurgedPage<'_>> = Vec::with_capacity(pages.len());
        for page in pages {
            no_nul(op, &[("slugs", page.slug.as_str())])?;
            let upto = match &page.deleted_at {
                None => None,
                Some(text) => Some(deleted_at_micros(text)?),
            };
            purged.push(PurgedPage {
                slug: page.slug.as_str(),
                id: page.id.and_then(|id| u64::try_from(id).ok()),
                upto,
            });
        }
        if purged.is_empty() {
            return Ok(json!({ "write_gate_holds": 0, "write_gate_receipts": 0 }));
        }
        self.write(|tx| {
            let (holds, receipts) = delete_slug_holds(tx, source_id, &purged)?;
            Ok(json!({ "write_gate_holds": holds, "write_gate_receipts": receipts }))
        })
    }

    /// `deletePurgedPageGateReceipts(pageId, factIds, takeIds, holdIds)`: deletes the receipts that name the page, one of the
    /// facts or takes, or one of the holds (ids as text, matched as text); how many.
    pub fn delete_purged_page_gate_receipts(
        &self,
        page_id: i64,
        fact_ids: &[i64],
        take_ids: &[i64],
        hold_ids: &[String],
    ) -> Result<u64> {
        for id in hold_ids {
            no_nul("deletePurgedPageGateReceipts", &[("holdIds", id)])?;
        }
        let page = page_id.to_string();
        let facts: HashSet<String> = fact_ids.iter().map(i64::to_string).collect();
        let takes: HashSet<String> = take_ids.iter().map(i64::to_string).collect();
        let holds: HashSet<&str> = hold_ids.iter().map(String::as_str).collect();
        self.write(|tx| {
            let doomed: Vec<ReceiptRecord> = all_receipts(&*tx)?
                .into_iter()
                .filter(|r| match r.target_table.as_str() {
                    "pages" => r.target_id == page,
                    "facts" => facts.contains(&r.target_id),
                    "takes" => takes.contains(&r.target_id),
                    "write_gate_holds" => holds.contains(r.target_id.as_str()),
                    _ => false,
                })
                .collect();
            for r in &doomed {
                delete_receipt(tx, r)?;
            }
            Ok(doomed.len() as u64)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::deleted_at_micros;
    use crate::env::parse_iso;

    #[test]
    fn deleted_at_reads_the_forms_postgres_text_and_callers_give() {
        let us = parse_iso("2026-11-18T02:37:05.123456Z").unwrap();
        for text in [
            "2026-11-18T02:37:05.123456Z",
            "2026-11-18T02:37:05.123456+00:00",
            "2026-11-18 02:37:05.123456+00",
            "2026-11-18 08:07:05.123456+05:30",
            "2026-11-17 18:37:05.123456-08",
            "2026-11-17 18:37:05.123456-0800",
        ] {
            assert_eq!(deleted_at_micros(text).unwrap(), us, "{text}");
        }
        // Microseconds are kept: one microsecond later is a different instant.
        assert_eq!(
            deleted_at_micros("2026-11-18 02:37:05.123457+00").unwrap(),
            us + 1
        );
        // Postgres takes an offset up to +/-15:59 and refuses one beyond it ("time zone displacement out of range").
        assert!(deleted_at_micros("2026-11-18 02:37:05+15:59").is_ok());
        for bad in [
            "",
            "not a time",
            "2026-11-18",
            "2026-02-30 00:00:00+00",
            "2026-11-18 02:37:05+16",
            "2026-11-18 02:37:05-16",
            "2026-11-18 02:37:05+05:60",
        ] {
            let err = deleted_at_micros(bad).unwrap_err();
            assert_eq!(err.code, crate::error::INVALID_ARGUMENT, "{bad}");
            assert!(
                err.message
                    .contains("invalid input syntax for type timestamp with time zone")
            );
        }
    }
}
