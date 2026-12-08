//! The managed export (`carry_managed_export`): the reverse of `rows.rs`. A `rows` relation's native records are read
//! back as the `persistence_*` rows a SQL engine holds, as Postgres text, so a failback can write them to the old
//! primary. Read only, in native key order; each call returns at most [`MAX_EXPORT_ROWS`] rows and the key to resume
//! after. The export reads under the store's ordinary snapshot, so it needs no seed and no swap fence state.
//!
//! The text of a column is Postgres's: uuids lower case, integers in decimal, booleans `t`/`f`, timestamps as ISO
//! instants with microseconds, arrays as array literals, jsonb as its text. The records already keep every column but
//! three: `op_checkpoint_paths.created_at` (a path is a key with an empty value) is not exported, and
//! `sync_wanted_markers.job_id` is exported null (the primary's job ids are not carried, so the id a native marker
//! names is not a primary job). `persistence_brain` joins the mode record, the store identity and the publication flag.

use super::super::effects::EffectRecord;
use super::super::housekeeping::HousekeepingRow;
use super::super::topology::{TopologyChangeRecord, to_row as topology_row};
use super::super::worktree_admission::RefreshRecord;
use super::super::worktrees::{
    HostBindingRecord, SourceBindingRecord, WorktreeRecord, brain_mode_in,
};
use super::super::{CounterRecord, refresh_store::refresh_row};
use super::rows::{Kind, Spec, native, spec};
use crate::cli_reads::pg_text::{jsonb_text, number_text};
use crate::env::iso;
use crate::error::{INVALID_STATE, Result, STORE_CORRUPT, StoreError};
use crate::journal::RequestRecord;
use crate::kv::{KvRead, prefix_end};
use crate::seed::SeedRow;
use crate::{StoredFormat, get_json, keys};
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};

/// The most rows one export call returns.
pub const MAX_EXPORT_ROWS: usize = 1000;

/// How a column's JSON value is written as text. A column no list names is text: a string as it is, a number in
/// decimal.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Col {
    Json,
    /// A `NOT NULL` jsonb column: JSON `null` is the value `'null'::jsonb`, not SQL NULL (which the old primary
    /// refuses, 23502).
    JsonRequired,
    Array,
}

fn corrupt(what: impl std::fmt::Display) -> StoreError {
    StoreError::new(STORE_CORRUPT, format!("carry export: {what}"))
}

fn record<T: DeserializeOwned>(relation: &str, value: &[u8]) -> Result<T> {
    serde_json::from_slice(value)
        .map_err(|e| corrupt(format!("a {relation} record is not readable: {e}")))
}

/// `{a,"b c"}`: the array literal of text (or uuid) elements.
fn array_literal(items: &[Value]) -> String {
    let parts: Vec<String> = items
        .iter()
        .map(|item| match item {
            Value::Null => "NULL".to_owned(),
            other => {
                let text = other
                    .as_str()
                    .map_or_else(|| other.to_string(), str::to_owned);
                let plain = !text.is_empty()
                    && !text.eq_ignore_ascii_case("null")
                    && !text
                        .chars()
                        .any(|c| c.is_whitespace() || matches!(c, '{' | '}' | ',' | '"' | '\\'));
                if plain {
                    text
                } else {
                    format!("\"{}\"", text.replace('\\', "\\\\").replace('"', "\\\""))
                }
            }
        })
        .collect();
    format!("{{{}}}", parts.join(","))
}

fn text_of(value: &Value, col: Option<Col>) -> Option<String> {
    match (value, col) {
        (v, Some(Col::JsonRequired)) => Some(jsonb_text(v)),
        (Value::Null, _) => None,
        (v, Some(Col::Json)) => Some(jsonb_text(v)),
        (Value::Bool(b), _) => Some(if *b { "t" } else { "f" }.to_owned()),
        (Value::Array(items), Some(Col::Array)) => Some(array_literal(items)),
        (Value::Number(n), _) => Some(number_text(n)),
        (Value::String(s), _) => Some(s.clone()),
        (other, _) => Some(other.to_string()),
    }
}

/// The row as text, one entry per column of the relation's spec. A column the record's row leaves out is
/// `carry_export_incomplete`: the export would write a primary row the carry could not have read.
pub(super) fn project(spec: &Spec, row: &Value, kinds: &[(&str, Col)]) -> Result<SeedRow> {
    let mut out = SeedRow::new();
    for col in spec.columns {
        let Some(value) = row.get(*col) else {
            return Err(StoreError::new(
                INVALID_STATE,
                format!("carry_export_incomplete: {}.{col}", spec.relation),
            ));
        };
        let kind = kinds.iter().find(|(c, _)| c == col).map(|(_, k)| *k);
        out.insert((*col).to_owned(), text_of(value, kind));
    }
    Ok(out)
}

/// A key's text parts, split at NUL: `after` bytes of tag, then the parts.
fn key_parts(key: &[u8], tag: usize, parts: usize) -> Result<Vec<String>> {
    let rest = key.get(tag..).unwrap_or_default();
    let mut out: Vec<&[u8]> = rest.splitn(parts, |b| *b == 0).collect();
    if out.len() != parts {
        out.resize(parts, &[]);
    }
    out.into_iter()
        .map(|p| String::from_utf8(p.to_vec()).map_err(|_| corrupt("a record key is not UTF-8")))
        .collect()
}

const REQUEST_KINDS: &[(&str, Col)] = &[
    ("intent", Col::Json),
    ("authority", Col::JsonRequired),
    ("outcome", Col::Json),
    ("recovery", Col::Json),
    ("error_detail", Col::Json),
    ("claim_phase", Col::Json),
];
const EFFECT_KINDS: &[(&str, Col)] = &[
    ("data", Col::JsonRequired),
    ("outcome", Col::Json),
    ("recovery", Col::Json),
    ("claim_owner", Col::Json),
];
const TOPOLOGY_KINDS: &[(&str, Col)] = &[
    ("recovery", Col::Json),
    ("outcome", Col::Json),
    ("worktree_ids", Col::Array),
];
const REFRESH_KINDS: &[(&str, Col)] = &[
    ("outcome", Col::JsonRequired),
    ("source_ids", Col::Array),
    ("preserved_uncommitted", Col::Array),
];

/// One native record of a `rows` relation as its primary row.
fn convert(spec: &Spec, key: &[u8], value: &[u8]) -> Result<SeedRow> {
    let relation = spec.relation;
    let plain: &[(&str, Col)] = &[];
    match relation {
        "persistence_requests" => {
            let r: RequestRecord = record(relation, value)?;
            project(spec, &r.to_row(), REQUEST_KINDS)
        }
        "persistence_effects" => {
            let r: EffectRecord = record(relation, value)?;
            project(spec, &r.to_row(), EFFECT_KINDS)
        }
        "persistence_topology_changes" => {
            let r: TopologyChangeRecord = record(relation, value)?;
            project(spec, &topology_row(&r), TOPOLOGY_KINDS)
        }
        "persistence_worktree_refreshes" => {
            let r: RefreshRecord = record(relation, value)?;
            project(spec, &refresh_row(&r), REFRESH_KINDS)
        }
        "persistence_counters" => {
            let c: CounterRecord = record(relation, value)?;
            let name = key_parts(key, 2, 1)?.remove(0);
            project(
                spec,
                &json!({
                    "key": name,
                    "outstanding_count": c.outstanding_count,
                    "intent_bytes": c.intent_bytes,
                    "lifetime_ids": c.lifetime_ids,
                    "terminal_bytes": c.terminal_bytes,
                    "recovery_bytes": c.recovery_bytes,
                }),
                plain,
            )
        }
        "persistence_worktrees" => {
            let w: WorktreeRecord = record(relation, value)?;
            project(
                spec,
                &json!({
                    "id": w.id,
                    "owner_host_id": w.owner_host_id,
                    "owner_epoch": w.owner_epoch,
                    "topology_generation": w.topology_generation,
                    "state": w.state,
                    "manifest": w.manifest.map(crate::jsonb::order),
                    "heartbeat_at": w.heartbeat_at_us.map(iso),
                    "created_at": iso(w.created_at_us),
                }),
                &[("manifest", Col::Json)],
            )
        }
        "persistence_host_bindings" => {
            let h: HostBindingRecord = record(relation, value)?;
            project(
                spec,
                &json!({
                    "worktree_id": h.worktree_id,
                    "host_id": h.host_id,
                    "local_path": h.local_path,
                    "coordination_path": h.coordination_path,
                    "git_durability": h.git_durability,
                }),
                plain,
            )
        }
        "persistence_source_bindings" => {
            let b: SourceBindingRecord = record(relation, value)?;
            project(
                spec,
                &json!({
                    "source_id": b.source_id,
                    "source_incarnation": b.source_incarnation,
                    "worktree_id": b.worktree_id,
                    "relative_path": b.relative_path,
                    "topology_generation": b.topology_generation,
                }),
                plain,
            )
        }
        "persistence_local_writers" => {
            let w: Map<String, Value> = record(relation, value)?;
            let at = |field: &str| w.get(field).and_then(Value::as_i64).map(iso);
            project(
                spec,
                &json!({
                    "id": w.get("id"),
                    "lane": w.get("lane"),
                    "credential_hash": w.get("credential_hash"),
                    "grant_ceiling": w.get("grant_ceiling").cloned().map(crate::jsonb::order),
                    "revoked_at": at("revoked_at_us"),
                    "created_at": at("created_at_us"),
                }),
                &[("grant_ceiling", Col::JsonRequired)],
            )
        }
        "sync_wanted_markers" => {
            let m: Map<String, Value> = record(relation, value)?;
            let parts = key_parts(key, 3, 2)?;
            let at = |field: &str| m.get(field).and_then(Value::as_i64).map(iso);
            project(
                spec,
                &json!({
                    "source_id": parts[0],
                    "intent": parts[1],
                    "source_incarnation": m.get("source_incarnation"),
                    "wanted_head": m.get("wanted_head"),
                    "generation": m.get("generation"),
                    "first_due_at": at("first_due_at_us"),
                    "updated_at": at("updated_at_us"),
                    "requested_by": m.get("requested_by"),
                    "job_id": Value::Null,
                }),
                plain,
            )
        }
        "op_checkpoints" => {
            let h: HousekeepingRow = record(relation, value)?;
            let parts = key_parts(key, 2, 2)?;
            project(
                spec,
                &json!({
                    "op": parts[0],
                    "fingerprint": parts[1],
                    "completed_keys": h.completed_keys,
                    "updated_at": iso(h.updated_at_us),
                }),
                &[("completed_keys", Col::JsonRequired)],
            )
        }
        "op_checkpoint_paths" => {
            let parts = key_parts(key, 2, 3)?;
            // `created_at` has no record, so the row leaves it out of the spec's columns here.
            let mut out = SeedRow::new();
            for (col, text) in ["op", "fingerprint", "path"].iter().zip(parts) {
                out.insert((*col).to_owned(), Some(text));
            }
            Ok(out)
        }
        other => Err(StoreError::invalid(format!(
            "carry export: {other:?} has no native records"
        ))),
    }
}

/// The one `persistence_brain` row: the mode record, the store identity and the shared-publication flag.
fn brain_row(spec: &Spec, read: &dyn KvRead) -> Result<SeedRow> {
    let mode = brain_mode_in(read)?;
    let Some(format) = get_json::<StoredFormat>(read, &keys::meta("format"))? else {
        return Err(corrupt("the format record is missing"));
    };
    let (enabled, floor) = crate::shared_skill_publication::publication_flag_in(read)?;
    project(
        spec,
        &json!({
            "singleton": "1",
            "brain_id": format.brain_id,
            "enabled": mode.enabled,
            "activated_at": mode.activated_at_us.map(iso),
            "writer_protocol_floor": floor,
            "skill_bundles_enabled": enabled,
            "writer_version_cutoff": iso(format.created_at_us),
            "mode_epoch": mode.mode_epoch,
        }),
        &[],
    )
}

/// What one export call returns: the rows in native key order and the key (hex) to pass as `after` for the next page,
/// `None` on the last.
pub(super) struct Page {
    pub rows: Vec<SeedRow>,
    pub next: Option<Vec<u8>>,
}

/// Up to `limit` rows of `relation` after the native key `after`. A derived or unknown relation is `invalid_argument`.
pub(super) fn export_page(
    read: &dyn KvRead,
    relation: &str,
    after: Option<&[u8]>,
    limit: usize,
) -> Result<Page> {
    let spec = spec(relation)?;
    if spec.kind != Kind::Rows {
        return Err(StoreError::invalid(format!(
            "carry export: {relation:?} is derived: the store keeps no records of it"
        )));
    }
    if limit == 0 || limit > MAX_EXPORT_ROWS {
        return Err(StoreError::invalid(format!(
            "carry export limit: {limit} is not between 1 and {MAX_EXPORT_ROWS}"
        )));
    }
    if relation == "persistence_brain" {
        let rows = if after.is_some() {
            Vec::new()
        } else {
            vec![brain_row(spec, read)?]
        };
        return Ok(Page { rows, next: None });
    }
    let prefix = (native(relation)
        .expect("a rows relation has native records")
        .prefix)()?;
    let end = prefix_end(&prefix).unwrap_or_else(|| vec![0xFF; 64]);
    let mut start = prefix;
    if let Some(after) = after {
        let mut next = after.to_vec();
        next.push(0);
        if next > start {
            start = next;
        }
    }
    let mut rows = Vec::new();
    let mut last = None;
    let mut more = false;
    let mut failure = None;
    if start < end {
        read.scan(&start, &end, false, &mut |k, v| {
            if rows.len() == limit {
                more = true;
                return false;
            }
            match convert(spec, k, v) {
                Ok(row) => {
                    rows.push(row);
                    last = Some(k.to_vec());
                    true
                }
                Err(e) => {
                    failure = Some(e);
                    false
                }
            }
        })?;
    }
    failure.map_or(
        Ok(Page {
            rows,
            next: if more { last } else { None },
        }),
        Err,
    )
}
