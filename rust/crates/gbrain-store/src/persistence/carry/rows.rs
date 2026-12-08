//! The managed carry's relations: for each one the columns it accepts, how a primary row becomes the native record
//! the store already keeps (`Kind::Rows`) or is checked against what the store holds (`Kind::Derived`), and how a
//! removed row takes its record away. No relation adds a record kind: every `put` here writes a record that the
//! native journal, effects, worktree, topology, notifier and checkpoint members already read.
//!
//! A row is the seed's Postgres-text `SeedRow`. The column list of a relation is the whole table as of schema v354: a
//! column outside it, or one the row leaves out, is refused before any record is written (`carry.rs`).

use super::super::effects::{EffectRecord, effect_key};
use super::super::housekeeping::{HousekeepingRow, turn_key};
use super::super::notifier::marker_key;
use super::super::topology::{TopologyChangeRecord, change_key};
use super::super::worktree_admission::{RefreshRecord, put_refresh, refresh_key};
use super::super::worktrees::{
    GIT_DURABILITY, WORKTREE_STATES, host_binding_key, source_binding_key, worktree_key,
};
use super::super::{CHECKPOINT_PATH, COUNTER, CounterRecord, REQUEST_STATES, write_counter};
use crate::env::{is_uuid, iso};
use crate::error::{Result, StoreError};
use crate::journal::{PRINCIPAL_KINDS, RequestRecord, write_request};
use crate::kv::KvWrite;
use crate::seed::{Row, SeedRow};
use crate::{get_json, keys, put_json};
use serde_json::{Map, Value, json};

/// How a relation is carried.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Kind {
    /// Each row becomes one native record.
    Rows,
    /// The store holds the fact in another record, or none: the row is checked, not stored (`carry.rs` finish).
    Derived,
}

type Put = fn(&mut dyn KvWrite, &Row) -> Result<()>;
type Remove = fn(&mut dyn KvWrite, &SeedRow) -> Result<()>;

/// One carried relation.
pub(super) struct Spec {
    pub relation: &'static str,
    /// The primary key columns, in the order the caller's sort key takes them.
    pub key: &'static [&'static str],
    /// The columns a digest entry keeps, so a delete by sort key finds the native record.
    pub identity: &'static [&'static str],
    /// Keep the whole row in the digest entry: the relations finish checks against other records.
    pub keep_row: bool,
    pub columns: &'static [&'static str],
    pub kind: Kind,
    pub put: Put,
    pub remove: Remove,
}

pub(super) fn spec(relation: &str) -> Result<&'static Spec> {
    SPECS
        .iter()
        .find(|s| s.relation == relation)
        .ok_or_else(|| {
            StoreError::invalid(format!(
                "carry: {relation:?} is not a carried relation (managedCarryPlan lists them)"
            ))
        })
}

pub(super) fn specs() -> &'static [Spec] {
    SPECS
}

/// Where a `rows` relation's records sit in the store, so finish can compare them with the digest entries.
pub(super) struct Native {
    /// The key `put` wrote for the row an entry names (from its identity columns).
    pub key: fn(&SeedRow) -> Result<Vec<u8>>,
    /// Every record of the relation is under this prefix, and nothing else is.
    pub prefix: fn() -> Result<Vec<u8>>,
}

/// The native records of a `rows` relation; `None` for a derived one (it has none).
pub(super) fn native(relation: &str) -> Option<Native> {
    fn lower(id: &SeedRow, col: &str) -> Result<String> {
        Ok(part(id, col)?.to_ascii_lowercase())
    }
    fn head(key: Vec<u8>, n: usize) -> Result<Vec<u8>> {
        Ok(key[..n].to_vec())
    }
    Some(match relation {
        "op_checkpoints" => Native {
            key: |id| turn_key(part(id, "op")?, part(id, "fingerprint")?),
            prefix: || head(turn_key("", "")?, 2),
        },
        "op_checkpoint_paths" => Native {
            key: |id| path_key(part(id, "op")?, part(id, "fingerprint")?, part(id, "path")?),
            prefix: || Ok(vec![keys::PERSISTENCE, CHECKPOINT_PATH]),
        },
        "persistence_brain" => Native {
            key: |_| Ok(super::super::worktrees::brain_mode_key()),
            prefix: || Ok(super::super::worktrees::brain_mode_key()),
        },
        "persistence_host_bindings" => Native {
            key: |id| {
                Ok(host_binding_key(
                    &lower(id, "worktree_id")?,
                    &lower(id, "host_id")?,
                ))
            },
            prefix: || head(host_binding_key("", ""), 3),
        },
        "persistence_counters" => Native {
            key: |id| Ok(counter_key_of(part(id, "key")?)),
            prefix: || Ok(counter_key_of("")),
        },
        "persistence_effects" => Native {
            key: |id| Ok(effect_key(part(id, "request_id")?, part(id, "kind")?)),
            prefix: || head(effect_key("", ""), 2),
        },
        "persistence_local_writers" => Native {
            key: |id| Ok(keys::writer(&lower(id, "id")?)),
            prefix: || head(keys::writer(""), 1),
        },
        "persistence_requests" => Native {
            key: |id| Ok(keys::request(&lower(id, "id")?)),
            prefix: || head(keys::request(""), 1),
        },
        "persistence_source_bindings" => Native {
            key: |id| Ok(source_binding_key(part(id, "source_id")?)),
            prefix: || Ok(source_binding_key("")),
        },
        "persistence_topology_changes" => Native {
            key: |id| {
                Ok(change_key(
                    &lower(id, "principal_id")?,
                    &lower(id, "request_id")?,
                ))
            },
            prefix: || head(change_key("", ""), 2),
        },
        "persistence_worktree_refreshes" => Native {
            key: |id| Ok(refresh_key(&lower(id, "id")?)),
            prefix: || Ok(refresh_key("")),
        },
        "persistence_worktrees" => Native {
            key: |id| Ok(worktree_key(&lower(id, "id")?)),
            prefix: || Ok(worktree_key("")),
        },
        "sync_wanted_markers" => Native {
            key: |id| {
                marker_key(part(id, "source_id")?, part(id, "intent")?)
                    .ok_or_else(|| null_identity("source_id"))
            },
            prefix: || {
                marker_key("", "")
                    .map(|k| k[..3].to_vec())
                    .ok_or_else(|| null_identity("source_id"))
            },
        },
        _ => return None,
    })
}

// ---- typed reads ---------------------------------------------------------------------------

fn null(row: &Row, col: &str) -> StoreError {
    StoreError::invalid(format!("carry {}.{col}: is NULL", row.relation))
}

fn req_i64(row: &Row, col: &str) -> Result<i64> {
    row.i64(col)?.ok_or_else(|| null(row, col))
}

fn req_ts(row: &Row, col: &str) -> Result<i64> {
    row.req_ts(col)
}

fn uuid(row: &Row, col: &str) -> Result<Option<String>> {
    match row.value(col) {
        None => Ok(None),
        Some(text) if is_uuid(text) => Ok(Some(text.to_ascii_lowercase())),
        Some(text) => Err(StoreError::invalid(format!(
            "carry {}.{col}: {text:?} is not a UUID",
            row.relation
        ))),
    }
}

fn req_uuid(row: &Row, col: &str) -> Result<String> {
    uuid(row, col)?.ok_or_else(|| null(row, col))
}

/// A jsonb column as a value. The carried records hold the bare value, so a number that would lose digits in it
/// (`1.50`, `18446744073709551617`), or that a native record renders as other text than Postgres's jsonb does
/// (`1.0`, `1.00`, `-0.0`), is refused, never rounded: `invalid_argument`, `carry_json_inexact`.
pub(super) const JSON_COLUMNS: &[(&str, &[&str])] = &[
    (
        "persistence_requests",
        &[
            "intent",
            "authority",
            "recovery",
            "outcome",
            "error_detail",
            "claim_phase",
        ],
    ),
    (
        "persistence_effects",
        &["data", "recovery", "outcome", "claim_owner"],
    ),
    ("persistence_worktrees", &["manifest"]),
    ("persistence_topology_changes", &["recovery", "outcome"]),
    ("persistence_worktree_refreshes", &["outcome"]),
    ("persistence_local_writers", &["grant_ceiling"]),
    ("op_checkpoints", &["completed_keys"]),
];

pub(super) fn check_json_columns(row: &Row) -> Result<()> {
    for (_, cols) in JSON_COLUMNS
        .iter()
        .filter(|(relation, _)| *relation == row.relation)
    {
        for col in *cols {
            json_value(row, col)?;
        }
    }
    Ok(())
}

fn json_value(row: &Row, col: &str) -> Result<Option<Value>> {
    let Some(exact) = row.exact_json(col)? else {
        return Ok(None);
    };
    let lossy = exact.is_lossy();
    let value = exact.into_inner();
    if value.is_null() {
        return Err(StoreError::invalid(format!(
            "carry_json_null_unsupported: {}.{col}",
            row.relation
        )));
    }
    let raw = row.text(col).unwrap_or_default();
    let renders_otherwise = crate::cli_reads::pg_jsonb::parse(&raw).map(|pg| pg.text())
        != Some(crate::cli_reads::pg_text::jsonb_text(&value));
    if lossy || renders_otherwise {
        return Err(StoreError::invalid(format!(
            "carry_json_inexact: {}.{col}: a number in the column has digits a stored record cannot keep",
            row.relation
        )));
    }
    Ok(Some(value))
}

fn json_or_null(row: &Row, col: &str) -> Result<Value> {
    Ok(json_value(row, col)?.unwrap_or(Value::Null))
}

fn req_json(row: &Row, col: &str) -> Result<Value> {
    json_value(row, col)?.ok_or_else(|| null(row, col))
}

fn one_of(row: &Row, col: &str, value: &str, allowed: &[&str]) -> Result<()> {
    if allowed.contains(&value) {
        return Ok(());
    }
    Err(StoreError::invalid(format!(
        "carry {}.{col}: {value:?} is not one of {}",
        row.relation,
        allowed.join(", ")
    )))
}

fn singleton(row: &Row) -> Result<()> {
    match row.value("singleton") {
        Some("1") => Ok(()),
        other => Err(StoreError::invalid(format!(
            "carry {}.singleton: {other:?} is not 1",
            row.relation
        ))),
    }
}

/// A key part of a stored identity.
fn part<'a>(identity: &'a SeedRow, col: &str) -> Result<&'a str> {
    identity.get(col).and_then(|v| v.as_deref()).ok_or_else(|| {
        StoreError::new(
            crate::error::STORE_CORRUPT,
            format!("a carry digest entry lost its {col} column"),
        )
    })
}

// ---- persistence_requests ------------------------------------------------------------------

#[derive(Clone, Copy)]
enum Ty {
    Uuid,
    Int,
    Bool,
    Ts,
    Json,
    Text,
}

/// The `persistence_requests` columns `RequestRecord` keeps in `extra` (`fill_request_columns`).
const REQUEST_EXTRA: &[(&str, Ty)] = &[
    ("worktree_id", Ty::Uuid),
    ("topology_generation", Ty::Int),
    ("execution_token", Ty::Uuid),
    ("claim_expires_at", Ty::Ts),
    ("recovery", Ty::Json),
    ("recovery_bytes", Ty::Int),
    ("intent_bytes", Ty::Int),
    ("terminal_reservation", Ty::Int),
    ("compacted", Ty::Bool),
    ("publication_started", Ty::Bool),
    ("target_kind", Ty::Text),
    ("protocol_version", Ty::Int),
    ("admitter_version", Ty::Text),
    ("admitter_host_id", Ty::Uuid),
    ("consumer_version", Ty::Text),
    ("consumer_host_id", Ty::Uuid),
    ("published_at", Ty::Ts),
    ("error_detail", Ty::Json),
    ("claim_phase", Ty::Json),
    ("preparation_attempts", Ty::Int),
    ("admitter_segment_reader", Ty::Bool),
    ("consumer_segment_reader", Ty::Bool),
    ("transient_interruptions", Ty::Int),
    ("next_attempt_at", Ty::Ts),
    ("deferred_refresh_id", Ty::Uuid),
    ("deferred_import_from", Ty::Text),
];

fn extra_value(row: &Row, col: &str, ty: Ty) -> Result<Value> {
    Ok(match ty {
        Ty::Uuid => uuid(row, col)?.map_or(Value::Null, Value::from),
        Ty::Int => row.i64(col)?.map_or(Value::Null, Value::from),
        Ty::Bool => row.bool(col)?.map_or(Value::Null, Value::from),
        Ty::Ts => row.ts(col)?.map_or(Value::Null, |us| Value::from(iso(us))),
        Ty::Json => json_or_null(row, col)?,
        Ty::Text => row.text(col).map_or(Value::Null, Value::from),
    })
}

fn put_request(tx: &mut dyn KvWrite, row: &Row) -> Result<()> {
    crate::journal::invalidate_extant_max_sequence(tx)?;
    recovery_value(row)?;
    for column in [
        "recovery_bytes",
        "intent_bytes",
        "terminal_reservation",
        "compacted",
        "publication_started",
        "target_kind",
        "protocol_version",
        "preparation_attempts",
        "transient_interruptions",
    ] {
        row.req(column)?;
    }
    let state = row.req("state")?;
    one_of(row, "state", &state, REQUEST_STATES)?;
    let principal_kind = row.req("principal_kind")?;
    one_of(row, "principal_kind", &principal_kind, PRINCIPAL_KINDS)?;
    let sequence = u64::try_from(req_i64(row, "sequence")?)
        .ok()
        .filter(|n| *n > 0)
        .ok_or_else(|| {
            StoreError::invalid("carry persistence_requests.sequence: is not a positive number")
        })?;
    let page_id = row
        .i64("page_id")?
        .map(|n| {
            u64::try_from(n)
                .map_err(|_| StoreError::invalid("carry persistence_requests.page_id: is negative"))
        })
        .transpose()?;
    let mut extra = Map::new();
    for (col, ty) in REQUEST_EXTRA {
        extra.insert((*col).to_owned(), extra_value(row, col, *ty)?);
    }
    let record = RequestRecord {
        id: req_uuid(row, "id")?,
        principal_kind,
        principal_id: {
            // A Postgres text value cannot hold NUL, and the request-id index separates its fields with one.
            let id: String = row.req("principal_id")?;
            if id.contains('\0') {
                return Err(StoreError::invalid(
                    "carry persistence_requests.principal_id: contains a NUL character",
                ));
            }
            id
        },
        request_id: req_uuid(row, "request_id")?,
        client_request_id: row.text("client_request_id"),
        operation: row.req("operation")?,
        source_id: row.req("source_id")?,
        source_incarnation: req_uuid(row, "source_incarnation")?,
        page_id,
        slug: row.req("slug")?,
        digest: row.req("digest")?,
        intent: match json_value(row, "intent")? {
            // A record keeps SQL NULL and JSON null as the same value; the primary's row could hold either.
            Some(Value::Null) => {
                return Err(StoreError::invalid(
                    "carry persistence_requests.intent: is JSON null, which a native record cannot keep apart from SQL NULL",
                ));
            }
            other => other.unwrap_or(Value::Null),
        },
        authority: req_json(row, "authority")?,
        sequence,
        state,
        outcome: json_value(row, "outcome")?.filter(|v| !v.is_null()),
        error_code: row.text("error_code"),
        error_message: row.text("error_message"),
        blocked_reason: row.text("blocked_reason"),
        created_at_us: req_ts(row, "created_at")?,
        updated_at_us: req_ts(row, "updated_at")?,
        completed_at_us: row.ts("completed_at")?,
        extra,
    };
    write_request(tx, &record)
}

fn remove_request(tx: &mut dyn KvWrite, id: &SeedRow) -> Result<()> {
    crate::journal::invalidate_extant_max_sequence(tx)?;
    tx.delete(&keys::request(&part(id, "id")?.to_ascii_lowercase()))
}

// ---- persistence_effects -------------------------------------------------------------------

fn recovery_value(row: &Row) -> Result<Option<Value>> {
    let recovery = json_value(row, "recovery")?;
    if recovery.as_ref().is_some_and(Value::is_null) {
        return Err(StoreError::invalid(format!(
            "carry {}.recovery: JSON null cannot preserve the recovery barrier",
            row.relation
        )));
    }
    Ok(recovery)
}

fn put_effect(tx: &mut dyn KvWrite, row: &Row) -> Result<()> {
    let recovery = recovery_value(row)?;
    let state = row.req("state")?;
    one_of(
        row,
        "state",
        &state,
        &["queued", "running", "committed", "failed"],
    )?;
    let id = req_i64(row, "id")?;
    if id < 0 {
        return Err(StoreError::invalid(format!(
            "carry persistence_effects.id: {id} is negative; signed effect IDs are not supported",
        )));
    }
    let record = EffectRecord {
        id,
        request_id: req_uuid(row, "request_id")?,
        kind: row.req("kind")?,
        revision: uuid(row, "revision")?,
        data: req_json(row, "data")?,
        state,
        execution_token: uuid(row, "execution_token")?,
        updated_at_us: req_ts(row, "updated_at")?,
        source_id: row.text("source_id"),
        source_incarnation: uuid(row, "source_incarnation")?,
        worktree_id: uuid(row, "worktree_id")?,
        claim_expires_at_us: row.ts("claim_expires_at")?,
        next_attempt_at_us: req_ts(row, "next_attempt_at")?,
        attempts: req_i64(row, "attempts")?,
        error_code: row.text("error_code"),
        outcome: json_value(row, "outcome")?.filter(|v| !v.is_null()),
        recovery,
        recovery_bytes: req_i64(row, "recovery_bytes")?,
        claim_owner: json_value(row, "claim_owner")?.filter(|v| !v.is_null()),
    };
    if record.kind.contains('\0') {
        return Err(StoreError::invalid(
            "carry persistence_effects.kind: contains a NUL byte",
        ));
    }
    put_json(tx, &effect_key(&record.request_id, &record.kind), &record)
}

/// Removes the effect the entry named, and only that one: a row that took the same `(request_id, kind)` under
/// another id (a delete and an insert the carry sees in the other order) is not this entry's.
fn remove_effect(tx: &mut dyn KvWrite, id: &SeedRow) -> Result<()> {
    let key = effect_key(part(id, "request_id")?, part(id, "kind")?);
    let named: i64 = part(id, "id")?.parse().map_err(|_| null_identity("id"))?;
    if get_json::<EffectRecord>(&*tx, &key)?.is_some_and(|r| r.id == named) {
        tx.delete(&key)?;
    }
    Ok(())
}

fn null_identity(col: &str) -> StoreError {
    StoreError::new(
        crate::error::STORE_CORRUPT,
        format!("a carry digest entry holds a bad {col}"),
    )
}

// ---- persistence_counters ------------------------------------------------------------------

fn counter_key_of(key: &str) -> Vec<u8> {
    let mut out = vec![keys::PERSISTENCE, COUNTER];
    out.extend_from_slice(key.as_bytes());
    out
}

fn put_counter(tx: &mut dyn KvWrite, row: &Row) -> Result<()> {
    let key = row.req("key")?;
    if key.contains('\0') {
        return Err(StoreError::invalid(
            "carry persistence_counters.key: contains a NUL byte",
        ));
    }
    let counter = CounterRecord {
        outstanding_count: req_i64(row, "outstanding_count")?,
        intent_bytes: req_i64(row, "intent_bytes")?,
        lifetime_ids: req_i64(row, "lifetime_ids")?,
        terminal_bytes: req_i64(row, "terminal_bytes")?,
        recovery_bytes: req_i64(row, "recovery_bytes")?,
    };
    write_counter(tx, &key, &counter)
}

fn remove_counter(tx: &mut dyn KvWrite, id: &SeedRow) -> Result<()> {
    tx.delete(&counter_key_of(part(id, "key")?))
}

// ---- worktrees and bindings ----------------------------------------------------------------

fn put_worktree(tx: &mut dyn KvWrite, row: &Row) -> Result<()> {
    let state = row.req("state")?;
    one_of(row, "state", &state, WORKTREE_STATES)?;
    let id = req_uuid(row, "id")?;
    let record = json!({
        "id": id,
        "owner_host_id": uuid(row, "owner_host_id")?,
        "owner_epoch": req_i64(row, "owner_epoch")?,
        "topology_generation": req_i64(row, "topology_generation")?,
        "state": state,
        "manifest": json_value(row, "manifest")?.filter(|v| !v.is_null()),
        "heartbeat_at_us": row.ts("heartbeat_at")?,
        "created_at_us": req_ts(row, "created_at")?,
    });
    put_json(tx, &worktree_key(&id), &record)
}

fn remove_worktree(tx: &mut dyn KvWrite, id: &SeedRow) -> Result<()> {
    tx.delete(&worktree_key(&part(id, "id")?.to_ascii_lowercase()))
}

fn put_host_binding(tx: &mut dyn KvWrite, row: &Row) -> Result<()> {
    let git_durability = row.text("git_durability");
    if let Some(value) = &git_durability {
        one_of(row, "git_durability", value, GIT_DURABILITY)?;
    }
    let (worktree_id, host_id) = (req_uuid(row, "worktree_id")?, req_uuid(row, "host_id")?);
    let record = json!({
        "worktree_id": worktree_id,
        "host_id": host_id,
        "local_path": row.req("local_path")?,
        "coordination_path": row.req("coordination_path")?,
        "git_durability": git_durability,
    });
    put_json(tx, &host_binding_key(&worktree_id, &host_id), &record)
}

fn remove_host_binding(tx: &mut dyn KvWrite, id: &SeedRow) -> Result<()> {
    tx.delete(&host_binding_key(
        &part(id, "worktree_id")?.to_ascii_lowercase(),
        &part(id, "host_id")?.to_ascii_lowercase(),
    ))
}

fn put_source_binding(tx: &mut dyn KvWrite, row: &Row) -> Result<()> {
    let source_id = row.req("source_id")?;
    let record = json!({
        "source_id": source_id,
        "source_incarnation": req_uuid(row, "source_incarnation")?,
        "worktree_id": req_uuid(row, "worktree_id")?,
        "relative_path": row.req("relative_path")?,
        "topology_generation": req_i64(row, "topology_generation")?,
    });
    put_json(tx, &source_binding_key(&source_id), &record)
}

fn remove_source_binding(tx: &mut dyn KvWrite, id: &SeedRow) -> Result<()> {
    tx.delete(&source_binding_key(part(id, "source_id")?))
}

// ---- topology changes and refreshes --------------------------------------------------------

fn put_topology_change(tx: &mut dyn KvWrite, row: &Row) -> Result<()> {
    let record = TopologyChangeRecord {
        id: req_uuid(row, "id")?,
        principal_id: req_uuid(row, "principal_id")?,
        request_id: req_uuid(row, "request_id")?,
        digest: row.req("digest")?,
        operation: row.req("operation")?,
        source_id: row.req("source_id")?,
        source_incarnation: uuid(row, "source_incarnation")?,
        worktree_ids: row
            .text_array("worktree_ids")?
            .ok_or_else(|| null(row, "worktree_ids"))?
            .into_iter()
            .map(|id| id.to_ascii_lowercase())
            .collect(),
        state: row.req("state")?,
        recovery: recovery_value(row)?,
        recovery_bytes: req_i64(row, "recovery_bytes")?,
        intent_bytes: req_i64(row, "intent_bytes")?,
        terminal_bytes: req_i64(row, "terminal_bytes")?,
        outcome: json_value(row, "outcome")?.filter(|v| !v.is_null()),
        created_at_us: req_ts(row, "created_at")?,
        updated_at_us: req_ts(row, "updated_at")?,
    };
    put_json(
        tx,
        &change_key(&record.principal_id, &record.request_id),
        &record,
    )
}

/// Removes the change the entry named, and only that one (the unique `(principal_id, request_id)` key can be taken by
/// a row of another id, as with effects).
fn remove_topology_change(tx: &mut dyn KvWrite, id: &SeedRow) -> Result<()> {
    let key = change_key(
        &part(id, "principal_id")?.to_ascii_lowercase(),
        &part(id, "request_id")?.to_ascii_lowercase(),
    );
    let named = part(id, "id")?.to_ascii_lowercase();
    if get_json::<TopologyChangeRecord>(&*tx, &key)?.is_some_and(|r| r.id == named) {
        tx.delete(&key)?;
    }
    Ok(())
}

fn put_refresh_row(tx: &mut dyn KvWrite, row: &Row) -> Result<()> {
    let Some(Value::Object(outcome)) = json_value(row, "outcome")? else {
        return Err(StoreError::invalid(
            "carry persistence_worktree_refreshes.outcome: is not a JSON object",
        ));
    };
    let mut extra = Map::new();
    extra.insert("principal_id".into(), json!(req_uuid(row, "principal_id")?));
    extra.insert(
        "owner_epoch".into(),
        json!(req_i64(row, "owner_epoch")?.to_string()),
    );
    extra.insert(
        "topology_generation".into(),
        json!(req_i64(row, "topology_generation")?.to_string()),
    );
    extra.insert("old_head".into(), json!(row.req("old_head")?));
    extra.insert("upstream_ref".into(), json!(row.req("upstream_ref")?));
    extra.insert(
        "preserved_uncommitted".into(),
        json!(
            row.text_array("preserved_uncommitted")?
                .ok_or_else(|| null(row, "preserved_uncommitted"))?
        ),
    );
    extra.insert(
        "barrier_sequence".into(),
        row.i64("barrier_sequence")?
            .map_or(Value::Null, |n| json!(n.to_string())),
    );
    let record = RefreshRecord {
        id: req_uuid(row, "id")?,
        worktree_id: req_uuid(row, "worktree_id")?,
        source_ids: row
            .text_array("source_ids")?
            .ok_or_else(|| null(row, "source_ids"))?,
        state: {
            let state: String = row.req("state")?;
            one_of(
                row,
                "state",
                &state,
                &[
                    "draining",
                    "fenced",
                    "merged",
                    "syncing",
                    "completed",
                    "aborted",
                    "recovery_required",
                ],
            )?;
            state
        },
        target_head: row.req("target_head")?,
        outcome,
        created_at_us: req_ts(row, "created_at")?,
        updated_at_us: req_ts(row, "updated_at")?,
        completed_at_us: row.ts("completed_at")?,
        released_at_us: row.ts("released_at")?,
        extra,
    };
    put_refresh(tx, &record)
}

fn remove_refresh(tx: &mut dyn KvWrite, id: &SeedRow) -> Result<()> {
    tx.delete(&refresh_key(&part(id, "id")?.to_ascii_lowercase()))
}

// ---- local writers, wanted markers, checkpoints --------------------------------------------

fn put_local_writer(tx: &mut dyn KvWrite, row: &Row) -> Result<()> {
    let id = req_uuid(row, "id")?;
    let record = json!({
        "id": id,
        "lane": row.req("lane")?,
        "credential_hash": row.req("credential_hash")?,
        "grant_ceiling": req_json(row, "grant_ceiling")?,
        "created_at_us": req_ts(row, "created_at")?,
        "revoked_at_us": row.ts("revoked_at")?,
    });
    put_json(tx, &keys::writer(&id), &record)
}

fn remove_local_writer(tx: &mut dyn KvWrite, id: &SeedRow) -> Result<()> {
    tx.delete(&keys::writer(&part(id, "id")?.to_ascii_lowercase()))
}

fn put_wanted_marker(tx: &mut dyn KvWrite, row: &Row) -> Result<()> {
    let (source_id, intent) = (row.req("source_id")?, row.req("intent")?);
    let key = marker_key(&source_id, &intent).ok_or_else(|| {
        StoreError::invalid("carry sync_wanted_markers.source_id: contains a NUL byte")
    })?;
    let record = json!({
        "source_incarnation": row.text("source_incarnation"),
        "wanted_head": row.text("wanted_head"),
        "generation": req_i64(row, "generation")?,
        "first_due_at_us": req_ts(row, "first_due_at")?,
        "updated_at_us": req_ts(row, "updated_at")?,
        "requested_by": row.req("requested_by")?,
        // The primary's `minion_jobs` ids are not carried, so the job the marker names does not exist here: a Rust job
        // that took the same id would otherwise read as this marker's sync job. The marker is due again on its own.
        "job_id": Value::Null,
    });
    row.i64("job_id")?;
    put_json(tx, &key, &record)
}

fn remove_wanted_marker(tx: &mut dyn KvWrite, id: &SeedRow) -> Result<()> {
    if let Some(key) = marker_key(part(id, "source_id")?, part(id, "intent")?) {
        tx.delete(&key)?;
    }
    Ok(())
}

fn put_op_checkpoint(tx: &mut dyn KvWrite, row: &Row) -> Result<()> {
    let key = turn_key(&row.req("op")?, &row.req("fingerprint")?)?;
    let record = HousekeepingRow {
        completed_keys: req_json(row, "completed_keys")?,
        updated_at_us: req_ts(row, "updated_at")?,
    };
    put_json(tx, &key, &record)
}

fn remove_op_checkpoint(tx: &mut dyn KvWrite, id: &SeedRow) -> Result<()> {
    tx.delete(&turn_key(part(id, "op")?, part(id, "fingerprint")?)?)
}

fn path_key(op: &str, fingerprint: &str, path: &str) -> Result<Vec<u8>> {
    if path.contains('\0') {
        return Err(StoreError::invalid(
            "an op checkpoint path cannot contain NUL",
        ));
    }
    let mut key = super::super::op_checkpoint::paths_prefix(op, fingerprint)?;
    key.extend_from_slice(path.as_bytes());
    debug_assert_eq!(key[1], CHECKPOINT_PATH);
    Ok(key)
}

/// `created_at` has no record: the store keeps a path as a key with an empty value, as `op_checkpoint.rs` writes it.
fn put_op_checkpoint_path(tx: &mut dyn KvWrite, row: &Row) -> Result<()> {
    row.req_ts("created_at")?;
    tx.put(
        &path_key(&row.req("op")?, &row.req("fingerprint")?, &row.req("path")?)?,
        &[],
    )
}

fn remove_op_checkpoint_path(tx: &mut dyn KvWrite, id: &SeedRow) -> Result<()> {
    tx.delete(&path_key(
        part(id, "op")?,
        part(id, "fingerprint")?,
        part(id, "path")?,
    )?)
}

// ---- persistence_brain and the derived relations -------------------------------------------

/// The brain row: the mode record (`enabled`, `mode_epoch`, `activated_at`) is written here. `brain_id` and
/// `writer_version_cutoff` are the store's identity record, and `skill_bundles_enabled` and `writer_protocol_floor`
/// the shared-publication flag; `carry.rs` finish adopts them from the stored row.
fn put_brain(tx: &mut dyn KvWrite, row: &Row) -> Result<()> {
    singleton(row)?;
    req_uuid(row, "brain_id")?;
    row.ts("writer_version_cutoff")?;
    let enabled = row.bool("enabled")?.ok_or_else(|| null(row, "enabled"))?;
    let activated_at_us = row.ts("activated_at")?;
    let mode = json!({
        "enabled": enabled,
        "mode_epoch": req_i64(row, "mode_epoch")?,
        "activated_at_us": activated_at_us,
    });
    put_json(tx, &super::super::worktrees::brain_mode_key(), &mode)?;
    // The shared-publication flag (`skill_bundles_enabled`, `writer_protocol_floor`) is finish's: it adopts it only
    // when the carried owners are registered at protocol 2 (`carry.rs`, `adopt_publication_flag`).
    let floor = req_i64(row, "writer_protocol_floor")?;
    if !(1..=2).contains(&floor) {
        return Err(StoreError::invalid(
            "carry persistence_brain.writer_protocol_floor: is not 1 or 2",
        ));
    }
    row.bool("skill_bundles_enabled")?
        .ok_or_else(|| null(row, "skill_bundles_enabled"))?;
    Ok(())
}

fn remove_brain(tx: &mut dyn KvWrite, _: &SeedRow) -> Result<()> {
    tx.delete(&super::super::worktrees::brain_mode_key())?;
    crate::shared_skill_publication::set_publication_flag_in(tx, false, 1, 0)
}

fn put_git_canonical(_: &mut dyn KvWrite, row: &Row) -> Result<()> {
    singleton(row)?;
    match row.i32("strict_sources")? {
        Some(n) if n >= 0 => Ok(()),
        _ => Err(StoreError::invalid(
            "carry git_canonical_brain.strict_sources: is not a count",
        )),
    }
}

fn put_writer_protocol(_: &mut dyn KvWrite, row: &Row) -> Result<()> {
    req_uuid(row, "worktree_id")?;
    req_uuid(row, "host_id")?;
    req_i64(row, "owner_epoch")?;
    req_ts(row, "registered_at")?;
    match row.i32("protocol_version")? {
        // `persistence_writer_protocols_protocol_version_check`: the table holds protocol 2 registrations only.
        Some(2) => Ok(()),
        _ => Err(StoreError::invalid(
            "carry persistence_writer_protocols.protocol_version: is not 2",
        )),
    }
}

/// The store keeps no consumer rows, so the row is checked and kept as a digest entry only. A consumer the primary
/// still lists is refused at finish (`check_consumers`), after the drain has had its chance to stop it.
fn put_consumer(_: &mut dyn KvWrite, row: &Row) -> Result<()> {
    req_uuid(row, "host_id")?;
    req_i64(row, "pid")?;
    req_ts(row, "renewed_at")?;
    Ok(())
}

fn keep(_: &mut dyn KvWrite, _: &SeedRow) -> Result<()> {
    Ok(())
}

// ---- the table -----------------------------------------------------------------------------

const fn rows(
    relation: &'static str,
    key: &'static [&'static str],
    identity: &'static [&'static str],
    columns: &'static [&'static str],
    put: Put,
    remove: Remove,
) -> Spec {
    Spec {
        relation,
        key,
        identity,
        keep_row: false,
        columns,
        kind: Kind::Rows,
        put,
        remove,
    }
}

const fn derived(
    relation: &'static str,
    key: &'static [&'static str],
    columns: &'static [&'static str],
    put: Put,
) -> Spec {
    Spec {
        relation,
        key,
        identity: &[],
        keep_row: true,
        columns,
        kind: Kind::Derived,
        put,
        remove: keep,
    }
}

static SPECS: &[Spec] = &[
    derived(
        "git_canonical_brain",
        &["singleton"],
        &["singleton", "strict_sources"],
        put_git_canonical,
    ),
    rows(
        "op_checkpoints",
        &["op", "fingerprint"],
        &["op", "fingerprint"],
        &["op", "fingerprint", "completed_keys", "updated_at"],
        put_op_checkpoint,
        remove_op_checkpoint,
    ),
    rows(
        "op_checkpoint_paths",
        &["op", "fingerprint", "path"],
        &["op", "fingerprint", "path"],
        &["op", "fingerprint", "path", "created_at"],
        put_op_checkpoint_path,
        remove_op_checkpoint_path,
    ),
    Spec {
        relation: "persistence_brain",
        key: &["singleton"],
        identity: &[
            "singleton",
            "brain_id",
            "writer_version_cutoff",
            "activated_at",
            "writer_protocol_floor",
            "skill_bundles_enabled",
        ],
        keep_row: false,
        columns: &[
            "singleton",
            "brain_id",
            "enabled",
            "activated_at",
            "writer_protocol_floor",
            "skill_bundles_enabled",
            "writer_version_cutoff",
            "mode_epoch",
        ],
        kind: Kind::Rows,
        put: put_brain,
        remove: remove_brain,
    },
    rows(
        "persistence_host_bindings",
        &["worktree_id", "host_id"],
        &["worktree_id", "host_id"],
        &[
            "worktree_id",
            "host_id",
            "local_path",
            "coordination_path",
            "git_durability",
        ],
        put_host_binding,
        remove_host_binding,
    ),
    rows(
        "persistence_counters",
        &["key"],
        &["key"],
        &[
            "key",
            "outstanding_count",
            "intent_bytes",
            "lifetime_ids",
            "terminal_bytes",
            "recovery_bytes",
        ],
        put_counter,
        remove_counter,
    ),
    rows(
        "persistence_effects",
        &["id"],
        &["id", "request_id", "kind"],
        &[
            "id",
            "request_id",
            "kind",
            "revision",
            "data",
            "state",
            "execution_token",
            "updated_at",
            "source_id",
            "source_incarnation",
            "worktree_id",
            "claim_expires_at",
            "next_attempt_at",
            "attempts",
            "error_code",
            "outcome",
            "recovery",
            "recovery_bytes",
            "claim_owner",
        ],
        put_effect,
        remove_effect,
    ),
    rows(
        "persistence_local_writers",
        &["id"],
        &["id"],
        &[
            "id",
            "lane",
            "credential_hash",
            "grant_ceiling",
            "revoked_at",
            "created_at",
        ],
        put_local_writer,
        remove_local_writer,
    ),
    rows(
        "persistence_requests",
        &["id"],
        &["id"],
        &[
            "id",
            "principal_kind",
            "principal_id",
            "request_id",
            "operation",
            "source_id",
            "source_incarnation",
            "page_id",
            "slug",
            "worktree_id",
            "topology_generation",
            "digest",
            "intent",
            "authority",
            "sequence",
            "state",
            "execution_token",
            "claim_expires_at",
            "recovery",
            "recovery_bytes",
            "intent_bytes",
            "terminal_reservation",
            "outcome",
            "error_code",
            "error_message",
            "blocked_reason",
            "compacted",
            "publication_started",
            "created_at",
            "updated_at",
            "completed_at",
            "target_kind",
            "protocol_version",
            "admitter_version",
            "admitter_host_id",
            "consumer_version",
            "consumer_host_id",
            "published_at",
            "error_detail",
            "claim_phase",
            "preparation_attempts",
            "client_request_id",
            "admitter_segment_reader",
            "consumer_segment_reader",
            "transient_interruptions",
            "next_attempt_at",
            "deferred_refresh_id",
            "deferred_import_from",
        ],
        put_request,
        remove_request,
    ),
    rows(
        "persistence_source_bindings",
        &["source_id"],
        &["source_id"],
        &[
            "source_id",
            "source_incarnation",
            "worktree_id",
            "relative_path",
            "topology_generation",
        ],
        put_source_binding,
        remove_source_binding,
    ),
    rows(
        "persistence_topology_changes",
        &["id"],
        &["id", "principal_id", "request_id"],
        &[
            "id",
            "principal_id",
            "request_id",
            "digest",
            "operation",
            "source_id",
            "source_incarnation",
            "worktree_ids",
            "state",
            "recovery",
            "recovery_bytes",
            "intent_bytes",
            "terminal_bytes",
            "outcome",
            "created_at",
            "updated_at",
        ],
        put_topology_change,
        remove_topology_change,
    ),
    rows(
        "persistence_worktree_refreshes",
        &["id"],
        &["id"],
        &[
            "id",
            "worktree_id",
            "source_ids",
            "principal_id",
            "owner_epoch",
            "topology_generation",
            "state",
            "old_head",
            "target_head",
            "upstream_ref",
            "preserved_uncommitted",
            "outcome",
            "created_at",
            "updated_at",
            "completed_at",
            "barrier_sequence",
            "released_at",
        ],
        put_refresh_row,
        remove_refresh,
    ),
    rows(
        "persistence_worktrees",
        &["id"],
        &["id"],
        &[
            "id",
            "owner_host_id",
            "owner_epoch",
            "topology_generation",
            "state",
            "manifest",
            "heartbeat_at",
            "created_at",
        ],
        put_worktree,
        remove_worktree,
    ),
    derived(
        "persistence_writer_protocols",
        &["worktree_id", "host_id"],
        &[
            "worktree_id",
            "host_id",
            "owner_epoch",
            "protocol_version",
            "registered_at",
        ],
        put_writer_protocol,
    ),
    rows(
        "sync_wanted_markers",
        &["source_id", "intent"],
        &["source_id", "intent"],
        &[
            "source_id",
            "intent",
            "source_incarnation",
            "wanted_head",
            "generation",
            "first_due_at",
            "updated_at",
            "requested_by",
            "job_id",
        ],
        put_wanted_marker,
        remove_wanted_marker,
    ),
    derived(
        "persistence_consumers",
        &["host_id", "pid", "nonce"],
        &[
            "host_id",
            "pid",
            "nonce",
            "pid_ns",
            "kind",
            "mode",
            "started_at",
            "renewed_at",
            "restart_required",
            "root_barrier_age_ms",
            "pool",
            "host_json_path",
            "persistence_home",
            "minted_under",
            "version",
            "boot_id",
            "process_start",
            "segment_reader",
            "capabilities",
        ],
        put_consumer,
    ),
];
