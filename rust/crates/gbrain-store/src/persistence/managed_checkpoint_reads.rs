//! The managed-sync and checkpoint reads of `src/core/engine-sql/doctor-checkpoints.ts` that a Rust brain
//! answers from the checkpoint rows it keeps (rust/docs/store/cli-reads-doctor-checkpoints.md): the purge parks,
//! the unfinished managed-sync cursors, their pass stops, backlog headers and pass rows, the sources blocked
//! at their checkpoint step, and the held managed atoms. (`listOpenIdentityDowngrades` is the identity-downgrade
//! read in `identity_downgrade.rs` under another op.)
//!
//! Each read evaluates its Postgres statement over the `op_checkpoints` parents (`op_checkpoint.rs`), the source
//! records and the page records. Text keys sort in byte order, and the two ordered statements here that the engine-sql file
//! changed (`listHeldManagedAtomRows` by request id) say `COLLATE "C"` so Postgres agrees. Statements with no `ORDER BY` answer in
//! fingerprint (or source id) byte order here, which any order of theirs includes.

use super::diagnostic_checkpoints::{first, first_text, source_incarnations};
use super::json_text;
use super::op_checkpoint::{list_op_checkpoint_records_in, read_op_checkpoint_record_in};
use crate::Store;
use crate::env::{Env, iso};
use crate::error::Result;
use crate::kv::KvRead;
use crate::pages::{read_page, read_page_by_id};
use crate::sources::all_sources;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap};

/// The op's rows as `(fingerprint, whole row)`, in fingerprint byte order.
fn rows_of(read: &dyn KvRead, op: &str) -> Result<Vec<Value>> {
    match list_op_checkpoint_records_in(read, op)? {
        Value::Array(rows) => Ok(rows),
        _ => Ok(Vec::new()),
    }
}

fn fingerprint(row: &Value) -> &str {
    row.get("fingerprint")
        .and_then(Value::as_str)
        .unwrap_or_default()
}

fn stamp_us(row: &Value) -> i64 {
    row.get("updated_at_us")
        .and_then(Value::as_i64)
        .unwrap_or_default()
}

fn stamp(row: &Value) -> Value {
    row.get("updated_at").cloned().unwrap_or(Value::Null)
}

/// `COALESCE(x.completed_keys->0->>'done','false') <> 'true'`.
fn unfinished(row: &Value) -> bool {
    first_text(row, "done").as_deref() != Some("true")
}

/// `$n::text[] IS NULL OR id = ANY($n::text[])`.
fn wanted(source_ids: Option<&[String]>, id: &str) -> bool {
    source_ids.is_none_or(|ids| ids.iter().any(|s| s == id))
}

/// The engine clock as `read_op_checkpoint_record_in` prints a stamp (ISO, milliseconds).
fn clock(env: &dyn Env) -> String {
    let full = iso(env.now_micros());
    format!("{}Z", &full[..full.len() - 4])
}

/// `listPurgeParks(op)`: `{ fingerprint, park }` of each `op` row whose page (the record's source and slug) is
/// soft-deleted at the microsecond the record names, by fingerprint.
pub(crate) fn list_purge_parks_in(read: &dyn KvRead, op: &str) -> Result<Value> {
    let mut out = Vec::new();
    for row in rows_of(read, op)? {
        let (Some(source), Some(slug), Some(deleted_us)) = (
            first_text(&row, "source_id"),
            first_text(&row, "slug"),
            first_text(&row, "deleted_us"),
        ) else {
            continue;
        };
        let Some(at) = read_page(read, &source, &slug)?.and_then(|p| p.deleted_at_us) else {
            continue;
        };
        if at.to_string() == deleted_us {
            out.push(json!({
                "fingerprint": fingerprint(&row),
                "park": first(&row).cloned().unwrap_or(Value::Null),
            }));
        }
    }
    Ok(Value::Array(out))
}

/// The fingerprints of `managed-sync` cursors that are not done and have no failure row written before them.
pub(crate) fn list_unfinished_managed_sync_cursors_in(read: &dyn KvRead) -> Result<Value> {
    let failures: HashMap<String, i64> = rows_of(read, "managed-sync-failure")?
        .iter()
        .map(|f| (fingerprint(f).to_owned(), stamp_us(f)))
        .collect();
    Ok(Value::Array(
        rows_of(read, "managed-sync")?
            .iter()
            .filter(|c| unfinished(c))
            // `f.updated_at IS NULL OR f.updated_at >= c.updated_at`
            .filter(|c| {
                failures
                    .get(fingerprint(c))
                    .is_none_or(|f| *f >= stamp_us(c))
            })
            .map(|c| Value::String(fingerprint(c).to_owned()))
            .collect(),
    ))
}

/// `listManagedSyncPassStops(sourceIds)`: `{ fingerprint, updated_at, failure }` of each failure row of a live
/// source incarnation that has no cursor row.
pub(crate) fn list_managed_sync_pass_stops_in(
    read: &dyn KvRead,
    source_ids: Option<&[String]>,
) -> Result<Value> {
    let sources = source_incarnations(read)?;
    let cursors: BTreeSet<String> = rows_of(read, "managed-sync")?
        .iter()
        .map(|c| fingerprint(c).to_owned())
        .collect();
    let mut out = Vec::new();
    for f in rows_of(read, "managed-sync-failure")? {
        let (Some(source), Some(incarnation)) = (
            first_text(&f, "source_id"),
            first_text(&f, "source_incarnation"),
        ) else {
            continue;
        };
        if sources
            .get(&source)
            .is_none_or(|(inc, _)| *inc != incarnation)
            || !wanted(source_ids, &source)
            || cursors.contains(fingerprint(&f))
        {
            continue;
        }
        out.push(json!({
            "fingerprint": fingerprint(&f),
            "updated_at": stamp(&f),
            "failure": first(&f).cloned().unwrap_or(Value::Null),
        }));
    }
    Ok(Value::Array(out))
}

/// The headers of unfinished `managed-sync` cursors that name a registered source at its current incarnation
/// (or record none).
pub(crate) fn list_managed_sync_backlog_headers_in(read: &dyn KvRead) -> Result<Value> {
    let sources = source_incarnations(read)?;
    let mut out = Vec::new();
    for c in rows_of(read, "managed-sync")? {
        if !unfinished(&c) {
            continue;
        }
        let Some(source) = first_text(&c, "sourceId") else {
            continue;
        };
        let Some((current, _)) = sources.get(&source) else {
            continue;
        };
        if first_text(&c, "incarnation").is_none_or(|i| i == *current) {
            out.push(first(&c).cloned().unwrap_or(Value::Null));
        }
    }
    Ok(Value::Array(out))
}

/// `readManagedSyncPassRow(op, fingerprint)`: `{ value, updated_at, read_at }`, or null.
pub(crate) fn read_managed_sync_pass_row_in(
    read: &dyn KvRead,
    env: &dyn Env,
    op: &str,
    fingerprint: &str,
) -> Result<Value> {
    let row = read_op_checkpoint_record_in(read, env, op, fingerprint, None)?;
    if row.is_null() {
        return Ok(Value::Null);
    }
    Ok(json!({
        "value": row.get("completed_keys").and_then(|k| k.get(0)).cloned().unwrap_or(Value::Null),
        "updated_at": row.get("updated_at").cloned().unwrap_or(Value::Null),
        "read_at": clock(env),
    }))
}

/// `listLiveManagedSyncPassRows(op, sourceIds)`: `{ source_id, value, updated_at, read_at }` of each source whose
/// current incarnation has a row `<id>:<incarnation>` under `op`, by source id.
pub(crate) fn list_live_managed_sync_pass_rows_in(
    read: &dyn KvRead,
    env: &dyn Env,
    op: &str,
    source_ids: Option<&[String]>,
) -> Result<Value> {
    let rows: HashMap<String, Value> = rows_of(read, op)?
        .into_iter()
        .map(|r| (fingerprint(&r).to_owned(), r))
        .collect();
    let read_at = clock(env);
    let mut sources = all_sources(read)?;
    sources.sort_by(|a, b| a.id.as_bytes().cmp(b.id.as_bytes()));
    Ok(Value::Array(
        sources
            .iter()
            .filter(|s| wanted(source_ids, &s.id))
            .filter_map(|s| {
                let row = rows.get(&format!("{}:{}", s.id, s.incarnation))?;
                Some(json!({
                    "source_id": s.id,
                    "value": first(row).cloned().unwrap_or(Value::Null),
                    "updated_at": stamp(row),
                    "read_at": read_at,
                }))
            })
            .collect(),
    ))
}

/// `listCheckpointBlockedSources(sourceIds)`: the distinct non-archived sources with an unfinished `managed-sync`
/// cursor whose pending intent is `managed_sync_checkpoint`, by source id.
pub(crate) fn list_checkpoint_blocked_sources_in(
    read: &dyn KvRead,
    source_ids: Option<&[String]>,
) -> Result<Value> {
    let sources = source_incarnations(read)?;
    let mut out = BTreeSet::new();
    for c in rows_of(read, "managed-sync")? {
        let Some(source) = first_text(&c, "sourceId") else {
            continue;
        };
        let at_checkpoint = json_text(
            first(&c)
                .and_then(|h| h.get("pending"))
                .and_then(|p| p.get("intent"))
                .and_then(|i| i.get("kind")),
        )
        .as_deref()
            == Some("managed_sync_checkpoint");
        if at_checkpoint
            && unfinished(&c)
            && sources.get(&source).is_some_and(|(_, archived)| !archived)
            && wanted(source_ids, &source)
        {
            out.insert(source);
        }
    }
    Ok(Value::Array(out.into_iter().map(Value::String).collect()))
}

/// `listHeldManagedAtomRows(sourceIds, excludedRole)`: one row per request of the held `managed-atoms` rows of a
/// source's current incarnation that no later row of the same content completed, the earliest row of a request.
pub(crate) fn list_held_managed_atom_rows_in(
    read: &dyn KvRead,
    source_ids: Option<&[String]>,
    excluded_role: &str,
) -> Result<Value> {
    let sources: HashMap<String, crate::sources::SourceRecord> = all_sources(read)?
        .into_iter()
        .map(|s| (s.id.clone(), s))
        .collect();
    let rows = rows_of(read, "managed-atoms")?;
    // The rows that completed their content: no `failure`, by (source, incarnation, kind, key, content hash).
    let mut done: BTreeSet<(String, String, String, String, String)> = BTreeSet::new();
    for ac in &rows {
        if first_text(ac, "failure").is_some() {
            continue;
        }
        let (Some(source), Some(inc), Some(kind), Some(hash)) = (
            first_text(ac, "sourceId"),
            first_text(ac, "incarnation"),
            first_text(ac, "kind"),
            first_text(ac, "contentHash"),
        ) else {
            continue;
        };
        let key = first_text(ac, if kind == "page" { "pageId" } else { "locator" });
        if let Some(key) = key {
            done.insert((source, inc, kind, key, hash));
        }
    }
    // (requestId, updated_at_us) -> the row; the first of each request in that order is kept.
    let mut kept: BTreeMap<(bool, Option<String>, i64), Value> = BTreeMap::new();
    for h in &rows {
        if first_text(h, "held").as_deref() != Some("true") {
            continue;
        }
        let Some(source) = first_text(h, "sourceId").and_then(|id| sources.get(&id)) else {
            continue;
        };
        if first_text(h, "incarnation").as_deref() != Some(source.incarnation.as_str())
            || !wanted(source_ids, &source.id)
            || json_text(source.config.get("role")).as_deref() == Some(excluded_role)
        {
            continue;
        }
        let kind = first_text(h, "kind");
        let hash = first_text(h, "contentHash");
        // `kind <> 'page' OR EXISTS (the live page)`: only a row that is not a page row needs no page.
        if !matches!(kind.as_deref(), Some(k) if k != "page") {
            let live = first_text(h, "pageId")
                .and_then(|id| id.parse::<u64>().ok().filter(|n| n.to_string() == id))
                .map(|id| read_page_by_id(read, id))
                .transpose()?
                .flatten()
                .is_some_and(|p| {
                    p.source_id == source.id
                        && p.deleted_at_us.is_none()
                        && p.content_hash.is_some()
                        && p.content_hash == hash
                });
            if !live {
                continue;
            }
        }
        if let (Some(kind), Some(hash)) = (&kind, &hash) {
            let key = first_text(h, if kind == "page" { "pageId" } else { "locator" });
            if key.is_some_and(|key| {
                done.contains(&(
                    source.id.clone(),
                    source.incarnation.clone(),
                    kind.clone(),
                    key,
                    hash.clone(),
                ))
            }) {
                continue;
            }
        }
        let request = first_text(h, "requestId");
        // `ORDER BY requestId, updated_at`: a missing request id sorts last; ties keep fingerprint order.
        let slot = (request.is_none(), request, stamp_us(h));
        kept.entry(slot).or_insert_with(|| {
            json!({
                "source_id": source.id,
                "kind": first_text(h, "kind"),
                "locator": first_text(h, "locator"),
                "request_id": first_text(h, "requestId"),
                "failure": first_text(h, "failure"),
                "attempts": first_text(h, "attempts"),
                "held_at": stamp(h),
            })
        });
    }
    let mut seen = BTreeSet::new();
    Ok(Value::Array(
        kept.into_iter()
            .filter(|((_, request, _), _)| seen.insert(request.clone()))
            .map(|(_, row)| row)
            .collect(),
    ))
}

impl Store {
    /// `listPurgeParks(op)`.
    pub fn list_purge_parks(&self, op: &str) -> Result<Value> {
        list_purge_parks_in(&*self.read()?, op)
    }

    /// `listUnfinishedManagedSyncCursors()`.
    pub fn list_unfinished_managed_sync_cursors(&self) -> Result<Value> {
        list_unfinished_managed_sync_cursors_in(&*self.read()?)
    }

    /// `listManagedSyncPassStops(sourceIds)`.
    pub fn list_managed_sync_pass_stops(&self, source_ids: Option<&[String]>) -> Result<Value> {
        list_managed_sync_pass_stops_in(&*self.read()?, source_ids)
    }

    /// `listManagedSyncBacklogHeaders()`.
    pub fn list_managed_sync_backlog_headers(&self) -> Result<Value> {
        list_managed_sync_backlog_headers_in(&*self.read()?)
    }

    /// `readManagedSyncPassRow(op, fingerprint)`.
    pub fn read_managed_sync_pass_row(&self, op: &str, fingerprint: &str) -> Result<Value> {
        read_managed_sync_pass_row_in(&*self.read()?, &*self.env, op, fingerprint)
    }

    /// `listLiveManagedSyncPassRows(op, sourceIds)`.
    pub fn list_live_managed_sync_pass_rows(
        &self,
        op: &str,
        source_ids: Option<&[String]>,
    ) -> Result<Value> {
        list_live_managed_sync_pass_rows_in(&*self.read()?, &*self.env, op, source_ids)
    }

    /// `listCheckpointBlockedSources(sourceIds)`.
    pub fn list_checkpoint_blocked_sources(&self, source_ids: Option<&[String]>) -> Result<Value> {
        list_checkpoint_blocked_sources_in(&*self.read()?, source_ids)
    }

    /// `listHeldManagedAtomRows(sourceIds, excludedRole)`.
    pub fn list_held_managed_atom_rows(
        &self,
        source_ids: Option<&[String]>,
        excluded_role: &str,
    ) -> Result<Value> {
        list_held_managed_atom_rows_in(&*self.read()?, source_ids, excluded_role)
    }
}
