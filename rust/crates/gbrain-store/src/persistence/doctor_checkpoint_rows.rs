//! The doctor's managed-sync, purge, atom and re-chunk checkpoint reads
//! (`src/core/engine-sql/doctor-checkpoints.ts`; rust/docs/store/cli-reads-doctor-checkpoints.md):
//! `listPurgeParks`, `listUnfinishedManagedSyncCursors`, `listManagedSyncPassStops`,
//! `listManagedSyncBacklogHeaders`, `readManagedSyncPassRow`, `listLiveManagedSyncPassRows`,
//! `listCheckpointBlockedSources`, `listHeldManagedAtomRows` and `listCredentialResealHoldRows`.
//!
//! Each evaluates its statement over the `op_checkpoints` parents (`op_checkpoint.rs`), the page
//! records and the source records. Postgres gives most of these lists no order; they come back in
//! fingerprint byte order, which is `COLLATE "C"`. `updated_at` and `read_at` are full-microsecond
//! UTC text. A hold whose `page_id` is not an integer would fail the statement's `::int` cast;
//! here it names no page.

use super::HousekeepingRow;
use super::op_checkpoint::{list_op_checkpoint_records_in, parent_key};
use crate::Store;
use crate::chunks::segmented;
use crate::cli_reads::pg_text::jsonb_text;
use crate::env::{iso, transaction_clock};
use crate::error::Result;
use crate::get_json;
use crate::kv::KvRead;
use crate::pages::{PageRecord, read_page, read_page_by_id};
use crate::sources::{SourceRecord, all_sources};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap};

const MANAGED_SYNC_OP: &str = "managed-sync";
const MANAGED_SYNC_FAILURE_OP: &str = "managed-sync-failure";
const MANAGED_ATOMS_OP: &str = "managed-atoms";
const CREDENTIAL_RESEAL_HOLD_OP: &str = "credential-reseal-hold";

/// One checkpoint parent: its fingerprint, `completed_keys->0` and update time.
struct Row {
    fingerprint: String,
    /// `completed_keys->0`; `None` for an empty list (SQL NULL).
    first: Option<Value>,
    updated_us: i64,
}

impl Row {
    /// `completed_keys->0->>'name'`.
    fn text(&self, name: &str) -> Option<String> {
        self.first
            .as_ref()
            .and_then(|record| record.get(name))
            .and_then(value_text)
    }
}

/// `->>`: a string as stored, any other value as its jsonb text, none for null.
fn value_text(value: &Value) -> Option<String> {
    match value {
        Value::Null => None,
        Value::String(s) => Some(s.clone()),
        other => Some(jsonb_text(other)),
    }
}

/// Both sides present and equal: SQL `=` over nullable text.
fn same(a: &Option<String>, b: &Option<String>) -> bool {
    matches!((a, b), (Some(x), Some(y)) if x == y)
}

fn rows(read: &dyn KvRead, op: &str) -> Result<Vec<Row>> {
    let Value::Array(parents) = list_op_checkpoint_records_in(read, op)? else {
        return Ok(Vec::new());
    };
    Ok(parents
        .into_iter()
        .map(|parent| Row {
            fingerprint: parent["fingerprint"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
            first: parent["completed_keys"].get(0).cloned(),
            updated_us: parent["updated_at_us"].as_i64().unwrap_or_default(),
        })
        .collect())
}

/// The unfinished cursors: `COALESCE(completed_keys->0->>'done', 'false') <> 'true'`.
fn unfinished_cursors(read: &dyn KvRead) -> Result<Vec<Row>> {
    Ok(rows(read, MANAGED_SYNC_OP)?
        .into_iter()
        .filter(|row| row.text("done").as_deref() != Some("true"))
        .collect())
}

fn wanted(source_ids: Option<&[String]>, id: &str) -> bool {
    source_ids.is_none_or(|ids| ids.iter().any(|want| want == id))
}

fn sources_by_id(read: &dyn KvRead) -> Result<HashMap<String, SourceRecord>> {
    Ok(all_sources(read)?
        .into_iter()
        .map(|s| (s.id.clone(), s))
        .collect())
}

/// `listPurgeParks(op)`: `{ fingerprint, park }` of each `op` record whose page (`source_id`, `slug`)
/// is a tombstone deleted at the record's `deleted_us`, in fingerprint byte order.
pub(crate) fn list_purge_parks_in(read: &dyn KvRead, op: &str) -> Result<Value> {
    let mut out = Vec::new();
    for row in rows(read, op)? {
        let (Some(source), Some(slug), Some(recorded)) = (
            row.text("source_id"),
            row.text("slug"),
            row.text("deleted_us"),
        ) else {
            continue;
        };
        let live = read_page(read, &source, &slug)?
            .and_then(|page| page.deleted_at_us)
            .is_some_and(|us| us.to_string() == recorded);
        if live {
            out.push(json!({ "fingerprint": row.fingerprint, "park": row.first }));
        }
    }
    Ok(Value::Array(out))
}

/// `listUnfinishedManagedSyncCursors()`: the fingerprints of unfinished cursors with no failure row
/// written before them.
pub(crate) fn list_unfinished_managed_sync_cursors_in(read: &dyn KvRead) -> Result<Value> {
    let failures: HashMap<String, i64> = rows(read, MANAGED_SYNC_FAILURE_OP)?
        .into_iter()
        .map(|row| (row.fingerprint, row.updated_us))
        .collect();
    Ok(Value::Array(
        unfinished_cursors(read)?
            .into_iter()
            .filter(|row| {
                failures
                    .get(&row.fingerprint)
                    .is_none_or(|failed| *failed >= row.updated_us)
            })
            .map(|row| Value::String(row.fingerprint))
            .collect(),
    ))
}

/// `listManagedSyncPassStops(sourceIds)`: the failure rows of live source incarnations that have no
/// cursor row, as `{ fingerprint, updated_at, failure }`.
pub(crate) fn list_managed_sync_pass_stops_in(
    read: &dyn KvRead,
    source_ids: Option<&[String]>,
) -> Result<Value> {
    let sources = sources_by_id(read)?;
    let cursors: BTreeSet<String> = rows(read, MANAGED_SYNC_OP)?
        .into_iter()
        .map(|row| row.fingerprint)
        .collect();
    let mut out = Vec::new();
    for row in rows(read, MANAGED_SYNC_FAILURE_OP)? {
        let (Some(id), Some(incarnation)) = (row.text("source_id"), row.text("source_incarnation"))
        else {
            continue;
        };
        let live = sources
            .get(&id)
            .is_some_and(|s| s.incarnation == incarnation);
        if !live || !wanted(source_ids, &id) || cursors.contains(&row.fingerprint) {
            continue;
        }
        out.push(json!({
            "fingerprint": row.fingerprint,
            "updated_at": iso(row.updated_us),
            "failure": row.first,
        }));
    }
    Ok(Value::Array(out))
}

/// `listManagedSyncBacklogHeaders()`: the first record of each unfinished cursor of a registered
/// source (at its current incarnation, or one that recorded none).
pub(crate) fn list_managed_sync_backlog_headers_in(read: &dyn KvRead) -> Result<Value> {
    let sources = sources_by_id(read)?;
    let mut out = Vec::new();
    for row in unfinished_cursors(read)? {
        let Some(source) = row.text("sourceId").and_then(|id| sources.get(&id)) else {
            continue;
        };
        if row
            .text("incarnation")
            .is_none_or(|incarnation| incarnation == source.incarnation)
        {
            out.push(row.first.unwrap_or(Value::Null));
        }
    }
    Ok(Value::Array(out))
}

/// The time the reads below report as the engine clock: the transaction's, else now.
fn read_clock(store: &Store) -> String {
    iso(transaction_clock::transaction_now().unwrap_or_else(|| store.env.now_micros()))
}

/// `{ value, updated_at, read_at }` of one parent.
fn pass_row(row: &HousekeepingRow, read_at: &str) -> Value {
    json!({
        "value": row.completed_keys.get(0).cloned().unwrap_or(Value::Null),
        "updated_at": iso(row.updated_at_us),
        "read_at": read_at,
    })
}

/// `listCheckpointBlockedSources(sourceIds)`: the sources, not archived, whose unfinished cursor
/// waits at its checkpoint step, each once.
pub(crate) fn list_checkpoint_blocked_sources_in(
    read: &dyn KvRead,
    source_ids: Option<&[String]>,
) -> Result<Value> {
    let sources = sources_by_id(read)?;
    let mut out = BTreeSet::new();
    for row in unfinished_cursors(read)? {
        let kind = row
            .first
            .as_ref()
            .and_then(|r| r.get("pending")?.get("intent")?.get("kind"))
            .and_then(value_text);
        let Some(id) = row.text("sourceId") else {
            continue;
        };
        let open = sources.get(&id).is_some_and(|s| !s.archived);
        if kind.as_deref() == Some("managed_sync_checkpoint") && open && wanted(source_ids, &id) {
            out.insert(id);
        }
    }
    Ok(Value::Array(out.into_iter().map(Value::String).collect()))
}

/// A live `managed-atoms` page record's page: the record names a live page of `source` by id with
/// the record's content hash.
fn atom_page_is_live(read: &dyn KvRead, row: &Row, source: &SourceRecord) -> Result<bool> {
    let Some(id) = row.text("pageId").and_then(|text| {
        let id = text.parse::<u64>().ok()?;
        (id.to_string() == text).then_some(id)
    }) else {
        return Ok(false);
    };
    Ok(read_page_by_id(read, id)?.is_some_and(|page| {
        page.source_id == source.id
            && page.deleted_at_us.is_none()
            && same(&page.content_hash, &row.text("contentHash"))
    }))
}

/// Whether a failure-free `managed-atoms` row completed the same item at the same content as `held`.
fn completed_since(all: &[Row], held: &Row, source: &SourceRecord) -> bool {
    let is_page = held.text("kind").as_deref() == Some("page");
    let item = if is_page { "pageId" } else { "locator" };
    all.iter().any(|ac| {
        ac.text("failure").is_none()
            && ac.text("sourceId").as_deref() == Some(source.id.as_str())
            && ac.text("incarnation").as_deref() == Some(source.incarnation.as_str())
            && same(&ac.text("kind"), &held.text("kind"))
            && same(&ac.text(item), &held.text(item))
            && same(&ac.text("contentHash"), &held.text("contentHash"))
    })
}

/// `listHeldManagedAtomRows(sourceIds, excludedRole)`: the held `managed-atoms` rows of the sources'
/// current incarnations (other than role `excluded_role`) whose page is still live at the held hash
/// and that no later run completed; the oldest of each request, as text columns plus `held_at`.
pub(crate) fn list_held_managed_atom_rows_in(
    read: &dyn KvRead,
    source_ids: Option<&[String]>,
    excluded_role: &str,
) -> Result<Value> {
    let sources = sources_by_id(read)?;
    let all = rows(read, MANAGED_ATOMS_OP)?;
    // `DISTINCT ON (requestId)` with `ORDER BY requestId, updated_at`: the earliest of each request
    // id; rows with no request id are one group, last.
    let mut oldest: BTreeMap<Option<String>, (i64, usize)> = BTreeMap::new();
    for (at, held) in all.iter().enumerate() {
        if held.text("held").as_deref() != Some("true") {
            continue;
        }
        let (Some(id), Some(incarnation)) = (held.text("sourceId"), held.text("incarnation"))
        else {
            continue;
        };
        let Some(source) = sources.get(&id).filter(|s| s.incarnation == incarnation) else {
            continue;
        };
        let role = source.config.get("role").and_then(value_text);
        if !wanted(source_ids, &id) || role.as_deref() == Some(excluded_role) {
            continue;
        }
        let other_kind = held.text("kind").is_some_and(|kind| kind != "page");
        if !(other_kind || atom_page_is_live(read, held, source)?)
            || completed_since(&all, held, source)
        {
            continue;
        }
        let request = held.text("requestId");
        let entry = oldest.entry(request).or_insert((held.updated_us, at));
        if held.updated_us < entry.0 {
            *entry = (held.updated_us, at);
        }
    }
    let mut keyed: Vec<_> = oldest.into_iter().collect();
    // Rows with a request id by id in byte order, then the rows with none.
    keyed.sort_by(|a, b| match (&a.0, &b.0) {
        (Some(x), Some(y)) => x.as_bytes().cmp(y.as_bytes()),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => std::cmp::Ordering::Equal,
    });
    Ok(Value::Array(
        keyed
            .into_iter()
            .map(|(request, (updated_us, at))| {
                let held = &all[at];
                json!({
                    "source_id": held.text("sourceId"),
                    "kind": held.text("kind"),
                    "locator": held.text("locator"),
                    "request_id": request,
                    "failure": held.text("failure"),
                    "attempts": held.text("attempts"),
                    "held_at": iso(updated_us),
                })
            })
            .collect(),
    ))
}

/// Whether a re-chunk hold still applies to `page` at chunker generation `producer`.
fn reseal_hold_applies(row: &Row, page: &PageRecord, producer: &str) -> bool {
    page.deleted_at_us.is_none()
        && row.text("revision").as_deref() == Some(page.knowledge_revision.as_str())
        && row.text("producer").as_deref() == Some(producer)
        && page.text_projection_revision.as_deref() != Some(page.knowledge_revision.as_str())
}

/// `listCredentialResealHoldRows(producer, sourceIds)`: `{ hold, segmented }` of each re-chunk hold
/// whose page is live, unsealed, at the held revision and chunker generation, oldest page first.
pub(crate) fn list_credential_reseal_hold_rows_in(
    read: &dyn KvRead,
    producer: &str,
    source_ids: Option<&[String]>,
) -> Result<Value> {
    let mut held: Vec<(u64, Value)> = Vec::new();
    for row in rows(read, CREDENTIAL_RESEAL_HOLD_OP)? {
        let Some(id) = row
            .text("page_id")
            .and_then(|text| text.parse::<u64>().ok())
        else {
            continue;
        };
        let Some(page) = read_page_by_id(read, id)? else {
            continue;
        };
        if !reseal_hold_applies(&row, &page, producer) || !wanted(source_ids, &page.source_id) {
            continue;
        }
        held.push((
            id,
            json!({ "hold": row.first, "segmented": segmented(&page) }),
        ));
    }
    held.sort_by_key(|(id, _)| *id);
    Ok(Value::Array(held.into_iter().map(|(_, row)| row).collect()))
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

    /// `readManagedSyncPassRow(op, fingerprint)`: `{ value, updated_at, read_at }`, or null with no row.
    pub fn read_managed_sync_pass_row(&self, op: &str, fingerprint: &str) -> Result<Value> {
        if op.contains('\0') || fingerprint.contains('\0') {
            return Ok(Value::Null);
        }
        let row: Option<HousekeepingRow> = get_json(&*self.read()?, &parent_key(op, fingerprint)?)?;
        Ok(row.map_or(Value::Null, |row| pass_row(&row, &read_clock(self))))
    }

    /// `listLiveManagedSyncPassRows(op, sourceIds)`: of every source (archived too) the `op` row of
    /// its current incarnation, as `{ source_id, value, updated_at, read_at }`.
    pub fn list_live_managed_sync_pass_rows(
        &self,
        op: &str,
        source_ids: Option<&[String]>,
    ) -> Result<Value> {
        let read = self.read()?;
        let read_at = read_clock(self);
        let mut out = Vec::new();
        for source in all_sources(&*read)? {
            let fingerprint = format!("{}:{}", source.id, source.incarnation);
            if !wanted(source_ids, &source.id) || op.contains('\0') || fingerprint.contains('\0') {
                continue;
            }
            let row: Option<HousekeepingRow> = get_json(&*read, &parent_key(op, &fingerprint)?)?;
            if let Some(row) = row {
                let mut value = pass_row(&row, &read_at);
                value["source_id"] = Value::String(source.id);
                out.push(value);
            }
        }
        Ok(Value::Array(out))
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

    /// `listCredentialResealHoldRows(producer, sourceIds)`.
    pub fn list_credential_reseal_hold_rows(
        &self,
        producer: &str,
        source_ids: Option<&[String]>,
    ) -> Result<Value> {
        list_credential_reseal_hold_rows_in(&*self.read()?, producer, source_ids)
    }
}
