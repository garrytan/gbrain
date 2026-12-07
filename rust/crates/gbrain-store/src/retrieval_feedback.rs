//! Retrieval feedback: the `retrieval_events`, `retrieval_event_pages`, `retrieval_event_links`,
//! `retrieval_feedback` and `retrieval_weights` tables of the PGLite engine, as the members of
//! `src/core/engine-sql/retrieval-feedback.ts` run them (rust/docs/store/retrieval-feedback.md).
//!
//! Members: insertRetrievalEvents, readRetrievalEvent, applyRetrievalRatings, readFeedbackStatus.
//!
//! Keys (every record starts with `keys::TELEMETRY`, `a`, then the table's sub-tag; the text parts are the table's
//! primary key joined by NUL, and none may hold a NUL byte, so a key is unique and an event's rows share a prefix):
//! - `a 0x04 id` -> `EventRecord`.
//! - `a 0x05 event \0 source \0 slug` -> `EventPageRecord`.
//! - `a 0x06 event \0 source \0 edge_key \0 to_slug` -> `true`.
//! - `a 0x07 event \0 signal \0 kind \0 source \0 key` -> `FeedbackRecord`.
//! - `a 0x08 source \0 kind \0 key` -> `WeightRecord`.
//!
//! The tables carry no page id. A hard page delete scrubs the rows naming its slug, as `scrubPurgedSlugs` does on the
//! SQL engines ([`scrub_purged_slugs`]), and removing a source drops its weights (`retrieval_weights` references
//! `sources(id)` with `ON DELETE CASCADE`, [`remove_source_rows`]). The retention prune and the weight reset stay raw
//! SQL. Weights are `REAL`: they are kept as `f32`; the arithmetic runs in `f64`, as Postgres widens `real` and
//! `numeric` operands to `double precision`, and each result is rounded to `f32` where the SQL casts it or a `REAL`
//! column stores it. They reach TypeScript as the shortest decimal that reads back as the `f32`.

use crate::env::iso;
use crate::error::{CONSTRAINT_VIOLATION, Result, StoreError};
use crate::kv::{KvRead, scan_prefix};
use crate::links::no_nul;
use crate::{Store, get_json, keys, pages, put_json};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;

const OP_INSERT: &str = "insertRetrievalEvents";
const OP_APPLY: &str = "applyRetrievalRatings";
const OPS: [&str; 5] = ["query", "search", "think", "synthesize", "recall"];
const NEUTRAL: f64 = 0.5;
const WEEK_US: i64 = 7 * 86_400_000_000;

fn key(sub: u8, parts: &[&str]) -> Vec<u8> {
    let mut k = vec![keys::TELEMETRY];
    k.extend(keys::text(sub, parts));
    k
}

/// The prefix every row of `event` shares under `sub`.
fn event_prefix(sub: u8, event: &str) -> Vec<u8> {
    let mut k = key(sub, &[event]);
    k.push(0);
    k
}

fn table_prefix(sub: u8) -> [u8; 2] {
    [keys::TELEMETRY, sub]
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct EventRecord {
    client_id: String,
    op: String,
    created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct EventPageRecord {
    content_hash: Option<String>,
    rank: i32,
    cited: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct FeedbackRecord {
    client_id: String,
    rating: i32,
    weight_before: f32,
    weight_after: f32,
    applied_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct WeightRecord {
    weight: f32,
    content_hash: Option<String>,
    updates: i32,
    updated_at: i64,
}

/// One page a retrieval event returned.
#[derive(Debug, Clone, Deserialize)]
pub struct EventPageInput {
    pub source_id: String,
    pub slug: String,
    pub content_hash: Option<String>,
    pub rank: i32,
    pub cited: bool,
}

/// One link a retrieval event used.
#[derive(Debug, Clone, Deserialize)]
pub struct EventLinkInput {
    pub source_id: String,
    pub edge_key: String,
    pub to_slug: String,
}

/// One element of `insertRetrievalEvents(events)`.
#[derive(Debug, Clone, Deserialize)]
pub struct RetrievalEventInput {
    pub id: String,
    pub client_id: String,
    pub op: String,
    #[serde(default)]
    pub pages: Vec<EventPageInput>,
    #[serde(default)]
    pub links: Vec<EventLinkInput>,
}

/// One rating of `applyRetrievalRatings`.
#[derive(Debug, Clone, Deserialize)]
pub struct RatingTargetInput {
    pub kind: String,
    pub source_id: String,
    pub key: String,
    pub rating: i32,
    pub content_hash: Option<String>,
}

/// `applyRetrievalRatings(args)`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RatingBatchInput {
    pub event_id: String,
    pub client_id: String,
    pub signal: String,
    /// Bound as `$6::real`: rounded to `f32`, then widened in the arithmetic.
    pub alpha: f32,
    pub targets: Vec<RatingTargetInput>,
}

fn violation(table: &str, what: &str) -> StoreError {
    StoreError::new(
        CONSTRAINT_VIOLATION,
        format!("new row for relation \"{table}\" violates {what}"),
    )
}

/// A float as the shortest decimal that reads back as the same `f32` (what Postgres prints for a `REAL`).
fn real_json(x: f32) -> Value {
    json!(format!("{x}").parse::<f64>().unwrap_or(f64::from(x)))
}

/// `EXISTS (SELECT 1 FROM pages WHERE source_id = $1 AND slug = $2)`: a soft-deleted page counts.
fn page_row_exists(read: &dyn KvRead, source_id: &str, slug: &str) -> Result<bool> {
    Ok(pages::read_page(read, source_id, slug)?.is_some())
}

/// Both ends of an edge key (`from|type|to`) are page rows: the text before the first `|` and after the last.
fn edge_ends_exist(read: &dyn KvRead, source_id: &str, edge_key: &str) -> Result<bool> {
    let first = edge_key.split('|').next().unwrap_or(edge_key);
    let last = edge_key.rsplit('|').next().unwrap_or(edge_key);
    Ok(page_row_exists(read, source_id, first)? && page_row_exists(read, source_id, last)?)
}

/// `LEAST(1, GREATEST(0, x))`. Postgres orders NaN above every number, so `GREATEST(0, NaN)` is NaN and
/// `LEAST(1, NaN)` is 1: a NaN weight (`inf - inf` from an infinite `alpha`) clamps to 1, not to NaN, which the
/// stored JSON could not read back.
fn clamp01(x: f64) -> f64 {
    if x.is_nan() { 1.0 } else { x.clamp(0.0, 1.0) }
}

/// The weight an edited page's learned weight reads at: half its deviation from neutral
/// (`0.5 + (w.weight - 0.5) / 2`, in `double precision`).
fn decayed(weight: f32) -> f64 {
    NEUTRAL + (f64::from(weight) - NEUTRAL) / 2.0
}

fn scan_records<T: for<'de> Deserialize<'de>>(
    read: &dyn KvRead,
    prefix: &[u8],
) -> Result<Vec<(Vec<u8>, T)>> {
    let mut rows = Vec::new();
    let mut bad = None;
    scan_prefix(read, prefix, false, &mut |k, v| {
        match serde_json::from_slice::<T>(v) {
            Ok(r) => rows.push((k.to_vec(), r)),
            Err(e) => {
                bad = Some(StoreError::invalid(format!(
                    "unreadable retrieval feedback record: {e}"
                )));
                return false;
            }
        }
        true
    })?;
    bad.map_or(Ok(rows), Err)
}

impl Store {
    /// `insertRetrievalEvents(events)`: the event rows first (a repeated id keeps its row), then the pages whose page
    /// row exists, then the links whose target and both edge ends exist; a repeated page or link keeps its row.
    pub fn insert_retrieval_events(&self, events: &[RetrievalEventInput]) -> Result<()> {
        for e in events {
            let mut texts: Vec<(&str, &str)> = vec![("id", &e.id), ("client_id", &e.client_id)];
            for p in &e.pages {
                texts.push(("source_id", &p.source_id));
                texts.push(("slug", &p.slug));
            }
            for l in &e.links {
                texts.push(("source_id", &l.source_id));
                texts.push(("edge_key", &l.edge_key));
                texts.push(("to_slug", &l.to_slug));
            }
            no_nul(OP_INSERT, &texts)?;
            if !OPS.contains(&e.op.as_str()) {
                return Err(violation("retrieval_events", "check constraint"));
            }
        }
        let now = self.env.now_micros();
        self.write(|tx| {
            for e in events {
                if get_json::<EventRecord>(&*tx, &key(keys::TELEMETRY_RETRIEVAL_EVENT, &[&e.id]))?
                    .is_none()
                {
                    let record = EventRecord {
                        client_id: e.client_id.clone(),
                        op: e.op.clone(),
                        created_at: now,
                    };
                    put_json(tx, &key(keys::TELEMETRY_RETRIEVAL_EVENT, &[&e.id]), &record)?;
                }
            }
            for e in events {
                for p in &e.pages {
                    let k = key(
                        keys::TELEMETRY_RETRIEVAL_EVENT_PAGE,
                        &[&e.id, &p.source_id, &p.slug],
                    );
                    if !page_row_exists(&*tx, &p.source_id, &p.slug)? || tx.get(&k)?.is_some() {
                        continue;
                    }
                    let record = EventPageRecord {
                        content_hash: p.content_hash.clone(),
                        rank: p.rank,
                        cited: p.cited,
                    };
                    put_json(tx, &k, &record)?;
                }
            }
            for e in events {
                for l in &e.links {
                    if page_row_exists(&*tx, &l.source_id, &l.to_slug)?
                        && edge_ends_exist(&*tx, &l.source_id, &l.edge_key)?
                    {
                        let k = key(
                            keys::TELEMETRY_RETRIEVAL_EVENT_LINK,
                            &[&e.id, &l.source_id, &l.edge_key, &l.to_slug],
                        );
                        put_json(tx, &k, &true)?;
                    }
                }
            }
            Ok(())
        })
    }

    /// `readRetrievalEvent(id)`: the event with its pages by rank (ties by source and slug) and its links by source,
    /// edge key and target in byte order; None when the event is gone.
    /// `readPageFeedbackWeights(pageIds)`: `{ id, content_hash, weight }` for each id that names a page row (a
    /// soft-deleted page included), in id order (the SQL sets none). `weight` is the page's learned weight, halved
    /// toward neutral when the page's hash differs from the rated one (`IS DISTINCT FROM`), or null without a weight
    /// row; the `CASE` mixes `real` and `double precision`, so it reaches TypeScript as the widened `f64`.
    pub fn read_page_feedback_weights(&self, page_ids: &[f64]) -> Result<Vec<Value>> {
        let mut wanted = std::collections::BTreeSet::new();
        for id in page_ids {
            if id.is_finite() && id.fract() == 0.0 && *id >= 1.0 && *id <= f64::from(i32::MAX) {
                wanted.insert(*id as u64);
            }
        }
        let read = self.read()?;
        let mut out = Vec::new();
        for id in wanted {
            let Some(page) = pages::read_page_by_id(&*read, id)? else {
                continue;
            };
            let weight_key = key(
                keys::TELEMETRY_RETRIEVAL_WEIGHT,
                &[&page.source_id, "page", &page.slug],
            );
            let weight = match get_json::<WeightRecord>(&*read, &weight_key)? {
                None => Value::Null,
                Some(w) if w.content_hash != page.content_hash => json!(decayed(w.weight)),
                Some(w) => json!(f64::from(w.weight)),
            };
            out.push(json!({ "id": page.id, "content_hash": page.content_hash, "weight": weight }));
        }
        Ok(out)
    }

    pub fn read_retrieval_event(&self, id: &str) -> Result<Option<Value>> {
        no_nul("readRetrievalEvent", &[("id", id)])?;
        let read = self.read()?;
        let Some(event) =
            get_json::<EventRecord>(&*read, &key(keys::TELEMETRY_RETRIEVAL_EVENT, &[id]))?
        else {
            return Ok(None);
        };
        let page_prefix = event_prefix(keys::TELEMETRY_RETRIEVAL_EVENT_PAGE, id);
        let mut pages: Vec<(i32, String, String, EventPageRecord)> =
            scan_records::<EventPageRecord>(&*read, &page_prefix)?
                .into_iter()
                .map(|(k, r)| {
                    let rest = String::from_utf8_lossy(&k[page_prefix.len()..]).into_owned();
                    let (source, slug) = rest.split_once('\0').unwrap_or((&rest, ""));
                    (r.rank, source.to_string(), slug.to_string(), r)
                })
                .collect();
        pages.sort_by(|a, b| {
            a.0.cmp(&b.0)
                .then_with(|| a.1.as_bytes().cmp(b.1.as_bytes()))
                .then_with(|| a.2.as_bytes().cmp(b.2.as_bytes()))
        });
        let link_prefix = event_prefix(keys::TELEMETRY_RETRIEVAL_EVENT_LINK, id);
        let links: Vec<Value> = scan_records::<bool>(&*read, &link_prefix)?
            .into_iter()
            .map(|(k, _)| {
                let rest = String::from_utf8_lossy(&k[link_prefix.len()..]).into_owned();
                let mut parts = rest.splitn(3, '\0');
                json!({
                    "source_id": parts.next().unwrap_or(""),
                    "edge_key": parts.next().unwrap_or(""),
                    "to_slug": parts.next().unwrap_or(""),
                })
            })
            .collect();
        Ok(Some(json!({
            "id": id,
            "client_id": event.client_id,
            "op": event.op,
            "created_at": iso(event.created_at),
            "pages": pages.iter().map(|(rank, source, slug, r)| json!({
                "source_id": source,
                "slug": slug,
                "content_hash": r.content_hash,
                "rank": rank,
                "cited": r.cited,
            })).collect::<Vec<_>>(),
            "links": links,
        })))
    }

    /// `applyRetrievalRatings(args)`: each rating whose page (or both link ends) exists is stored once per
    /// `(event, signal, element)`; only a newly stored rating moves the element's weight. Every target reads back with
    /// the weights its stored row holds, `newly_applied` set for the ratings this call stored. A rating of a missing
    /// event is a foreign key violation, a rating outside 1 to 5 a check violation.
    pub fn apply_retrieval_ratings(&self, batch: &RatingBatchInput) -> Result<Value> {
        let mut texts: Vec<(&str, &str)> = vec![
            ("eventId", &batch.event_id),
            ("clientId", &batch.client_id),
            ("signal", &batch.signal),
        ];
        for t in &batch.targets {
            texts.push(("kind", &t.kind));
            texts.push(("source_id", &t.source_id));
            texts.push(("key", &t.key));
        }
        no_nul(OP_APPLY, &texts)?;
        let alpha = f64::from(batch.alpha);
        let now = self.env.now_micros();
        self.write(|tx| {
            let mut newly: BTreeMap<(String, String, String), f32> = BTreeMap::new();
            for t in &batch.targets {
                let exists = match t.kind.as_str() {
                    "page" => page_row_exists(&*tx, &t.source_id, &t.key)?,
                    _ => edge_ends_exist(&*tx, &t.source_id, &t.key)?,
                };
                if !exists {
                    continue;
                }
                let weight_key = key(
                    keys::TELEMETRY_RETRIEVAL_WEIGHT,
                    &[&t.source_id, &t.kind, &t.key],
                );
                let current = get_json::<WeightRecord>(&*tx, &weight_key)?;
                // `cur.w_eff` and `calc.w1` (`... ::real`), in double precision.
                let w_eff = match &current {
                    None => NEUTRAL,
                    Some(w) if t.kind == "page" && w.content_hash != t.content_hash => {
                        decayed(w.weight)
                    }
                    Some(w) => f64::from(w.weight),
                };
                let target = f64::from(t.rating.wrapping_sub(1)) / 4.0;
                let w1 = clamp01(w_eff + alpha * (target - w_eff)) as f32;
                let feedback_key = key(
                    keys::TELEMETRY_FEEDBACK,
                    &[&batch.event_id, &batch.signal, &t.kind, &t.source_id, &t.key],
                );
                if tx.get(&feedback_key)?.is_some() {
                    continue;
                }
                if !["explicit", "cited"].contains(&batch.signal.as_str())
                    || !["page", "link"].contains(&t.kind.as_str())
                    || !(1..=5).contains(&t.rating)
                {
                    return Err(violation("retrieval_feedback", "check constraint"));
                }
                if get_json::<EventRecord>(
                    &*tx,
                    &key(keys::TELEMETRY_RETRIEVAL_EVENT, &[&batch.event_id]),
                )?
                .is_none()
                {
                    return Err(StoreError::new(
                        CONSTRAINT_VIOLATION,
                        "insert or update on table \"retrieval_feedback\" violates foreign key constraint",
                    ));
                }
                let record = FeedbackRecord {
                    client_id: batch.client_id.clone(),
                    rating: t.rating,
                    weight_before: w_eff as f32,
                    weight_after: w1,
                    applied_at: now,
                };
                put_json(tx, &feedback_key, &record)?;
                let stored = match current {
                    None => WeightRecord {
                        weight: w1,
                        content_hash: t.content_hash.clone(),
                        updates: 1,
                        updated_at: now,
                    },
                    Some(w) => {
                        let base = if t.kind == "page" && w.content_hash != t.content_hash {
                            decayed(w.weight)
                        } else {
                            f64::from(w.weight)
                        };
                        // `base + $6::real * (rating - 1) / 4.0 - $6::real * base`, left to right.
                        let moved = base + alpha * f64::from(t.rating - 1) / 4.0 - alpha * base;
                        WeightRecord {
                            weight: clamp01(moved) as f32,
                            content_hash: t.content_hash.clone(),
                            updates: w.updates.saturating_add(1),
                            updated_at: now,
                        }
                    }
                };
                put_json(tx, &weight_key, &stored)?;
                newly.insert(
                    (t.kind.clone(), t.source_id.clone(), t.key.clone()),
                    stored.weight,
                );
            }
            let mut rows: BTreeMap<(String, String, String), Value> = BTreeMap::new();
            for t in &batch.targets {
                let feedback_key = key(
                    keys::TELEMETRY_FEEDBACK,
                    &[&batch.event_id, &batch.signal, &t.kind, &t.source_id, &t.key],
                );
                let Some(f) = get_json::<FeedbackRecord>(&*tx, &feedback_key)? else {
                    continue;
                };
                let id = (t.kind.clone(), t.source_id.clone(), t.key.clone());
                let was_new = newly.get(&id).copied();
                rows.insert(
                    id,
                    json!({
                        "kind": t.kind,
                        "source_id": t.source_id,
                        "key": t.key,
                        "rating": f.rating,
                        "weight_before": real_json(f.weight_before),
                        "weight_after": real_json(was_new.unwrap_or(f.weight_after)),
                        "newly_applied": was_new.is_some(),
                    }),
                );
            }
            Ok(Value::Array(rows.into_values().collect()))
        })
    }

    /// `readFeedbackStatus()`: the counts, the last rating time and the top client's share of the week's explicit
    /// ratings, and the ten lowest and highest page weights (ties by source and key in byte order).
    pub fn read_feedback_status(&self) -> Result<Value> {
        let read = self.read()?;
        let now = self.env.now_micros();
        let events =
            scan_records::<EventRecord>(&*read, &table_prefix(keys::TELEMETRY_RETRIEVAL_EVENT))?
                .len();
        let feedback =
            scan_records::<FeedbackRecord>(&*read, &table_prefix(keys::TELEMETRY_FEEDBACK))?;
        let weights =
            scan_records::<WeightRecord>(&*read, &table_prefix(keys::TELEMETRY_RETRIEVAL_WEIGHT))?;
        let prefix_len = table_prefix(keys::TELEMETRY_FEEDBACK).len();
        let mut explicit = 0;
        let mut cited = 0;
        let mut per_client: BTreeMap<&str, i64> = BTreeMap::new();
        let mut low_ratings: BTreeMap<(String, String), i64> = BTreeMap::new();
        for (k, f) in &feedback {
            let rest = String::from_utf8_lossy(&k[prefix_len..]).into_owned();
            let parts: Vec<&str> = rest.splitn(5, '\0').collect();
            let (signal, kind, source, element) = (parts[1], parts[2], parts[3], parts[4]);
            if signal == "explicit" {
                explicit += 1;
                if f.applied_at > now.saturating_sub(WEEK_US) {
                    *per_client.entry(&f.client_id).or_insert(0) += 1;
                }
            } else {
                cited += 1;
            }
            if kind == "page" && f.rating <= 2 {
                *low_ratings
                    .entry((source.to_string(), element.to_string()))
                    .or_insert(0) += 1;
            }
        }
        let total: i64 = per_client.values().sum();
        let top_share = per_client
            .values()
            .max()
            .filter(|_| total > 0)
            .map(|m| *m as f64 / total as f64);
        let last = feedback.iter().map(|(_, f)| f.applied_at).max();
        let mut pages: Vec<(String, String, f32)> = Vec::new();
        let mut off_neutral = 0;
        for (k, w) in &weights {
            let rest = String::from_utf8_lossy(&k[prefix_len..]).into_owned();
            let parts: Vec<&str> = rest.splitn(3, '\0').collect();
            if (f64::from(w.weight) - 0.5).abs() > 0.01 {
                off_neutral += 1;
            }
            if parts[1] == "page" {
                pages.push((parts[0].to_string(), parts[2].to_string(), w.weight));
            }
        }
        let by_key = |a: &(String, String, f32), b: &(String, String, f32)| {
            a.0.as_bytes()
                .cmp(b.0.as_bytes())
                .then_with(|| a.1.as_bytes().cmp(b.1.as_bytes()))
        };
        let mut lowest: Vec<_> = pages
            .iter()
            .filter(|p| f64::from(p.2) < 0.5)
            .cloned()
            .collect();
        lowest.sort_by(|a, b| a.2.total_cmp(&b.2).then_with(|| by_key(a, b)));
        let mut highest: Vec<_> = pages
            .iter()
            .filter(|p| f64::from(p.2) > 0.5)
            .cloned()
            .collect();
        highest.sort_by(|a, b| b.2.total_cmp(&a.2).then_with(|| by_key(a, b)));
        Ok(json!({
            "counts": {
                "events": events,
                "ratings_explicit": explicit,
                "ratings_cited": cited,
                "weights_total": weights.len(),
                "weights_off_neutral": off_neutral,
                "last_rating_at": last.map(iso),
                "top_client_share_7d": top_share,
            },
            "lowest": lowest.iter().take(10).map(|(s, k, w)| json!({
                "source_id": s,
                "slug": k,
                "weight": real_json(*w),
                "low_ratings": low_ratings.get(&(s.clone(), k.clone())).copied().unwrap_or(0),
            })).collect::<Vec<_>>(),
            "highest": highest.iter().take(10).map(|(s, k, w)| json!({
                "source_id": s,
                "slug": k,
                "weight": real_json(*w),
            })).collect::<Vec<_>>(),
        }))
    }
}

/// `starts_with(key, slug || '|') OR right(key, length(slug) + 1) = '|' || slug`: an edge key names `slug` at either end.
fn edge_names(key: &str, slugs: &[String]) -> bool {
    slugs
        .iter()
        .any(|s| key.starts_with(&format!("{s}|")) || key.ends_with(&format!("|{s}")))
}

/// The retrieval rows of a hard-deleted page's slugs go with it (`scrubPurgedSlugs`, src/core/feedback/store.ts):
/// of `source_id`, the event pages naming a slug, the event links whose target or an edge end is one, and the ratings
/// and weights of a page key or an edge naming one.
pub(crate) fn scrub_purged_slugs(
    tx: &mut dyn crate::kv::KvWrite,
    source_id: &str,
    slugs: &[String],
) -> Result<PurgedFeedbackCounts> {
    let mut counts = PurgedFeedbackCounts::default();
    let mut doomed: Vec<Vec<u8>> = Vec::new();
    for (sub, keep) in [
        (keys::TELEMETRY_RETRIEVAL_EVENT_PAGE, 3usize),
        (keys::TELEMETRY_RETRIEVAL_EVENT_LINK, 4),
        (keys::TELEMETRY_FEEDBACK, 5),
        (keys::TELEMETRY_RETRIEVAL_WEIGHT, 3),
    ] {
        let prefix = table_prefix(sub);
        scan_prefix(&*tx, &prefix, false, &mut |k, _| {
            let rest = String::from_utf8_lossy(&k[prefix.len()..]).into_owned();
            let parts: Vec<&str> = rest.splitn(keep, '\0').collect();
            let gone = match sub {
                // event \0 source \0 slug
                keys::TELEMETRY_RETRIEVAL_EVENT_PAGE => {
                    parts.get(1) == Some(&source_id)
                        && parts.get(2).is_some_and(|s| slugs.iter().any(|x| x == s))
                }
                // event \0 source \0 edge_key \0 to_slug
                keys::TELEMETRY_RETRIEVAL_EVENT_LINK => {
                    parts.get(1) == Some(&source_id)
                        && (parts.get(3).is_some_and(|s| slugs.iter().any(|x| x == s))
                            || parts.get(2).is_some_and(|e| edge_names(e, slugs)))
                }
                // event \0 signal \0 kind \0 source \0 key
                keys::TELEMETRY_FEEDBACK => {
                    parts.get(3) == Some(&source_id)
                        && match (parts.get(2), parts.get(4)) {
                            (Some(&"page"), Some(key)) => slugs.iter().any(|x| x == key),
                            (Some(&"link"), Some(key)) => edge_names(key, slugs),
                            _ => false,
                        }
                }
                // source \0 kind \0 key
                _ => {
                    parts.first() == Some(&source_id)
                        && match (parts.get(1), parts.get(2)) {
                            (Some(&"page"), Some(key)) => slugs.iter().any(|x| x == key),
                            (Some(&"link"), Some(key)) => edge_names(key, slugs),
                            _ => false,
                        }
                }
            };
            if gone {
                doomed.push(k.to_vec());
                *match sub {
                    keys::TELEMETRY_RETRIEVAL_EVENT_PAGE => &mut counts.retrieval_event_pages,
                    keys::TELEMETRY_RETRIEVAL_EVENT_LINK => &mut counts.retrieval_event_links,
                    keys::TELEMETRY_FEEDBACK => &mut counts.retrieval_feedback,
                    _ => &mut counts.retrieval_weights,
                } += 1;
            }
            true
        })?;
    }
    for k in doomed {
        tx.delete(&k)?;
    }
    Ok(counts)
}

/// How many rows of each retrieval store a purge removed, under the names `deletePurgedFeedbackRows` answers them by.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct PurgedFeedbackCounts {
    pub retrieval_event_pages: u64,
    pub retrieval_event_links: u64,
    pub retrieval_feedback: u64,
    pub retrieval_weights: u64,
}

impl Store {
    /// `deletePurgedFeedbackRows` on the retrieval stores: the event pages, event links, ratings and weights of `source_id`
    /// that name one of `slugs`, deleted in one write, each store's count answered. No slug deletes nothing.
    pub fn scrub_purged_feedback_rows(
        &self,
        source_id: &str,
        slugs: &[String],
    ) -> Result<PurgedFeedbackCounts> {
        no_nul("deletePurgedFeedbackRows", &[("sourceId", source_id)])?;
        if slugs.is_empty() {
            return Ok(PurgedFeedbackCounts::default());
        }
        self.write(|tx| scrub_purged_slugs(tx, source_id, slugs))
    }
}

/// The rows of a removed source (`removedSourceScrubCtes`, src/core/engine-sql/sources.ts): its event pages, event
/// links and ratings, and its weights (`retrieval_weights` references `sources(id)` with `ON DELETE CASCADE`). The
/// events themselves have no source and stay.
pub(crate) fn remove_source_rows(tx: &mut dyn crate::kv::KvWrite, source_id: &str) -> Result<()> {
    let mut doomed: Vec<Vec<u8>> = Vec::new();
    for (sub, at) in [
        (keys::TELEMETRY_RETRIEVAL_EVENT_PAGE, 1usize),
        (keys::TELEMETRY_RETRIEVAL_EVENT_LINK, 1),
        (keys::TELEMETRY_FEEDBACK, 3),
        (keys::TELEMETRY_RETRIEVAL_WEIGHT, 0),
    ] {
        let prefix = table_prefix(sub);
        scan_prefix(&*tx, &prefix, false, &mut |k, _| {
            let rest = &k[prefix.len()..];
            if rest.split(|b| *b == 0).nth(at) == Some(source_id.as_bytes()) {
                doomed.push(k.to_vec());
            }
            true
        })?;
    }
    for k in doomed {
        tx.delete(&k)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pages::{PageInput, PutPageOptions};

    fn rate(store: &Store, event: &str, alpha: f32, rating: i32) -> Value {
        let batch = RatingBatchInput {
            event_id: event.into(),
            client_id: "c".into(),
            signal: "explicit".into(),
            alpha,
            targets: vec![RatingTargetInput {
                kind: "page".into(),
                source_id: "default".into(),
                key: "notes/a".into(),
                rating,
                content_hash: None,
            }],
        };
        store.apply_retrieval_ratings(&batch).unwrap()
    }

    /// `LEAST(1, GREATEST(0, NaN))` is 1 in Postgres: it orders NaN above every number, so `GREATEST(0, NaN)` is NaN
    /// and `LEAST(1, NaN)` is 1. `alpha` of `+Infinity` (a `real` Postgres takes) makes `inf - inf` in the update.
    #[test]
    fn a_nan_weight_clamps_to_one_as_postgres_does_and_the_store_still_reads() {
        assert_eq!(clamp01(f64::NAN), 1.0);
        assert_eq!(clamp01(f64::INFINITY), 1.0);
        assert_eq!(clamp01(f64::NEG_INFINITY), 0.0);
        assert_eq!(clamp01(0.25), 0.25);

        let store = crate::test_support::store();
        let input: PageInput =
            serde_json::from_value(json!({ "type": "note", "title": "A", "compiled_truth": "a" }))
                .unwrap();
        store
            .put_page("notes/a", &input, &PutPageOptions::default())
            .unwrap();
        let events: Vec<RetrievalEventInput> =
            serde_json::from_value(json!(["e1", "e2", "e3"].map(|id| json!({
                "id": id, "client_id": "c", "op": "search",
                "pages": [{ "source_id": "default", "slug": "notes/a", "content_hash": null,
                            "rank": 1, "cited": false }],
            }))))
            .unwrap();
        store.insert_retrieval_events(&events).unwrap();
        // The weight is 0.5 (alpha 0 moves nothing); then `0.5 + inf * 4 / 4 - inf * 0.5` is `inf - inf`.
        assert_eq!(rate(&store, "e1", 0.0, 5)[0]["weight_after"], 0.5);
        assert_eq!(rate(&store, "e2", f32::INFINITY, 5)[0]["weight_after"], 1.0);
        assert_eq!(rate(&store, "e3", f32::INFINITY, 5)[0]["weight_after"], 1.0);
        let status = store.read_feedback_status().unwrap();
        assert_eq!(status["highest"][0]["weight"], 1.0, "{status}");
    }
}

/// The retrieval rows an inventory purge probe searches. The records' keys contain every column that a receipt or
/// inventory probe uses; fields kept only in the value are NULL here and therefore cannot be false-positive matches.
pub(crate) fn purge_probe_rows(
    read: &dyn KvRead,
    table: &str,
) -> Result<Vec<crate::facts::purge_probe::ProbeRow>> {
    use crate::facts::purge_probe::{ProbeCell, ProbeRow};
    let (sub, parts) = match table {
        "retrieval_event_pages" => (keys::TELEMETRY_RETRIEVAL_EVENT_PAGE, 3),
        "retrieval_event_links" => (keys::TELEMETRY_RETRIEVAL_EVENT_LINK, 4),
        "retrieval_feedback" => (keys::TELEMETRY_FEEDBACK, 5),
        "retrieval_weights" => (keys::TELEMETRY_RETRIEVAL_WEIGHT, 3),
        _ => return Ok(Vec::new()),
    };
    let prefix = table_prefix(sub);
    let mut rows = Vec::new();
    scan_prefix(read, &prefix, false, &mut |key, _| {
        let key = String::from_utf8_lossy(&key[prefix.len()..]);
        let p: Vec<&str> = key.splitn(parts, '\0').collect();
        let row = match sub {
            keys::TELEMETRY_RETRIEVAL_EVENT_PAGE => ProbeRow {
                source_id: Some(p[1].into()),
                cells: vec![
                    ("event_id", ProbeCell::text(p[0])),
                    ("source_id", ProbeCell::text(p[1])),
                    ("slug", ProbeCell::text(p[2])),
                    ("content_hash", ProbeCell::Null),
                ],
            },
            keys::TELEMETRY_RETRIEVAL_EVENT_LINK => ProbeRow {
                source_id: Some(p[1].into()),
                cells: vec![
                    ("event_id", ProbeCell::text(p[0])),
                    ("source_id", ProbeCell::text(p[1])),
                    ("edge_key", ProbeCell::text(p[2])),
                    ("to_slug", ProbeCell::text(p[3])),
                ],
            },
            keys::TELEMETRY_FEEDBACK => ProbeRow {
                source_id: Some(p[3].into()),
                cells: vec![
                    ("event_id", ProbeCell::text(p[0])),
                    ("signal", ProbeCell::text(p[1])),
                    ("element_kind", ProbeCell::text(p[2])),
                    ("source_id", ProbeCell::text(p[3])),
                    ("element_key", ProbeCell::text(p[4])),
                    ("client_id", ProbeCell::Null),
                ],
            },
            _ => ProbeRow {
                source_id: Some(p[0].into()),
                cells: vec![
                    ("source_id", ProbeCell::text(p[0])),
                    ("element_kind", ProbeCell::text(p[1])),
                    ("element_key", ProbeCell::text(p[2])),
                    ("content_hash", ProbeCell::Null),
                ],
            },
        };
        rows.push(row);
        true
    })?;
    Ok(rows)
}

/// `slug_key` receipt probes of the retrieval tables, whose key fields match the SQL predicates exactly.
pub(crate) fn count_for_purge_slug(
    read: &dyn KvRead,
    table: &str,
    source_id: &str,
    slug: &str,
) -> Result<usize> {
    let (sub, parts) = match table {
        "retrieval_event_pages" => (keys::TELEMETRY_RETRIEVAL_EVENT_PAGE, 3),
        "retrieval_event_links" => (keys::TELEMETRY_RETRIEVAL_EVENT_LINK, 4),
        "retrieval_feedback" => (keys::TELEMETRY_FEEDBACK, 5),
        "retrieval_weights" => (keys::TELEMETRY_RETRIEVAL_WEIGHT, 3),
        _ => return Ok(0),
    };
    let prefix = table_prefix(sub);
    let mut total = 0;
    scan_prefix(read, &prefix, false, &mut |key, _| {
        let key = String::from_utf8_lossy(&key[prefix.len()..]);
        let p: Vec<&str> = key.splitn(parts, '\0').collect();
        let matched = match sub {
            keys::TELEMETRY_RETRIEVAL_EVENT_PAGE => p[1] == source_id && p[2] == slug,
            keys::TELEMETRY_RETRIEVAL_EVENT_LINK => {
                p[1] == source_id && (p[3] == slug || edge_names(p[2], &[slug.to_string()]))
            }
            keys::TELEMETRY_FEEDBACK => {
                p[3] == source_id
                    && ((p[2] == "page" && p[4] == slug)
                        || (p[2] == "link" && edge_names(p[4], &[slug.to_string()])))
            }
            _ => {
                p[0] == source_id
                    && ((p[1] == "page" && p[2] == slug)
                        || (p[1] == "link" && edge_names(p[2], &[slug.to_string()])))
            }
        };
        total += usize::from(matched);
        true
    })?;
    Ok(total)
}
