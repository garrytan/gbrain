//! The two history arms of `listFactsForRelevance` (src/core/engine-sql/facts-trust.ts): `entity_ended`, one entity's
//! ended facts, and `entity_dated` (`listEntityDatedRows`), one source's dated facts across an entity's keys. Both read
//! the ended-fact predicate `endedFactSql()`, which is, clause by clause:
//!
//! - superseded by a successor, or unexpired with a `valid_until` at or before now;
//! - no withdrawal of the same source and visibility, with the claim's fingerprint (or its v1 fingerprint; the v2
//!   fingerprint function is NULL where the store's reads are compared), covers the row (`withdrawalCoversFactSql`:
//!   a member-page row only its page's withdrawals, any other row `withdrawalReachedFactSql`);
//! - a row filed on a page is an ontology observation (a slotted row not from the conversation extractor) or its page
//!   row is still there (deleted or not: the `EXISTS` reads no `deleted_at`);
//! - a row filed on no page and written by a page-extraction source keeps the page its context head names.

use super::purge::withdrawal_covers;
use super::repair::{PAGE_EXTRACTION_SOURCES, context_head};
use super::trust::{EntityRef, Pool, PoolArgs, VectorArg, pool_row, similarity};
use super::{DAY_US, FactRecord, OwnerOnlyCache, entity_rows, invalid};
use crate::error::Result;
use crate::kv::KvRead;
use crate::links::no_nul;
use crate::pages::read_page;
use crate::trust::withdrawals::withdrawals_of;
use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeSet;

const OP: &str = "listFactsForRelevance";
const MEMBER_PAGE_PREFIX: &str = "memory/members/";

/// One inclusive day range of the `entity_dated` arm: `YYYY-MM-DD` days.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct DayWindow {
    pub start: String,
    pub end: String,
}

/// The `entity_dated` arm's keys, slot dimensions and target windows (`FactRelevanceQuery.dated`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct DatedArg {
    pub slugs: Vec<String>,
    pub allowed_dimensions: Option<Vec<String>>,
    pub target_windows: Option<Vec<DayWindow>>,
}

/// `endedFactSql()` over one row, the clock read once.
pub(super) fn ended_fact(read: &dyn KvRead, row: &FactRecord, now: i64) -> Result<bool> {
    let ended = row.superseded_by.is_some()
        || (row.expired_at_us.is_none() && row.valid_until_us.is_some_and(|until| until <= now));
    if !ended {
        return Ok(false);
    }
    let member = row
        .source_markdown_slug
        .as_deref()
        .filter(|slug| slug.starts_with(MEMBER_PAGE_PREFIX));
    for (subject, _) in withdrawals_of(read, &row.source_id, &row.visibility, &row.fact)? {
        let covers = match member {
            Some(slug) => subject == slug,
            None => withdrawal_covers(read, row, &subject)?,
        };
        if covers {
            return Ok(false);
        }
    }
    if let Some(slug) = &row.source_markdown_slug {
        let observation = row.dimension.is_some() && !row.conversation_slot();
        if !observation && read_page(read, &row.source_id, slug)?.is_none() {
            return Ok(false);
        }
    } else if PAGE_EXTRACTION_SOURCES.contains(&row.source.as_str()) {
        let Some(head) = row.context.as_deref().map(context_head) else {
            return Ok(false);
        };
        if read_page(read, &row.source_id, head)?.is_none() {
            return Ok(false);
        }
    }
    Ok(true)
}

/// The `entity_ended` arm: the named entity's ended facts under the pool's read policy and filters (expired rows
/// included), newest first (a future-dated or undated row as of its `created_at`), then `id` descending.
pub(super) fn entity_ended_rows(
    read: &dyn KvRead,
    pool: &PoolArgs,
    entity: &EntityRef,
    target: &Option<(Vec<f32>, &VectorArg)>,
    limit: usize,
    now: i64,
) -> Result<Vec<Value>> {
    let args = PoolArgs {
        include_expired: true,
        ..pool.clone()
    };
    let pool = Pool::new(OP, &args, now)?;
    let mut owner_only = OwnerOnlyCache::default();
    let mut rows = Vec::new();
    for row in entity_rows(read, &entity.source_id, &entity.slug)? {
        if pool.admits(read, &row, &mut owner_only)? && ended_fact(read, &row, now)? {
            rows.push(row);
        }
    }
    rows.sort_by(|a, b| {
        super::ranked_time(b, now)
            .cmp(&super::ranked_time(a, now))
            .then(b.id.cmp(&a.id))
    });
    Ok(rows
        .iter()
        .take(limit)
        .map(|row| pool_row(row, similarity(row, target)))
        .collect())
}

/// A window bound: `'<day>T00:00:00Z'::timestamptz`.
fn window_day(what: &str, day: &str) -> Result<i64> {
    let b = day.as_bytes();
    let shaped = b.len() == 10 && b[4] == b'-' && b[7] == b'-';
    shaped
        .then(|| crate::env::parse_iso(&format!("{day}T00:00:00Z")))
        .flatten()
        .ok_or_else(|| invalid(format!("{OP}: {what} is not a day: \"{day}\"")))
}

/// A row's window tier and index: 2 and the first window that holds its `valid_from`, else 1 and the first window
/// it spans (it started before the window and had not ended at its start), else 0 and 0.
fn window_rank(row: &FactRecord, from: i64, windows: &[(i64, i64)]) -> (u8, usize) {
    let holds = windows.iter().position(|&(s, e)| from >= s && from < e);
    if let Some(i) = holds {
        return (2, i + 1);
    }
    let spans = windows
        .iter()
        .position(|&(s, _)| from < s && row.valid_until_us.is_none_or(|until| until > s));
    spans.map_or((0, 0), |i| (1, i + 1))
}

/// The `entity_dated` arm (`listEntityDatedRows`): the active rows, then the ended rows that are not retired
/// conversation slots, of `dated.slugs` in the entity's source, at most `limit` per branch. Each branch reads the
/// pool's read policy alone (no filters), keeps dated rows of an active dimension status (a slotted row only of an
/// allowed dimension, when any is named), and comes back without `similarity`.
pub(super) fn entity_dated_rows(
    read: &dyn KvRead,
    pool: &PoolArgs,
    entity: &EntityRef,
    dated: &DatedArg,
    limit: usize,
    now: i64,
) -> Result<Vec<Value>> {
    let mut texts: Vec<(&str, &str)> = dated.slugs.iter().map(|s| ("slugs", s.as_str())).collect();
    for dimension in dated.allowed_dimensions.iter().flatten() {
        texts.push(("allowedDimensions", dimension.as_str()));
    }
    no_nul(OP, &texts)?;
    let dims: Option<BTreeSet<&str>> = dated
        .allowed_dimensions
        .as_ref()
        .filter(|d| !d.is_empty())
        .map(|d| d.iter().map(String::as_str).collect());
    let windows = dated_windows(Some(dated))?;
    let scope = dated_scope(pool);
    let slugs: BTreeSet<&str> = dated.slugs.iter().map(String::as_str).collect();
    let mut keyed = Vec::new();
    for slug in &slugs {
        keyed.extend(entity_rows(read, &entity.source_id, slug)?);
    }
    let eligible = |row: &FactRecord, _ended: bool| {
        Ok(row.dim_status.as_deref().unwrap_or("active") == "active"
            && row.valid_from().is_some()
            && dims.as_ref().is_none_or(|d| {
                row.dimension.as_deref().is_none_or(|dimension| {
                    // A scoped dimension (`base:scope`) counts as its base slot.
                    d.contains(dimension)
                        || dimension
                            .split(':')
                            .next()
                            .is_some_and(|base| d.contains(base))
                })
            }))
    };
    dated_branches(read, &scope, &keyed, &windows, limit, now, &eligible)
}

/// A dated arm's target windows as `[start, end + 1 day)` bounds.
pub(super) fn dated_windows(dated: Option<&DatedArg>) -> Result<Vec<(i64, i64)>> {
    let mut windows = Vec::new();
    for w in dated
        .and_then(|d| d.target_windows.as_ref())
        .into_iter()
        .flatten()
    {
        windows.push((
            window_day("targetWindows.start", &w.start)?,
            window_day("targetWindows.end", &w.end)? + DAY_US,
        ));
    }
    Ok(windows)
}

/// A dated arm's pool: the read policy alone, no filters.
pub(super) fn dated_scope(pool: &PoolArgs) -> PoolArgs {
    PoolArgs {
        entities: None,
        session_id: None,
        since: None,
        include_undated: false,
        grep: None,
        include_expired: false,
        ..pool.clone()
    }
}

/// The two branches of a dated history arm (`datedBranches`): the active rows, then the ended rows that are not retired
/// conversation slots, among `candidates` that `eligible` keeps (told which branch reads), at most `limit` per branch,
/// each without `similarity` and tagged `is_ended` by its branch.
pub(super) fn dated_branches(
    read: &dyn KvRead,
    scope: &PoolArgs,
    candidates: &[FactRecord],
    windows: &[(i64, i64)],
    limit: usize,
    now: i64,
    eligible: &dyn Fn(&FactRecord, bool) -> Result<bool>,
) -> Result<Vec<Value>> {
    let mut out = Vec::new();
    for ended in [false, true] {
        let args = PoolArgs {
            include_expired: ended,
            ..scope.clone()
        };
        let pool = Pool::new(OP, &args, now)?;
        let mut owner_only = OwnerOnlyCache::default();
        let mut rows = Vec::new();
        for row in candidates {
            if !eligible(row, ended)? || !pool.admits(read, row, &mut owner_only)? {
                continue;
            }
            if ended
                && (!ended_fact(read, row, now)?
                    || (row.dimension.is_some()
                        && row.conversation_slot()
                        && (row.expired_at_us.is_some() || row.superseded_by.is_some())))
            {
                continue;
            }
            rows.push(row);
        }
        rank_branch(&mut rows, windows);
        out.extend(rows.iter().take(limit).map(|row| {
            let mut value = pool_row(row, Value::Null);
            if let Some(map) = value.as_object_mut() {
                map.remove("similarity");
                map.insert("is_ended".into(), Value::Bool(ended));
            }
            value
        }));
    }
    Ok(out)
}

/// One branch's order: newest `valid_from` first, then `id` descending; with windows, the rows a window holds or
/// spans first, round-robin by window (`ROW_NUMBER() OVER (PARTITION BY _widx ...)`), then the rest.
fn rank_branch(rows: &mut Vec<&FactRecord>, windows: &[(i64, i64)]) {
    let newest = |a: &FactRecord, b: &FactRecord| {
        b.valid_from_us.cmp(&a.valid_from_us).then(b.id.cmp(&a.id))
    };
    if windows.is_empty() {
        rows.sort_by(|a, b| newest(a, b));
        return;
    }
    let mut ranked: Vec<(u8, usize, usize, &FactRecord)> = rows
        .iter()
        .map(|row| {
            let (tier, idx) = window_rank(row, row.valid_from_us, windows);
            (tier, idx, 0, *row)
        })
        .collect();
    // `_wrank`: the row number within its window index, by tier, then newest first.
    ranked.sort_by(|a, b| a.1.cmp(&b.1).then(b.0.cmp(&a.0)).then(newest(a.3, b.3)));
    let mut previous = None;
    let mut n = 0;
    for entry in &mut ranked {
        if previous != Some(entry.1) {
            previous = Some(entry.1);
            n = 0;
        }
        n += 1;
        entry.2 = n;
    }
    ranked.sort_by(|a, b| {
        let (ha, hb) = (a.0 > 0, b.0 > 0);
        let rank = |hit: bool, r: usize| if hit { r } else { 0 };
        hb.cmp(&ha)
            .then(rank(ha, a.2).cmp(&rank(hb, b.2)))
            .then(b.0.cmp(&a.0))
            .then(newest(a.3, b.3))
    });
    *rows = ranked.into_iter().map(|(_, _, _, row)| row).collect();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dated(id: u64, from: i64, until: Option<i64>) -> FactRecord {
        FactRecord {
            id,
            valid_from_us: from,
            valid_until_us: until,
            ..FactRecord::default()
        }
    }

    #[test]
    fn a_window_holds_or_spans_a_row_and_the_first_window_wins() {
        let day = |n: i64| n * DAY_US;
        let windows = [(day(10), day(12)), (day(5), day(8))];
        assert_eq!(
            window_rank(&dated(1, day(11), None), day(11), &windows),
            (2, 1)
        );
        assert_eq!(
            window_rank(&dated(2, day(6), None), day(6), &windows),
            (2, 2)
        );
        // Started before both windows and still open: spans the first.
        assert_eq!(
            window_rank(&dated(3, day(1), None), day(1), &windows),
            (1, 1)
        );
        // Ended before the first window's start but after the second's: spans the second.
        assert_eq!(
            window_rank(&dated(4, day(1), Some(day(7))), day(1), &windows),
            (1, 2)
        );
        assert_eq!(
            window_rank(&dated(5, day(1), Some(day(5))), day(1), &windows),
            (0, 0)
        );
        assert_eq!(
            window_rank(&dated(6, day(20), None), day(20), &windows),
            (0, 0)
        );
    }

    #[test]
    fn windows_rank_round_robin_then_the_rest_newest_first() {
        let day = |n: i64| n * DAY_US;
        let rows = [
            dated(1, day(11), None),
            dated(2, day(10), None),
            dated(3, day(6), None),
            dated(4, day(5), None),
            dated(5, day(30), None),
            dated(6, day(1), Some(day(2))),
        ];
        let mut refs: Vec<&FactRecord> = rows.iter().collect();
        rank_branch(&mut refs, &[(day(10), day(12)), (day(5), day(8))]);
        let ids: Vec<u64> = refs.iter().map(|r| r.id).collect();
        assert_eq!(ids, [1, 3, 2, 4, 5, 6]);
        let mut plain: Vec<&FactRecord> = rows.iter().collect();
        rank_branch(&mut plain, &[]);
        assert_eq!(
            plain.iter().map(|r| r.id).collect::<Vec<_>>(),
            [5, 1, 2, 3, 4, 6]
        );
    }
}
