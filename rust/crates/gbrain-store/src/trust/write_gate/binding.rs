//! Which page a hold is held for, shared by everything that reads or sweeps holds by page: the SQL engines'
//! `holdAppliesToPageSql`, `holdOwnedByDeletedPageSql` and `holdReachCte` (src/core/write-gate-binding.ts), and the
//! page-insert half that binds the holds waiting for a new page (`HOLD_BIND_CTE`, src/core/engine-sql/hold-binding.ts).
//!
//! A bound hold applies to its page and to no other, whatever either is called. An unbound hold applies to the page at its
//! slug and to a page its slug leads to through the source's slug aliases (alias to canonical) and rename record (old to
//! new, chains followed). The store has no candidate-marked holds, so that part of the SQL rules has no rows here.

use super::{HOLD_DEDUPE, HoldRecord, by_id, read_id, tagged};
use crate::error::{Result, StoreError};
use crate::kv::{KvRead, KvWrite, scan_prefix};
use crate::pages::{PageRecord, read_page};
use crate::{get_json, keys, put_json};
use std::collections::BTreeSet;

/// `holdReachCte`: the slugs a hold's slug leads to through the source's slug aliases (alias to canonical) and rename
/// record (old to new), the hold's own slug included; a cycle ends.
pub(crate) fn hold_reach(
    read: &dyn KvRead,
    source_id: &str,
    start: &str,
) -> Result<BTreeSet<String>> {
    let mut seen: BTreeSet<String> = BTreeSet::new();
    let mut queue = vec![start.to_string()];
    while let Some(slug) = queue.pop() {
        if !seen.insert(slug.clone()) {
            continue;
        }
        if let Some(alias) = crate::aliases::read_slug_alias(read, source_id, &slug)? {
            queue.push(alias.canonical_slug);
        }
        queue.extend(crate::aliases::renamed_to(read, source_id, &slug)?);
    }
    Ok(seen)
}

/// `holdAppliesToPageSql`: the hold is held for the page `page_id` (None when no page holds `slug`) at `slug`.
pub(crate) fn applies_to_page(
    read: &dyn KvRead,
    source_id: &str,
    hold_page: Option<u64>,
    hold_slug: &str,
    page_id: Option<u64>,
    slug: &str,
) -> Result<bool> {
    if hold_page.is_some() {
        return Ok(page_id.is_some() && hold_page == page_id);
    }
    Ok(hold_slug == slug || hold_reach(read, source_id, hold_slug)?.contains(slug))
}

/// `holdOwnedByDeletedPageSql`: a purge of the page `page_id` (None when the caller has no id) at `slug` deletes the hold
/// outright: it is bound to that page, or it is unbound and its slug is the purged slug or leads to it while no other page
/// row (live or soft-deleted) is reachable from that slug. A hold bound to another page is never owned.
pub(crate) fn owned_by_deleted_page(
    read: &dyn KvRead,
    hold: &HoldRecord,
    page_id: Option<u64>,
    slug: &str,
) -> Result<bool> {
    if hold.page_id.is_some() {
        return Ok(page_id.is_some() && hold.page_id == page_id);
    }
    let reach = hold_reach(read, &hold.source_id, &hold.slug)?;
    if !reach.contains(slug) {
        return Ok(false);
    }
    for s in &reach {
        if let Some(q) = read_page(read, &hold.source_id, s)?
            && Some(q.id) != page_id
        {
            return Ok(false);
        }
    }
    Ok(true)
}

/// The holds of `source_id`, read through the dedupe index (a bound hold's entry is listed once).
pub(crate) fn source_holds(read: &dyn KvRead, source_id: &str) -> Result<Vec<HoldRecord>> {
    let mut prefix = tagged(HOLD_DEDUPE, &[source_id]);
    prefix.push(0);
    let mut ids: BTreeSet<u64> = BTreeSet::new();
    let mut failure = None;
    scan_prefix(read, &prefix, false, &mut |_, v| {
        match keys::be8(v) {
            Some(id) => {
                ids.insert(id);
            }
            None => {
                failure = Some(StoreError::new(
                    crate::error::STORE_CORRUPT,
                    "bad write gate index entry",
                ));
            }
        }
        failure.is_none()
    })?;
    if let Some(e) = failure {
        return Err(e);
    }
    let mut out = Vec::with_capacity(ids.len());
    for id in ids {
        let hold = get_json::<HoldRecord>(read, &by_id(super::HOLD, id))?.ok_or_else(|| {
            StoreError::new(
                crate::error::STORE_CORRUPT,
                "write gate hold index without its row",
            )
        })?;
        out.push(hold);
    }
    Ok(out)
}

/// `HOLD_BIND_CTE`: the page `page` was just created (not an upsert that revived a row); binds the holds that were waiting
/// for it. A hold is bound when it is unbound, sits at the page's slug in the page's source and was created no later than
/// the page, unless its slug leads (through the rename record) to another page that exists: that hold's page was renamed
/// away and this page only reused the name, so it stays unbound and keeps matching by slug and through the record.
pub(crate) fn bind_waiting_holds(tx: &mut dyn KvWrite, page: &PageRecord) -> Result<()> {
    let mut prefix = tagged(HOLD_DEDUPE, &[&page.source_id, &page.slug]);
    prefix.push(0);
    let mut ids = Vec::new();
    let mut failure = None;
    scan_prefix(&*tx, &prefix, false, &mut |_, v| {
        match keys::be8(v) {
            Some(id) => ids.push(id),
            None => {
                failure = Some(StoreError::new(
                    crate::error::STORE_CORRUPT,
                    "bad write gate index entry",
                ));
            }
        }
        failure.is_none()
    })?;
    if let Some(e) = failure {
        return Err(e);
    }
    let page_text = page.id.to_string();
    for id in ids {
        let key = by_id(super::HOLD, id);
        let Some(mut hold) = get_json::<HoldRecord>(&*tx, &key)? else {
            continue;
        };
        if hold.page_id.is_some()
            || hold.source_id != page.source_id
            || hold.slug != page.slug
            || hold.created_at_us > page.created_at_us
        {
            continue;
        }
        let mut renamed_away = false;
        for s in hold_reach(&*tx, &hold.source_id, &hold.slug)? {
            if s != hold.slug
                && read_page(&*tx, &hold.source_id, &s)?.is_some_and(|q| q.id != page.id)
            {
                renamed_away = true;
                break;
            }
        }
        if renamed_away {
            continue;
        }
        let bound_key = tagged(
            super::HOLD_PAGE,
            &[
                &hold.source_id,
                &page_text,
                &hold.fingerprint,
                &hold.detector_version.to_string(),
            ],
        );
        if read_id(&*tx, &bound_key)?.is_some() {
            continue;
        }
        super::delete_hold_indexes(tx, &hold)?;
        hold.page_id = Some(page.id);
        put_json(tx, &key, &hold)?;
        for index in hold.index_keys() {
            tx.put(&index, &id.to_be_bytes())?;
        }
    }
    Ok(())
}
