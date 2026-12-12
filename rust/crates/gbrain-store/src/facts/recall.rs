//! The candidate-pool reads of a fact recall (`engine-sql/facts-recall.ts`): `readFactsEmbeddingColumn`,
//! `listNearestFacts`, `listSlotRows`, `listPoolUnbackedKeys`, `listCallOffCueFacts`, `listPoolEntityPairs` and
//! `listPooledFactRows`.
//!
//! Every pool read admits a row exactly as `listFactsForRelevance` does (`facts/trust.rs`, `Pool::admits`): the source,
//! the expiry clauses unless `includeExpired`, the audit sources, a quarantined provenance page, the visibility and
//! private-provenance policies, a soft-deleted page, the trust floor and the filters.
//! See rust/docs/store/facts.md, "Recall candidate-pool reads".
//!
//! - `readFactsEmbeddingColumn`: the column the store keeps, `halfvec` of the configured width.
//! - `listNearestFacts`: pool rows with a vector of the query's model (and, when the column does not declare its width,
//!   of the query's length), nearest by cosine first, at most `limit`; `similarity` is set on a comparable row only.
//! - `listSlotRows`: pool rows (expired ones included) that are still active conversation slot rows of the given
//!   `(source, entity, dimension)` slots, by `valid_from` then `id`.
//! - `readUnslottedTransitionRows`: pool rows (expired ones included) that are active, readable, unslotted conversation
//!   facts of the given `(source, entity)` pairs and hold a transition cue stem (`\m<stem>`, case-insensitive), dated after
//!   the floor when one is given: the newest `limit` of each pair, by `valid_from` then `id`.
//! - `listPoolUnbackedKeys`: the distinct `(source, entity)` pairs of pool rows whose entity is one of `keys` and has no
//!   live page, by source then slug, at most `limit`.
//! - `listCallOffCueFacts`: for each `(source, entity)` pair, the newest 50 pool rows whose text holds a retraction or
//!   call-off phrase (`\m(...)\M`, case-insensitive).
//! - `listPoolEntityPairs`: the distinct `(source, entity)` pairs of the pool rows that have an entity.
//! - `listPooledFactRows`: the whole rows of the given ids that the pool admits (recall's second read of its ranked ids,
//!   #10225), in id order.
//! - `readFactWrittenDates`: memory_recall's date column, the UTC day (`YYYY-MM-DD`) each named fact is valid from.
//! - `readOwnMemberFactIds`: memory_recall's `own_page` flag, the named facts that sit on the caller's own member page.

use super::embedding::{cosine_distance, parse_vector, to_halfvec};
use super::forget::fact_number;
use super::privacy::PrivacyPolicy;
use super::saved_match::word_char;
use super::trust::{Pool, PoolArgs, VectorArg, pool_row, similarity};
use super::widen::VisibilityWidening;
use super::{
    AUDIT_ROW_SOURCES, FactRecord, OwnerOnlyCache, count_arg, invalid, read_fact, source_rows,
};
use crate::Store;
use crate::chunks::embedding_dimensions;
use crate::env::{civil_from_days, iso, parse_iso};
use crate::error::Result;
use crate::keyword::pg_lower;
use crate::links::no_nul;
use crate::pages::read_page;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeSet;

/// `to_char(<instant> AT TIME ZONE 'UTC', 'YYYY-MM-DD')`: the UTC day of `us` (microseconds since the Unix epoch). The year
/// is at least four digits (`YYYY`), and a year before 1 CE prints as the BC year (`0001` for 1 BC), as Postgres does.
fn written_day(us: i64) -> String {
    let (year, month, day) = civil_from_days(us.div_euclid(super::DAY_US));
    let year = if year > 0 { year } else { 1 - year };
    format!("{year:04}-{month:02}-{day:02}")
}

/// The arguments of `readOwnMemberFactIds`: the source and ids asked, the caller's member, and the page policy its member page is
/// judged by (`privatePagesFilterForCaller`), as the TypeScript member renders it for the caller.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OwnMemberArgs {
    pub source_id: String,
    pub ids: Vec<f64>,
    pub member: String,
    pub member_page_policy: PrivacyPolicy,
}

/// Cue facts read per entity at most (`CALL_OFF_DEPTH`).
const CALL_OFF_DEPTH: usize = 50;

/// `RETRACTION` (search/saved-facts-match.ts) and `CALLED_OFF` (engine-sql/facts-recall.ts), each alternative spelled out
/// (`retract(s|ed|ing|ion)?` and `not what (i|we) (posted|said|wrote)` expanded).
const CALL_OFF_PHRASES: [&str; 28] = [
    "retract",
    "retracts",
    "retracted",
    "retracting",
    "retraction",
    "disregard",
    "scratch that",
    "i misspoke",
    "i was wrong",
    "not what i posted",
    "not what i said",
    "not what i wrote",
    "not what we posted",
    "not what we said",
    "not what we wrote",
    "ignore the",
    "ignore my",
    "ignore that",
    "ignore what",
    "rumour",
    "rumor",
    "called off",
    "cancelled",
    "canceled",
    "fell through",
    "not happening",
    "never happened",
    "no longer planned",
];

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct NearestArgs {
    pub pool: PoolArgs,
    pub vector: VectorArg,
    /// Whether the facts embedding column declares its width (otherwise rows are also matched on their length).
    pub declared: bool,
    pub limit: f64,
}

/// A `(source, entity)` pair.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct PairKey {
    pub source_id: String,
    pub entity_slug: String,
}

/// A `(source, entity, dimension)` slot.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct SlotKey {
    pub source_id: String,
    pub entity_slug: String,
    pub dimension: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct SlotArgs {
    pub pool: PoolArgs,
    pub slots: Vec<SlotKey>,
    /// The slot dimensions that also match their `base:scope` rows (`SCOPED_SLOT_BASES`, when the read asked for
    /// `includeScoped`): a slot of such a dimension reads the rows whose dimension is `<dimension>:<anything>` too.
    pub scoped_bases: Vec<String>,
}

/// `readUnslottedTransitionRows`: the pairs to read, the date floor, the per-pair limit and the cue stems (the SQL's own list).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct TransitionArgs {
    pub pool: PoolArgs,
    pub entities: Vec<PairKey>,
    /// An ISO instant: only rows dated after it are read. Absent reads every date.
    pub min_valid_from: Option<String>,
    pub limit: f64,
    /// The cue stems: a row's text must hold one at a word start, with any ending.
    pub cues: Vec<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct UnbackedArgs {
    pub pool: PoolArgs,
    pub keys: Vec<String>,
    pub limit: f64,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct CueArgs {
    pub pool: PoolArgs,
    pub pairs: Vec<PairKey>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct PairsArgs {
    pub pool: PoolArgs,
}

/// `listPooledFactRows`: the fact `ids` to read again under the pool.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct PooledRowsArgs {
    pub pool: PoolArgs,
    pub ids: Vec<f64>,
}

/// `text ~* '\m(<phrases>)\M'`: some phrase starts at a word start and ends at a word end.
fn has_call_off_cue(text: &str) -> bool {
    let chars: Vec<char> = pg_lower(text).chars().collect();
    let phrases: Vec<Vec<char>> = CALL_OFF_PHRASES
        .iter()
        .map(|p| p.chars().collect())
        .collect();
    (0..chars.len()).any(|at| {
        (at == 0 || !word_char(chars[at - 1]))
            && phrases.iter().any(|p| {
                let end = at + p.len();
                end <= chars.len()
                    && chars[at..end] == p[..]
                    && (end == chars.len() || !word_char(chars[end]))
            })
    })
}

/// `text ~* '\m(<stems>)'`: some stem starts at a word start (the text's case folded as Postgres folds it); what follows is free.
fn has_transition_cue(text: &str, stems: &[Vec<char>]) -> bool {
    let chars: Vec<char> = pg_lower(text).chars().collect();
    (0..chars.len()).any(|at| {
        (at == 0 || !word_char(chars[at - 1]))
            && stems.iter().any(|stem| {
                let end = at + stem.len();
                end <= chars.len() && chars[at..end] == stem[..]
            })
    })
}

/// A pool row as `FACT_POOL_COLUMNS` selects it, without the `similarity` column.
fn plain_row(row: &FactRecord) -> Value {
    let mut value = pool_row(row, Value::Null);
    if let Value::Object(map) = &mut value {
        map.remove("similarity");
    }
    value
}

/// The pool's admitted rows over every source of the pool, in source then id order.
fn admitted(store: &Store, op: &str, args: &PoolArgs) -> Result<Vec<FactRecord>> {
    let read = store.read()?;
    let pool = Pool::new(op, args, store.env.now_micros())?;
    let mut out = Vec::new();
    let mut owner_only = OwnerOnlyCache::default();
    for source in &pool.sources {
        for row in source_rows(&*read, source)? {
            if pool.admits(&*read, &row, &mut owner_only)? {
                out.push(row);
            }
        }
    }
    Ok(out)
}

impl Store {
    /// `readFactsEmbeddingColumn`: the store keeps `halfvec` at the configured width.
    pub fn read_facts_embedding_column(&self) -> Result<Value> {
        let read = self.read()?;
        let dims = embedding_dimensions(&*read)?;
        Ok(json!({ "type": "halfvec", "dims": dims }))
    }

    /// `listNearestFacts`: the pool rows nearest the query vector by cosine distance, closest first.
    pub fn list_nearest_facts(&self, args: &NearestArgs) -> Result<Vec<Value>> {
        const OP: &str = "listNearestFacts";
        no_nul(OP, &[("vector.model", args.vector.model.as_str())])?;
        let limit = count_arg(OP, "limit", args.limit)?;
        let target = to_halfvec(&parse_vector(&args.vector.literal)?, None)?;
        let model = &args.vector.model;
        let mut ranked: Vec<(f64, FactRecord)> = Vec::new();
        for row in admitted(self, OP, &args.pool)? {
            let Some(vector) = row.embedding.as_deref() else {
                continue;
            };
            if row.embedding_model.as_deref() != Some(model.as_str()) {
                continue;
            }
            if !args.declared && vector.len() != args.vector.dims {
                continue;
            }
            if vector.len() != target.len() {
                return Err(invalid(format!(
                    "different halfvec dimensions {} and {}",
                    vector.len(),
                    target.len()
                )));
            }
            ranked.push((cosine_distance(vector, &target), row));
        }
        // Postgres sorts `float8` with NaN above every number, as `total_cmp` does for a positive NaN.
        ranked.sort_by(|(da, a), (db, b)| da.total_cmp(db).then(a.id.cmp(&b.id)));
        let query = Some((target, &args.vector));
        Ok(ranked
            .iter()
            .take(limit)
            .map(|(_, row)| pool_row(row, similarity(row, &query)))
            .collect())
    }

    /// `listSlotRows`: the active conversation slot rows of the given slots, `valid_from` then `id`.
    pub fn list_slot_rows(&self, args: &SlotArgs) -> Result<Vec<Value>> {
        const OP: &str = "listSlotRows";
        let mut texts = Vec::new();
        for slot in &args.slots {
            texts.push(("slots", slot.source_id.as_str()));
            texts.push(("slots", slot.entity_slug.as_str()));
            texts.push(("slots", slot.dimension.as_str()));
        }
        no_nul(OP, &texts)?;
        let wanted: BTreeSet<(&str, &str, &str)> = args
            .slots
            .iter()
            .map(|s| {
                (
                    s.source_id.as_str(),
                    s.entity_slug.as_str(),
                    s.dimension.as_str(),
                )
            })
            .collect();
        // `f.dimension LIKE s.dimension || ':%'` for a slot whose dimension is a scoped base: the bases are plain words.
        let scoped: BTreeSet<(&str, &str, String)> = args
            .slots
            .iter()
            .filter(|s| args.scoped_bases.iter().any(|b| b == &s.dimension))
            .map(|s| {
                (
                    s.source_id.as_str(),
                    s.entity_slug.as_str(),
                    format!("{}:", s.dimension),
                )
            })
            .collect();
        let mut pool = args.pool.clone();
        pool.include_expired = true;
        let mut rows: Vec<FactRecord> = admitted(self, OP, &pool)?
            .into_iter()
            .filter(|f| {
                f.expired_at_us.is_none()
                    && f.superseded_by.is_none()
                    && f.value_hash.is_some()
                    && f.dim_status.as_deref().unwrap_or("active") == "active"
                    && f.conversation_slot()
                    && !AUDIT_ROW_SOURCES.contains(&f.source.as_str())
                    && matches!((&f.entity_slug, &f.dimension),
                        (Some(entity), Some(dimension))
                            if wanted.contains(&(f.source_id.as_str(), entity.as_str(), dimension.as_str()))
                                || scoped.iter().any(|(source, slot_entity, prefix)| {
                                    *source == f.source_id
                                        && *slot_entity == entity.as_str()
                                        && dimension.starts_with(prefix.as_str())
                                }))
            })
            .collect();
        // `ORDER BY f.valid_from, f.id`: an unknown date sorts last.
        rows.sort_by_key(|f| (f.valid_from().is_none(), f.valid_from_us, f.id));
        Ok(rows
            .iter()
            .map(|row| {
                let mut value = plain_row(row);
                value["value"] = json!(row.value);
                value
            })
            .collect())
    }

    /// `readUnslottedTransitionRows`: per `(source, entity)` pair, the newest `limit` unslotted conversation facts that hold a
    /// transition cue, by `valid_from` then `id`.
    pub fn read_unslotted_transition_rows(&self, args: &TransitionArgs) -> Result<Vec<Value>> {
        const OP: &str = "readUnslottedTransitionRows";
        let mut texts = Vec::new();
        for pair in &args.entities {
            texts.push(("entities", pair.source_id.as_str()));
            texts.push(("entities", pair.entity_slug.as_str()));
        }
        for cue in &args.cues {
            texts.push(("cues", cue.as_str()));
        }
        no_nul(OP, &texts)?;
        let limit = count_arg(OP, "limit", args.limit)?;
        let floor = args
            .min_valid_from
            .as_deref()
            .map(|t| {
                parse_iso(t).ok_or_else(|| {
                    invalid(format!("{OP}: minValidFrom is not an ISO time: \"{t}\""))
                })
            })
            .transpose()?;
        let wanted: BTreeSet<(&str, &str)> = args
            .entities
            .iter()
            .map(|p| (p.source_id.as_str(), p.entity_slug.as_str()))
            .collect();
        let stems: Vec<Vec<char>> = args
            .cues
            .iter()
            .map(|c| pg_lower(c).chars().collect())
            .collect();
        let mut pool = args.pool.clone();
        pool.include_expired = true;
        let mut rows: Vec<FactRecord> = admitted(self, OP, &pool)?
            .into_iter()
            .filter(|f| {
                f.expired_at_us.is_none()
                    && f.superseded_by.is_none()
                    && f.valid_until_us.is_none()
                    && f.dimension.is_none()
                    && f.valid_from()
                        .is_some_and(|from| floor.is_none_or(|at| from > at))
                    && f.dim_status.as_deref().unwrap_or("active") == "active"
                    && f.conversation_slot()
                    && !AUDIT_ROW_SOURCES.contains(&f.source.as_str())
                    && f.attributed_to.as_deref() != Some("assistant")
                    && matches!(f.kind.as_str(), "fact" | "event")
                    && f.entity_slug
                        .as_deref()
                        .is_some_and(|e| wanted.contains(&(f.source_id.as_str(), e)))
                    && has_transition_cue(&f.fact, &stems)
            })
            .collect();
        // `ROW_NUMBER() OVER (PARTITION BY source, entity ORDER BY valid_from DESC, id DESC) <= limit`.
        rows.sort_by(|a, b| {
            (&a.source_id, &a.entity_slug)
                .cmp(&(&b.source_id, &b.entity_slug))
                .then(b.valid_from_us.cmp(&a.valid_from_us))
                .then(b.id.cmp(&a.id))
        });
        let mut kept: Vec<FactRecord> = Vec::new();
        let mut run = 0usize;
        for row in rows {
            let same = kept
                .last()
                .is_some_and(|k| k.source_id == row.source_id && k.entity_slug == row.entity_slug);
            run = if same { run + 1 } else { 1 };
            if run <= limit {
                kept.push(row);
            }
        }
        // `ORDER BY valid_from, id`.
        kept.sort_by_key(|f| (f.valid_from_us, f.id));
        Ok(kept
            .iter()
            .map(|f| {
                json!({
                    "id": f.id,
                    "source_id": f.source_id,
                    "entity_slug": f.entity_slug,
                    "valid_from": f.valid_from().map(iso),
                    "source_markdown_slug": f.source_markdown_slug,
                    "fact": f.fact,
                    "attributed_to": f.attributed_to,
                    "kind": f.kind,
                })
            })
            .collect())
    }

    /// `listPoolUnbackedKeys`: the distinct `(source, entity)` pairs of `keys` that hold a pool row and no live page.
    pub fn list_pool_unbacked_keys(&self, args: &UnbackedArgs) -> Result<Vec<Value>> {
        const OP: &str = "listPoolUnbackedKeys";
        let texts: Vec<(&str, &str)> = args.keys.iter().map(|k| ("keys", k.as_str())).collect();
        no_nul(OP, &texts)?;
        let limit = count_arg(OP, "limit", args.limit)?;
        let keys: BTreeSet<&str> = args.keys.iter().map(String::as_str).collect();
        let rows = admitted(self, OP, &args.pool)?;
        let read = self.read()?;
        let mut pairs: BTreeSet<(&str, &str)> = BTreeSet::new();
        for row in &rows {
            let Some(entity) = row.entity_slug.as_deref().filter(|e| keys.contains(e)) else {
                continue;
            };
            let live = read_page(&*read, &row.source_id, entity)?
                .is_some_and(|p| p.deleted_at_us.is_none());
            if !live {
                pairs.insert((row.source_id.as_str(), entity));
            }
        }
        Ok(pairs
            .into_iter()
            .take(limit)
            .map(|(source, entity)| json!({ "source_id": source, "entity_slug": entity }))
            .collect())
    }

    /// `listCallOffCueFacts`: per `(source, entity)` pair, the newest 50 pool rows that hold a call-off phrase.
    pub fn list_call_off_cue_facts(&self, args: &CueArgs) -> Result<Vec<Value>> {
        const OP: &str = "listCallOffCueFacts";
        let mut texts = Vec::new();
        for pair in &args.pairs {
            texts.push(("pairs", pair.source_id.as_str()));
            texts.push(("pairs", pair.entity_slug.as_str()));
        }
        no_nul(OP, &texts)?;
        let wanted: BTreeSet<(&str, &str)> = args
            .pairs
            .iter()
            .map(|p| (p.source_id.as_str(), p.entity_slug.as_str()))
            .collect();
        let mut rows: Vec<FactRecord> = admitted(self, OP, &args.pool)?
            .into_iter()
            .filter(|f| {
                f.entity_slug
                    .as_deref()
                    .is_some_and(|e| wanted.contains(&(f.source_id.as_str(), e)))
                    && has_call_off_cue(&f.fact)
                    && f.valid_from().is_some()
            })
            .collect();
        // The window's order: each partition (source, entity), newest first by the ranking time (a fact dated
        // after now ranks as of when it was saved); a fact with no event date is not a cue (#10288).
        let now = self.env.now_micros();
        rows.sort_by(|a, b| {
            (&a.source_id, &a.entity_slug)
                .cmp(&(&b.source_id, &b.entity_slug))
                .then(super::ranked_time(b, now).cmp(&super::ranked_time(a, now)))
                .then(b.id.cmp(&a.id))
        });
        let mut kept = Vec::new();
        let mut run = 0usize;
        let mut last: Option<(&str, &Option<String>)> = None;
        for row in &rows {
            let key = (row.source_id.as_str(), &row.entity_slug);
            run = if last == Some(key) { run + 1 } else { 1 };
            last = Some(key);
            if run <= CALL_OFF_DEPTH {
                kept.push(plain_row(row));
            }
        }
        Ok(kept)
    }

    /// `listPoolEntityPairs`: the distinct `(source, entity)` pairs of the pool rows that have an entity.
    pub fn list_pool_entity_pairs(&self, args: &PairsArgs) -> Result<Vec<Value>> {
        const OP: &str = "listPoolEntityPairs";
        let rows = admitted(self, OP, &args.pool)?;
        let pairs: BTreeSet<(&str, &str)> = rows
            .iter()
            .filter_map(|f| Some((f.source_id.as_str(), f.entity_slug.as_deref()?)))
            .collect();
        Ok(pairs
            .into_iter()
            .map(|(source, entity)| json!({ "source_id": source, "entity_slug": entity }))
            .collect())
    }

    /// `listPooledFactRows`: the whole rows of `ids` that the pool admits now (a fact whose visibility, provenance or
    /// trust narrowed since the pool read is left out), in id order, a repeated id once and an id below 1 naming no row.
    pub fn list_pooled_fact_rows(&self, args: &PooledRowsArgs) -> Result<Vec<Value>> {
        const OP: &str = "listPooledFactRows";
        let mut ids = BTreeSet::new();
        for id in &args.ids {
            if let Some(id) = fact_number(OP, *id)? {
                ids.insert(id);
            }
        }
        let read = self.read()?;
        let pool = Pool::new(OP, &args.pool, self.env.now_micros())?;
        let mut out = Vec::new();
        let mut owner_only = OwnerOnlyCache::default();
        for id in ids {
            if let Some(row) = read_fact(&*read, id)?
                && pool.admits(&*read, &row, &mut owner_only)?
            {
                out.push(row.to_json(None, false));
            }
        }
        Ok(out)
    }
}

impl Store {
    /// `listFactSourcePages(ids)` (search/facts-arm.ts applyFactSourcePages): for each distinct id, the live page of the
    /// fact's source whose slug is the fact's `source_markdown_slug`, when that slug is set and is not the fact's entity
    /// (`IS DISTINCT FROM`), as `{ id, page_id, slug, title, type }`; facts of any source, in id order (the SQL sets no
    /// order). A missing fact or page gives no row.
    pub fn list_fact_source_pages(&self, ids: &[f64]) -> Result<Vec<Value>> {
        let mut wanted = BTreeSet::new();
        for id in ids {
            if let Ok(id) = u64::try_from(super::bigint("listFactSourcePages", "ids", *id)?) {
                wanted.insert(id);
            }
        }
        let read = self.read()?;
        let mut out = Vec::new();
        for id in wanted {
            let Some(fact) = super::read_fact(&*read, id)? else {
                continue;
            };
            let Some(holding) = fact.source_markdown_slug.as_deref() else {
                continue;
            };
            if fact.entity_slug.as_deref() == Some(holding) {
                continue;
            }
            let Some(page) = read_page(&*read, &fact.source_id, holding)? else {
                continue;
            };
            if page.deleted_at_us.is_some() {
                continue;
            }
            out.push(json!({ "id": fact.id, "page_id": page.id, "slug": page.slug, "title": page.title, "type": page.page_type }));
        }
        Ok(out)
    }

    /// `readFactWrittenDates(ids)` (ops/qm-memory.ts, memory_recall's date column): for each distinct id that names a fact
    /// (of any source and any state; the SQL has no other predicate), `{ id, d }` with `d` the day the fact is valid from,
    /// in UTC, as `to_char(COALESCE(valid_from, created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD')` writes it: a fact with no event
    /// date (`valid_from` is nullable since migration v339) gets the day it was saved ([`FactRecord::at_us`]). A missing fact
    /// gives no row; the rows come in id order (the SQL sets none, and the caller keys them by id).
    pub fn read_fact_written_dates(&self, ids: &[f64]) -> Result<Vec<Value>> {
        let mut wanted = BTreeSet::new();
        for id in ids {
            if let Ok(id) = u64::try_from(super::bigint("readFactWrittenDates", "ids", *id)?) {
                wanted.insert(id);
            }
        }
        let read = self.read()?;
        let mut out = Vec::new();
        for id in wanted {
            if let Some(fact) = super::read_fact(&*read, id)? {
                out.push(json!({ "id": fact.id, "d": written_day(fact.at_us()) }));
            }
        }
        Ok(out)
    }

    /// `readOwnMemberFactIds(sourceId, ids)` (access/member-facts.ts `ownMemberFactIds`, memory_recall's `own_page`): of the
    /// distinct `ids`, the facts of `source_id` that are private and sit on the caller's own member page, whose live page names
    /// `member:<member>` as a reader and passes the page policy the caller sent (`memberFactAdmitSql`, the same admission the widened
    /// fact lists apply: `VisibilityWidening::member_admits`). `{ id }` rows in id order; a missing or negative id gives none.
    pub fn read_own_member_fact_ids(&self, a: &OwnMemberArgs) -> Result<Vec<Value>> {
        let mut wanted = BTreeSet::new();
        for id in &a.ids {
            if let Ok(id) = u64::try_from(super::bigint("readOwnMemberFactIds", "ids", *id)?) {
                wanted.insert(id);
            }
        }
        let widening = VisibilityWidening {
            member: Some(a.member.clone()),
            member_page_policy: Some(a.member_page_policy.clone()),
            private_fact_sources: Vec::new(),
        };
        let read = self.read()?;
        let mut out = Vec::new();
        for id in wanted {
            let Some(fact) = super::read_fact(&*read, id)? else {
                continue;
            };
            if fact.source_id == a.source_id
                && fact.visibility == "private"
                && widening.member_admits(&*read, &fact)?
            {
                out.push(json!({ "id": fact.id }));
            }
        }
        Ok(out)
    }

    /// `listTypedClaimFactsAtPages(pageSlugs, entitySlugs)`: the facts whose `source_markdown_slug` is one of
    /// `page_slugs`, whose entity is one of `entity_slugs` and whose `claim_metric` is set, of any source and any state
    /// (the SQL has no other predicate), as `{ id, source_markdown_slug, source_id, entity_slug, claim_metric,
    /// claim_period, valid_from }` with `valid_from` as ISO text. The rows come in source, entity and id order (the SQL
    /// sets none).
    pub fn list_typed_claim_facts_at_pages(
        &self,
        page_slugs: &[String],
        entity_slugs: &[String],
    ) -> Result<Vec<Value>> {
        let pages: BTreeSet<&str> = page_slugs.iter().map(String::as_str).collect();
        let entities: BTreeSet<&str> = entity_slugs.iter().map(String::as_str).collect();
        let mut out = Vec::new();
        if pages.is_empty() || entities.is_empty() {
            return Ok(out);
        }
        let read = self.read()?;
        for source in crate::sources::all_sources(&*read)? {
            for entity in &entities {
                for fact in super::entity_rows(&*read, &source.id, entity)? {
                    let (Some(page), Some(metric)) = (
                        fact.source_markdown_slug.as_deref(),
                        fact.claim_metric.as_deref(),
                    ) else {
                        continue;
                    };
                    if !pages.contains(page) {
                        continue;
                    }
                    out.push(json!({
                        "id": fact.id,
                        "source_markdown_slug": page,
                        "source_id": fact.source_id,
                        "entity_slug": entity,
                        "claim_metric": metric,
                        "claim_period": fact.claim_period,
                        "valid_from": fact.valid_from().map(crate::env::iso),
                    }));
                }
            }
        }
        Ok(out)
    }

    /// `listFactHoldingRefs(ids)`: `{ id, source_id, slug, entity_slug }` for each of `ids` that names a fact, with
    /// `slug` its `source_markdown_slug`; facts of any source and any state, in id order (the SQL sets no order). A
    /// missing fact gives no row.
    pub fn list_fact_holding_refs(&self, ids: &[f64]) -> Result<Vec<Value>> {
        let mut wanted = BTreeSet::new();
        for id in ids {
            if let Ok(id) = u64::try_from(super::bigint("listFactHoldingRefs", "ids", *id)?) {
                wanted.insert(id);
            }
        }
        let read = self.read()?;
        let mut out = Vec::new();
        for id in wanted {
            if let Some(fact) = super::read_fact(&*read, id)? {
                out.push(json!({ "id": fact.id, "source_id": fact.source_id, "slug": fact.source_markdown_slug, "entity_slug": fact.entity_slug }));
            }
        }
        Ok(out)
    }
}

#[cfg(test)]
mod written_day_tests {
    use super::written_day;
    use crate::env::days_from_civil;

    fn day(y: i64, m: i64, d: i64, extra_us: i64) -> String {
        written_day(days_from_civil(y, m, d) * super::super::DAY_US + extra_us)
    }

    /// The same statement run on PGLite and Postgres 16 gave these days (`make_timestamptz(y, m, d, 0, 0, 0, 'UTC')`;
    /// a negative `y` is a BC year there, so astronomical year 0 is 1 BC and prints `0001`).
    #[test]
    fn prints_the_utc_day_as_to_char_does() {
        assert_eq!(
            day(2026, 12, 31, 23 * 3_600_000_000 + 30 * 60_000_000),
            "2026-12-31"
        );
        assert_eq!(day(2026, 1, 1, 30 * 60_000_000), "2026-01-01");
        assert_eq!(day(50, 3, 4, 0), "0050-03-04");
        assert_eq!(day(1, 3, 4, 0), "0001-03-04");
        assert_eq!(day(-4, 3, 4, 0), "0005-03-04");
        assert_eq!(day(0, 3, 4, 0), "0001-03-04");
        assert_eq!(day(10_000, 3, 4, 0), "10000-03-04");
    }

    #[test]
    fn a_time_before_the_epoch_rounds_down_to_its_own_day() {
        assert_eq!(written_day(-1), "1969-12-31");
        assert_eq!(written_day(0), "1970-01-01");
    }
}

#[cfg(test)]
mod transition_rows_tests {
    use super::{SlotArgs, TransitionArgs, has_transition_cue};
    use crate::test_support::store;
    use serde_json::json;

    fn stems(list: &[&str]) -> Vec<Vec<char>> {
        list.iter().map(|s| s.chars().collect()).collect()
    }

    /// `\m` is a word start: a stem inside a word does not count, any ending after it does, case does not matter.
    #[test]
    fn a_transition_cue_is_a_stem_at_a_word_start() {
        let cues = stems(&["moved", "work", "lead"]);
        assert!(has_transition_cue("Alice MOVED to Seattle", &cues));
        assert!(has_transition_cue("Alice is working at Org C", &cues));
        assert!(has_transition_cue("the leader of the team", &cues));
        assert!(has_transition_cue("Moved on", &cues));
        assert!(!has_transition_cue("Alice removed the page", &cues));
        assert!(!has_transition_cue("Alice teamwork", &cues));
        assert!(!has_transition_cue("", &cues));
    }

    fn seeded() -> crate::Store {
        let store = store();
        let conversation = "cli:extract-conversation-facts";
        let rows = json!([
            { "fact": "Alice works at Org A", "entity_slug": "people/alice", "kind": "event", "visibility": "world",
              "source": conversation, "valid_from": "2025-06-06T10:00:00Z", "dimension": "employer", "value": "Org A", "value_hash": "ha" },
            { "fact": "Alice started a new job at Org B", "entity_slug": "people/alice", "kind": "event", "visibility": "world",
              "source": conversation, "valid_from": "2025-12-30T10:00:00Z", "dimension": "employer", "value": "Org B", "value_hash": "hb" },
            { "fact": "Heard Alice started a new job at Org C", "entity_slug": "people/alice", "kind": "event",
              "visibility": "world", "source": conversation, "valid_from": "2026-03-30T10:00:00Z", "attributed_to": "other" },
            { "fact": "The assistant said Alice moved to Org E", "entity_slug": "people/alice", "kind": "event",
              "visibility": "world", "source": conversation, "valid_from": "2026-04-01T10:00:00Z", "attributed_to": "assistant" },
            { "fact": "Alice likes tea", "entity_slug": "people/alice", "kind": "event", "visibility": "world",
              "source": conversation, "valid_from": "2026-04-02T10:00:00Z" },
            { "fact": "Alice started jogging", "entity_slug": "people/alice", "kind": "event", "visibility": "world",
              "source": "mcp:remember", "valid_from": "2026-04-03T10:00:00Z" },
            { "fact": "Alice started a private job at Org P", "entity_slug": "people/alice", "kind": "event",
              "visibility": "private", "source": conversation, "valid_from": "2026-05-01T10:00:00Z" },
            { "fact": "Bob started at Org Z", "entity_slug": "people/bob", "kind": "event", "visibility": "world",
              "source": conversation, "valid_from": "2026-03-30T10:00:00Z" },
        ]);
        let args = serde_json::from_value(json!({ "rows": rows, "sourceId": "default" })).unwrap();
        store.insert_facts(&args).unwrap();
        store
    }

    fn read(store: &crate::Store, args: serde_json::Value) -> Vec<String> {
        let args: TransitionArgs = serde_json::from_value(args).unwrap();
        store
            .read_unslotted_transition_rows(&args)
            .unwrap()
            .iter()
            .map(|row| row["fact"].as_str().unwrap().to_string())
            .collect()
    }

    /// Only an active, unslotted, non-assistant fact or event of the asked pair that holds a cue and sits in the pool's read
    /// policy comes back; the floor and the per-pair limit narrow it, and the survivors read oldest first.
    #[test]
    fn reads_the_unslotted_conversation_transitions_of_the_asked_pairs() {
        let store = seeded();
        let pool = json!({ "sourceIds": ["default"], "worldOnly": true });
        let pair = json!([{ "sourceId": "default", "entitySlug": "people/alice" }]);
        let cues = json!(["moved", "started", "work"]);
        assert_eq!(
            read(
                &store,
                json!({ "pool": pool, "entities": pair, "limit": 200, "cues": cues })
            ),
            vec!["Heard Alice started a new job at Org C"]
        );
        let open = json!({ "sourceIds": ["default"], "worldOnly": false });
        assert_eq!(
            read(
                &store,
                json!({ "pool": open, "entities": pair, "limit": 200, "cues": cues })
            ),
            vec![
                "Heard Alice started a new job at Org C",
                "Alice started a private job at Org P"
            ]
        );
        assert_eq!(
            read(
                &store,
                json!({ "pool": open, "entities": pair, "limit": 1, "cues": cues })
            ),
            vec!["Alice started a private job at Org P"]
        );
        assert_eq!(
            read(
                &store,
                json!({ "pool": open, "entities": pair, "limit": 200, "cues": cues,
                "minValidFrom": "2026-03-30T10:00:00Z" })
            ),
            vec!["Alice started a private job at Org P"]
        );
        let other = json!([{ "sourceId": "other", "entitySlug": "people/alice" }]);
        assert!(
            read(
                &store,
                json!({ "pool": open, "entities": other, "limit": 200, "cues": cues })
            )
            .is_empty()
        );
    }

    #[test]
    fn a_floor_that_is_not_a_time_is_refused() {
        let store = seeded();
        let args: TransitionArgs = serde_json::from_value(json!({
            "pool": { "sourceIds": ["default"] }, "entities": [], "limit": 1, "cues": [], "minValidFrom": "soon" }))
        .unwrap();
        assert!(store.read_unslotted_transition_rows(&args).is_err());
    }

    /// A slot row carries its `value`, as the SQL row does.
    #[test]
    fn a_slot_row_carries_its_value() {
        let store = seeded();
        let args: SlotArgs = serde_json::from_value(json!({
            "pool": { "sourceIds": ["default"], "worldOnly": true },
            "slots": [{ "sourceId": "default", "entitySlug": "people/alice", "dimension": "employer" }] }))
        .unwrap();
        let rows = store.list_slot_rows(&args).unwrap();
        let values: Vec<_> = rows
            .iter()
            .map(|r| r["value"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(values, vec!["Org A", "Org B"]);
    }
}
