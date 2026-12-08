//! `listEntityDatedFacts` and `listMentionedEntityDatedFacts` (engine-sql/facts-recall.ts): the readable dated facts a dated
//! history question reads, of one entity's keys (search/fact-relevance.ts `readEntityDatedFacts`) and of the facts of other
//! entities that mention it (`readMentionedEntityDatedFacts`), both called by search/slot-history.ts `readSlotHistory`.
//!
//! Two branches, each the newest `limit` rows of one source under the pool's read policy (`Pool::admits`, as every pool read
//! does; the ended branch reads expired rows too), an active `dim_status`, a known `valid_from` and the read's own clause:
//!
//! - the active branch: the rows the pool admits as active;
//! - the ended branch: the rows `ENDED_FACT_SQL` (engine-sql/facts-trust.ts) admits, minus the retired conversation slot rows.
//!   A row has ended when a successor superseded it, or its `valid_until` has passed while it is unexpired. It does not show when
//!   the withdrawal ledger covers its claim (the current, v2 or v1 fingerprint, at its visibility, under a subject the
//!   withdrawal reaches: `generations::covers_fact`), when the page it is filed on is gone (a row that names no page, or a
//!   slot row that is not a conversation row, is not judged), or, for a page-extraction row filed on no page, when the page
//!   named by its context head is gone. A conversation slot row that is expired or superseded is retired and never shows.
//!
//! The entity read's own clause is the entity keys (`slugs`) and `dimensions` (when set): the unslotted rows and the rows whose
//! dimension, or its text before the first `:`, is one of them. The mention read's is a row stored under none of `excludeSlugs`
//! (or under no entity) whose text matches a phrase. The caller sends each phrase with its `ILIKE` pattern (the phrase's words,
//! in order, with anything between them), which both branches match case folded; the active branch also needs the phrase's
//! full-text match under `ftsConfig` (the fact and its slug with `-` as a space; a phrase that stems to nothing passes it). A row
//! that matches any phrase counts.
//!
//! With `windows` the order is the SQL's: each row gets a tier (2 inside a window, 1 still open when a window starts, else 0;
//! the best over the windows) and the first window it belongs to; the rows of each window rank by tier, newest first, and the cut
//! takes every window's best rank first, the rows of no window after them, by tier then newest. Without windows the order is
//! `valid_from` then `id`, newest first. Each row is the pool's columns (no `similarity`) and the slot `value`.

use super::generations::covers_fact;
use super::recall::plain_row;
use super::repair::{PAGE_EXTRACTION_SOURCES, context_head};
use super::trust::{Pool, PoolArgs};
use super::{FactRecord, OwnerOnlyCache, count_arg, like, source_rows, time_arg};
use crate::Store;
use crate::error::Result;
use crate::keyword::{FtsConfig, TsQuery, plainto_tsquery_in, to_tsvector_in, ts_matches};
use crate::kv::KvRead;
use crate::links::no_nul;
use crate::pages::read_page;
use crate::trust::fingerprint::WithdrawalMatcher;
use crate::trust::withdrawals::withdrawals_of_with_matcher;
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

/// A mention phrase and the `ILIKE` pattern the caller built from it.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct MentionPhrase {
    pub text: String,
    pub pattern: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct MentionedDatedArgs {
    /// The pool as the active branch reads it; the ended branch reads the same pool with expired rows included.
    pub pool: PoolArgs,
    pub source_id: String,
    pub exclude_slugs: Vec<String>,
    pub phrases: Vec<MentionPhrase>,
    /// `english` or `german`; absent means `english`.
    pub fts_config: Option<String>,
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

/// Which of the two reads a row is being judged for.
#[derive(Clone, Copy, PartialEq)]
enum Branch {
    Active,
    Ended,
}

/// Whether the withdrawal ledger covers the row's claim under `matcher`'s validated fold, with a subject `withdrawalCoversFactSql` reaches.
fn withdrawn(read: &dyn KvRead, matcher: &WithdrawalMatcher, row: &FactRecord) -> Result<bool> {
    for (subject, _) in
        withdrawals_of_with_matcher(read, matcher, &row.source_id, &row.visibility, &row.fact)?
    {
        if covers_fact(read, row, &subject)? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// `ENDED_FACT_SQL`, plus the retired conversation slot rows the ended branch leaves out.
fn ended(
    read: &dyn KvRead,
    matcher: &WithdrawalMatcher,
    row: &FactRecord,
    now: i64,
) -> Result<bool> {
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
    if withdrawn(read, matcher, row)? {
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

/// A dated read's row: the pool's columns and the slot `value`.
fn dated_row(row: &FactRecord) -> Value {
    let mut value = plain_row(row);
    if let Value::Object(map) = &mut value {
        map.insert("value".into(), json!(row.value));
    }
    value
}

/// The window arguments as bounds; a bad time refuses.
fn bounds_of(op: &str, windows: &[DatedWindow]) -> Result<Vec<Bounds>> {
    windows
        .iter()
        .map(|w| {
            Ok(Bounds {
                start: time_arg(op, "windows.start", &w.start)?,
                end: time_arg(op, "windows.end", &w.end)?,
            })
        })
        .collect()
}

/// A mention phrase ready to match: its `ILIKE` pattern, and its full-text query for the active branch.
struct Phrase {
    pattern: String,
    query: TsQuery,
}

impl Store {
    /// The two branches both reads share: the source's rows with an active `dim_status`, a known `valid_from` and `own`'s clause,
    /// the pool's admitted rows as active and its ended rows as ended, each branch in the SQL's order, cut at `limit`.
    fn dated_branches(
        &self,
        op: &str,
        pool: &PoolArgs,
        source_id: &str,
        windows: &[Bounds],
        limit: usize,
        own: &dyn Fn(&FactRecord, Branch) -> Result<bool>,
    ) -> Result<Value> {
        let now = self.env.now_micros();
        let read = self.read()?;
        let matcher = WithdrawalMatcher::load(&*read)?;
        let active_pool = Pool::new(op, pool, now)?;
        let ended_args = PoolArgs {
            include_expired: true,
            ..pool.clone()
        };
        let ended_pool = Pool::new(op, &ended_args, now)?;
        let mut owner_only = OwnerOnlyCache::default();
        let (mut active, mut closed) = (Vec::new(), Vec::new());
        for row in source_rows(&*read, source_id)? {
            if row.dim_status.as_deref().unwrap_or("active") != "active"
                || row.valid_from().is_none()
            {
                continue;
            }
            if own(&row, Branch::Active)? && active_pool.admits(&*read, &row, &mut owner_only)? {
                active.push(row.clone());
            }
            if own(&row, Branch::Ended)?
                && ended_pool.admits(&*read, &row, &mut owner_only)?
                && ended(&*read, &matcher, &row, now)?
            {
                closed.push(row);
            }
        }
        let rows = |list: Vec<FactRecord>| -> Vec<Value> {
            ordered(list, windows, limit)
                .iter()
                .map(dated_row)
                .collect()
        };
        Ok(json!({ "active": rows(active), "ended": rows(closed) }))
    }

    /// `listEntityDatedFacts`: `{ active, ended }`, each branch's rows as the pool's columns and `value`, in the SQL's order.
    pub fn list_entity_dated_facts(&self, a: &EntityDatedArgs) -> Result<Value> {
        const OP: &str = "listEntityDatedFacts";
        let mut texts = vec![("sourceId", a.source_id.as_str())];
        texts.extend(a.slugs.iter().map(|s| ("slugs", s.as_str())));
        texts.extend(a.dimensions.iter().map(|d| ("dimensions", d.as_str())));
        no_nul(OP, &texts)?;
        let limit = count_arg(OP, "limit", a.limit)?;
        let windows = bounds_of(OP, &a.windows)?;
        // `f.entity_slug = ANY(slugs)` and the dimension filter.
        let own = |row: &FactRecord, _: Branch| {
            Ok(row
                .entity_slug
                .as_deref()
                .is_some_and(|e| a.slugs.iter().any(|s| s == e))
                && (a.dimensions.is_empty()
                    || row.dimension.as_deref().is_none_or(|d| {
                        let base = d.split(':').next().unwrap_or("");
                        a.dimensions.iter().any(|x| x == d || x == base)
                    })))
        };
        self.dated_branches(OP, &a.pool, &a.source_id, &windows, limit, &own)
    }

    /// `listMentionedEntityDatedFacts`: the same `{ active, ended }` over the facts stored under another entity (or none)
    /// whose text matches a phrase.
    pub fn list_mentioned_entity_dated_facts(&self, a: &MentionedDatedArgs) -> Result<Value> {
        const OP: &str = "listMentionedEntityDatedFacts";
        let mut texts = vec![("sourceId", a.source_id.as_str())];
        texts.extend(a.exclude_slugs.iter().map(|s| ("excludeSlugs", s.as_str())));
        for p in &a.phrases {
            texts.push(("phrases", p.text.as_str()));
            texts.push(("phrases", p.pattern.as_str()));
        }
        no_nul(OP, &texts)?;
        let limit = count_arg(OP, "limit", a.limit)?;
        let windows = bounds_of(OP, &a.windows)?;
        let config = FtsConfig::parse(a.fts_config.as_deref())?;
        // A phrase of separators only has the pattern `%%`, which every fact matches: it names no word, so it matches nothing.
        let phrases = a
            .phrases
            .iter()
            .filter(|p| p.pattern.chars().any(|c| c != '%'))
            .map(|p| {
                Ok(Phrase {
                    pattern: p.pattern.clone(),
                    query: plainto_tsquery_in(config, &p.text)?,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        // `entity_slug IS NULL OR NOT (entity_slug = ANY(excludeSlugs))`, then a phrase: `fact ILIKE pattern`, and in the active
        // branch `(NULLIF(plainto_tsquery(phrase)::text, '') IS NULL OR document @@ plainto_tsquery(phrase))`.
        let own = |row: &FactRecord, branch: Branch| {
            if row
                .entity_slug
                .as_deref()
                .is_some_and(|e| a.exclude_slugs.iter().any(|s| s == e))
            {
                return Ok(false);
            }
            let mut vector = None;
            for phrase in &phrases {
                if !like(&row.fact, &phrase.pattern, true)? {
                    continue;
                }
                if branch == Branch::Ended || phrase.query.items.is_empty() {
                    return Ok(true);
                }
                if vector.is_none() {
                    let slug = row.entity_slug.as_deref().unwrap_or("");
                    vector = Some(to_tsvector_in(
                        config,
                        &format!("{} {}", row.fact, slug.replace('-', " ")),
                    )?);
                }
                if vector
                    .as_ref()
                    .is_some_and(|v| ts_matches(v, &phrase.query))
                {
                    return Ok(true);
                }
            }
            Ok(false)
        };
        self.dated_branches(OP, &a.pool, &a.source_id, &windows, limit, &own)
    }
}
