//! `listEntityDatedFacts` (engine-sql/facts-recall.ts): the readable dated facts of one entity's keys, which a dated history
//! question reads (search/fact-relevance.ts `readEntityDatedFacts`, called by search/slot-history.ts `readSlotHistory`).
//!
//! Two branches, each the newest `limit` rows of one source under the pool's read policy (`Pool::admits`, as every pool read
//! does; the ended branch reads expired rows too), an active `dim_status`, a known `valid_from` and the entity keys:
//!
//! - the active branch: the rows the pool admits as active;
//! - the ended branch: the rows `ENDED_FACT_SQL` (engine-sql/facts-trust.ts) admits, minus the retired conversation slot rows.
//!   A row has ended when a successor superseded it, or its `valid_until` has passed while it is unexpired. It does not show when
//!   the withdrawal ledger covers its claim (the current, v2 or v1 fingerprint, at its visibility, under a subject the
//!   withdrawal reaches: `generations::covers_fact`), when the page it is filed on is gone (a row that names no page, or a
//!   slot row that is not a conversation row, is not judged), or, for a page-extraction row filed on no page, when the page
//!   named by its context head is gone. A conversation slot row that is expired or superseded is retired and never shows.
//!
//! `dimensions` (when set) keeps the unslotted rows and the rows whose dimension, or its text before the first `:`, is one of
//! them. With `windows` the order is the SQL's: each row gets a tier (2 inside a window, 1 still open when a window starts, else 0;
//! the best over the windows) and the first window it belongs to; the rows of each window rank by tier, newest first, and the cut
//! takes every window's best rank first, the rows of no window after them, by tier then newest. Without windows the order is
//! `valid_from` then `id`, newest first.

use super::generations::covers_fact;
use super::recall::plain_row;
use super::repair::{PAGE_EXTRACTION_SOURCES, context_head};
use super::trust::{Pool, PoolArgs};
use super::{FactRecord, OwnerOnlyCache, count_arg, source_rows, time_arg};
use crate::Store;
use crate::error::Result;
use crate::kv::KvRead;
use crate::links::no_nul;
use crate::pages::read_page;
use crate::trust::withdrawals::withdrawals_of_with_v2;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;

/// One window of a point-in-time question: its first instant and the first instant after its last day, as ISO text.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct DatedWindow {
    pub start: String,
    pub end: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct EntityDatedArgs {
    /// The pool as the active branch reads it; the ended branch reads the same pool with expired rows included.
    pub pool: PoolArgs,
    pub source_id: String,
    pub slugs: Vec<String>,
    /// Empty keeps every dimension.
    pub dimensions: Vec<String>,
    /// Empty ranks by recency alone.
    pub windows: Vec<DatedWindow>,
    pub limit: f64,
}

/// A window as instants in microseconds since the Unix epoch.
struct Bounds {
    start: i64,
    end: i64,
}

/// A row with its tier and first window (see [`tier_and_window`]).
type Keyed = (u8, usize, FactRecord);

/// `COALESCE(f.dim_status, 'active') = 'active' AND f.entity_slug = ANY(slugs) AND f.valid_from IS NOT NULL` and the dimension
/// filter: the clauses both branches share.
fn shared_clauses(row: &FactRecord, a: &EntityDatedArgs) -> bool {
    row.dim_status.as_deref().unwrap_or("active") == "active"
        && row
            .entity_slug
            .as_deref()
            .is_some_and(|e| a.slugs.iter().any(|s| s == e))
        && row.valid_from().is_some()
        && (a.dimensions.is_empty()
            || row.dimension.as_deref().is_none_or(|d| {
                let base = d.split(':').next().unwrap_or("");
                a.dimensions.iter().any(|x| x == d || x == base)
            }))
}

/// Whether the withdrawal ledger covers the row's claim (`fact_withdrawals` of its source and visibility under the current, v2
/// or v1 fingerprint, with a subject `withdrawalCoversFactSql` reaches).
fn withdrawn(read: &dyn KvRead, row: &FactRecord) -> Result<bool> {
    for (subject, _) in withdrawals_of_with_v2(read, &row.source_id, &row.visibility, &row.fact)? {
        if covers_fact(read, row, &subject)? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// `ENDED_FACT_SQL`, plus the retired conversation slot rows the ended branch leaves out.
fn ended(read: &dyn KvRead, row: &FactRecord, now: i64) -> Result<bool> {
    let closed = row.superseded_by.is_some()
        || (row.expired_at_us.is_none() && row.valid_until_us.is_some_and(|until| until <= now));
    if !closed {
        return Ok(false);
    }
    // A conversation slot row that is expired or superseded is retired.
    if row.dimension.is_some()
        && row.conversation_slot()
        && (row.expired_at_us.is_some() || row.superseded_by.is_some())
    {
        return Ok(false);
    }
    if withdrawn(read, row)? {
        return Ok(false);
    }
    // Filed on a page: that page row must still exist (a soft-deleted one counts), unless the row is a slot row of another source.
    if let Some(slug) = row.source_markdown_slug.as_deref()
        && !(row.dimension.is_some() && !row.conversation_slot())
        && read_page(read, &row.source_id, slug)?.is_none()
    {
        return Ok(false);
    }
    // A page-extraction row filed on no page: the page its context head names must still exist.
    if row.source_markdown_slug.is_none() && PAGE_EXTRACTION_SOURCES.contains(&row.source.as_str())
    {
        let Some(head) = row.context.as_deref().map(context_head) else {
            return Ok(false);
        };
        if read_page(read, &row.source_id, head)?.is_none() {
            return Ok(false);
        }
    }
    Ok(true)
}

/// A row's tier and first window (1-based; 0 when it belongs to none), as the windowed SQL computes them.
fn tier_and_window(row: &FactRecord, windows: &[Bounds]) -> (u8, usize) {
    let from = row.valid_from_us;
    let inside = |w: &Bounds| from >= w.start && from < w.end;
    let open_at_start =
        |w: &Bounds| from < w.start && row.valid_until_us.is_none_or(|until| until > w.start);
    let tier = windows
        .iter()
        .map(|w| {
            if inside(w) {
                2
            } else if open_at_start(w) {
                1
            } else {
                0
            }
        })
        .max()
        .unwrap_or(0);
    let index = windows
        .iter()
        .position(inside)
        .or_else(|| windows.iter().position(open_at_start))
        .map_or(0, |i| i + 1);
    (tier, index)
}

/// `_wtier DESC, valid_from DESC, id DESC`.
fn newest(a: &Keyed, b: &Keyed) -> std::cmp::Ordering {
    b.0.cmp(&a.0)
        .then(b.2.valid_from_us.cmp(&a.2.valid_from_us))
        .then(b.2.id.cmp(&a.2.id))
}

/// The branch's rows in the SQL's order, cut at `limit`.
fn ordered(rows: Vec<FactRecord>, windows: &[Bounds], limit: usize) -> Vec<FactRecord> {
    if windows.is_empty() {
        let mut rows = rows;
        // `ORDER BY f.valid_from DESC, f.id DESC`
        rows.sort_by(|a, b| b.valid_from_us.cmp(&a.valid_from_us).then(b.id.cmp(&a.id)));
        rows.truncate(limit);
        return rows;
    }
    let mut keyed: Vec<Keyed> = rows
        .into_iter()
        .map(|row| {
            let (tier, index) = tier_and_window(&row, windows);
            (tier, index, row)
        })
        .collect();
    // `ROW_NUMBER() OVER (PARTITION BY _widx ORDER BY _wtier DESC, valid_from DESC, id DESC)`
    keyed.sort_by(newest);
    let mut counts: BTreeMap<usize, usize> = BTreeMap::new();
    let ranks: Vec<usize> = keyed
        .iter()
        .map(|(_, index, _)| {
            let n = counts.entry(*index).or_insert(0);
            *n += 1;
            *n
        })
        .collect();
    let mut order: Vec<usize> = (0..keyed.len()).collect();
    // `ORDER BY (_wtier > 0) DESC, CASE WHEN _wtier > 0 THEN _wrank ELSE 0 END ASC, _wtier DESC, valid_from DESC, id DESC`
    order.sort_by(|&x, &y| {
        let (a, b) = (&keyed[x], &keyed[y]);
        let (ra, rb) = (
            if a.0 > 0 { ranks[x] } else { 0 },
            if b.0 > 0 { ranks[y] } else { 0 },
        );
        (b.0 > 0)
            .cmp(&(a.0 > 0))
            .then(ra.cmp(&rb))
            .then(newest(a, b))
    });
    order
        .into_iter()
        .take(limit)
        .map(|i| keyed[i].2.clone())
        .collect()
}

impl Store {
    /// `listEntityDatedFacts`: `{ active, ended }`, each branch's rows as the pool's columns, in the SQL's order.
    pub fn list_entity_dated_facts(&self, a: &EntityDatedArgs) -> Result<Value> {
        const OP: &str = "listEntityDatedFacts";
        let mut texts = vec![("sourceId", a.source_id.as_str())];
        texts.extend(a.slugs.iter().map(|s| ("slugs", s.as_str())));
        texts.extend(a.dimensions.iter().map(|d| ("dimensions", d.as_str())));
        no_nul(OP, &texts)?;
        let limit = count_arg(OP, "limit", a.limit)?;
        let mut windows = Vec::with_capacity(a.windows.len());
        for w in &a.windows {
            windows.push(Bounds {
                start: time_arg(OP, "windows.start", &w.start)?,
                end: time_arg(OP, "windows.end", &w.end)?,
            });
        }
        let now = self.env.now_micros();
        let read = self.read()?;
        let active_pool = Pool::new(OP, &a.pool, now)?;
        let ended_args = PoolArgs {
            include_expired: true,
            ..a.pool.clone()
        };
        let ended_pool = Pool::new(OP, &ended_args, now)?;
        let mut owner_only = OwnerOnlyCache::default();
        let (mut active, mut closed) = (Vec::new(), Vec::new());
        for row in source_rows(&*read, &a.source_id)? {
            if !shared_clauses(&row, a) {
                continue;
            }
            if active_pool.admits(&*read, &row, &mut owner_only)? {
                active.push(row.clone());
            }
            if ended_pool.admits(&*read, &row, &mut owner_only)? && ended(&*read, &row, now)? {
                closed.push(row);
            }
        }
        let rows = |list: Vec<FactRecord>| -> Vec<Value> {
            ordered(list, &windows, limit)
                .iter()
                .map(plain_row)
                .collect()
        };
        Ok(json!({ "active": rows(active), "ended": rows(closed) }))
    }
}
