//! Trust decisions: the `trust_proposals` table (src/core/trust/schema.ts, engine-sql/trust-proposals.ts).
//!
//! A proposal is a decision a trust guard files for the owner: a lower-tier fact that would
//! supersede a higher-tier one, a row a remote caller asked to forget, a page an agent edit
//! lowered. `target` is the row the decision changes, `related` the row that caused it. Keys:
//! - `t 0x06 id` (8 bytes, big-endian) -> [`ProposalRecord`].
//! - `t 0x07 action \0 target_table \0 target_id \0 related_table \0 related_id` -> the id of the
//!   pending proposal: the table's partial unique index (`status = 'pending'`, related read as
//!   `''` and `0` when absent). A status change away from `pending` removes it.
//! - `t 0x08 table \0 row_id proposal_id` (both ids 8 bytes, big-endian) -> empty: every proposal
//!   that names a row as target or related, for [`Store::pending_trust_proposals_for`] and the
//!   fence guard's held arm ([`held_narrower`]).
//!
//! Ids come from the `trust_proposals` counter and start at 1. An insert that meets a pending
//! proposal of the same key still takes an id, as the `BIGSERIAL` default does before
//! `ON CONFLICT DO NOTHING` decides. Deleting a source removes its proposals (`ON DELETE CASCADE`,
//! [`remove_source_rows`]).
//!
//! Gaps: the proposer principal and write request (`proposer_principal_kind`,
//! `proposer_principal_id`, `write_request_id`) are NULL, because the store's write trust context
//! does not carry the attribution settings PGLite reads them from. `lock` (`FOR UPDATE`) needs
//! nothing: the store has one writer.

use crate::env::{iso, parse_iso};
use crate::error::{CONSTRAINT_VIOLATION, Result, STORE_CORRUPT, StoreError};
use crate::facts::purge_probe::{EachRow, ProbeCell, ProbeRow, each_json};
use crate::facts::{VisibilityWidening, read_fact};
use crate::kv::{KvRead, KvWrite, scan_prefix};
use crate::links::no_nul;
use crate::pages::next_id;
use crate::sources::require_source;
use crate::trust::TrustTable;
use crate::{Store, get_json, keys, put_json};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::HashSet;

pub(crate) mod purge;

const PROPOSAL: u8 = 0x06;
const PENDING: u8 = 0x07;
const BY_ROW: u8 = 0x08;

/// The table's `action` CHECK (`TRUST_PROPOSAL_ACTIONS`).
const ACTIONS: [&str; 5] = [
    "supersede_fact",
    "supersede_take",
    "forget",
    "lower_page",
    "confirm",
];
/// The table's `status` CHECK (`TRUST_PROPOSAL_STATUSES`).
const STATUSES: [&str; 5] = ["pending", "accepted", "rejected", "undone", "superseded"];
/// The statuses a status change stamps `decided_at` for.
const DECIDED: [&str; 3] = ["accepted", "rejected", "undone"];

/// A row a proposal names: its table and id.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProposalRow {
    pub table: String,
    pub id: i64,
}

/// `NewTrustProposal`.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct NewProposal {
    pub action: String,
    pub source_id: String,
    pub target: ProposalRow,
    #[serde(default)]
    pub related: Option<ProposalRow>,
    pub before: Value,
    #[serde(default)]
    pub after: Option<Value>,
    pub proposer: String,
}

/// `TrustProposalFilter`, with the limit already clamped and `since` as ISO text.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ProposalFilter {
    pub status: Option<String>,
    pub source_id: Option<String>,
    pub action: Option<String>,
    pub since: Option<String>,
    pub limit: Option<i64>,
}

/// `listUnreadablePrivacyHoldIds`: the proposal ids to judge and what widens the caller's
/// world-only fact reads (`memberFactAdmitSql`, `grantedPrivateFactSql`).
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct HoldReadQuery {
    pub ids: Vec<i64>,
    pub widen: VisibilityWidening,
}

/// The decider a status change records.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Decider {
    pub kind: String,
    pub id: String,
}

/// What is stored for a proposal.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct ProposalRecord {
    pub(crate) id: u64,
    pub(crate) action: String,
    pub(crate) source_id: String,
    pub(crate) target_table: String,
    pub(crate) target_id: i64,
    pub(crate) related_table: Option<String>,
    pub(crate) related_id: Option<i64>,
    pub(crate) before_state: crate::jsonb_exact::Exact<Value>,
    pub(crate) after_state: crate::jsonb_exact::Exact<Value>,
    pub(crate) proposer: String,
    pub(crate) status: String,
    pub(crate) decided_at_us: Option<i64>,
    pub(crate) decided_principal_kind: Option<String>,
    pub(crate) decided_principal_id: Option<String>,
    pub(crate) created_at_us: i64,
    pub(crate) updated_at_us: i64,
}

impl ProposalRecord {
    /// The row as `SELECT *` reads it; the principal and request columns are NULL (module docs).
    fn to_row(&self) -> Value {
        json!({
            "id": self.id,
            "action": self.action,
            "source_id": self.source_id,
            "target_table": self.target_table,
            "target_id": self.target_id,
            "related_table": self.related_table,
            "related_id": self.related_id,
            "before_state": crate::jsonb::ordered(&self.before_state),
            "after_state": crate::jsonb::ordered(&self.after_state),
            "proposer": self.proposer,
            "proposer_principal_kind": Value::Null,
            "proposer_principal_id": Value::Null,
            "write_request_id": Value::Null,
            "status": self.status,
            "decided_at": self.decided_at_us.map(iso),
            "decided_principal_kind": self.decided_principal_kind,
            "decided_principal_id": self.decided_principal_id,
            "created_at": iso(self.created_at_us),
            "updated_at": iso(self.updated_at_us),
        })
    }

    fn pending_key(&self) -> Vec<u8> {
        pending_key(
            &self.action,
            &self.target_table,
            self.target_id,
            self.related_table.as_deref(),
            self.related_id,
        )
    }

    fn names(&self, table: &str, id: i64) -> bool {
        (self.target_table == table && self.target_id == id)
            || (self.related_table.as_deref() == Some(table) && self.related_id == Some(id))
    }
}

fn by_id(id: u64) -> Vec<u8> {
    let mut key = vec![keys::TRUST, PROPOSAL];
    key.extend_from_slice(&id.to_be_bytes());
    key
}

fn pending_key(
    action: &str,
    target_table: &str,
    target_id: i64,
    related_table: Option<&str>,
    related_id: Option<i64>,
) -> Vec<u8> {
    let (target, related) = (target_id.to_string(), related_id.unwrap_or(0).to_string());
    let mut key = keys::text(
        keys::TRUST,
        &[
            action,
            target_table,
            &target,
            related_table.unwrap_or(""),
            &related,
        ],
    );
    key.insert(1, PENDING);
    key
}

fn row_prefix(table: &str, row_id: i64) -> Vec<u8> {
    let mut key = keys::text(keys::TRUST, &[table, ""]);
    key.insert(1, BY_ROW);
    key.extend_from_slice(&row_id.to_be_bytes());
    key
}

fn row_key(table: &str, row_id: i64, id: u64) -> Vec<u8> {
    let mut key = row_prefix(table, row_id);
    key.extend_from_slice(&id.to_be_bytes());
    key
}

fn corrupt(what: &str) -> StoreError {
    StoreError::new(STORE_CORRUPT, format!("trust proposal {what}"))
}

fn read_record(read: &dyn KvRead, id: u64) -> Result<Option<ProposalRecord>> {
    get_json(read, &by_id(id))
}

/// The `(target_table, target_id)` of proposal `id`, none for no such proposal.
pub(crate) fn target_of(read: &dyn KvRead, id: i64) -> Result<Option<(String, i64)>> {
    let Ok(id) = u64::try_from(id) else {
        return Ok(None);
    };
    Ok(read_record(read, id)?.map(|r| (r.target_table, r.target_id)))
}

/// The ids of the proposals that name `(table, row_id)` as target or related, ascending.
fn ids_naming(read: &dyn KvRead, table: &str, row_id: i64) -> Result<Vec<u64>> {
    let prefix = row_prefix(table, row_id);
    let mut ids = Vec::new();
    let mut bad = false;
    scan_prefix(read, &prefix, false, &mut |k, _| {
        match keys::be8(&k[prefix.len()..]) {
            Some(id) => ids.push(id),
            None => bad = true,
        }
        !bad
    })?;
    if bad {
        return Err(corrupt("row index entry is malformed"));
    }
    ids.dedup();
    Ok(ids)
}

fn all_records(read: &dyn KvRead) -> Result<Vec<ProposalRecord>> {
    let mut out = Vec::new();
    let mut failure = None;
    scan_prefix(read, &[keys::TRUST, PROPOSAL], false, &mut |_, v| {
        match serde_json::from_slice::<ProposalRecord>(v) {
            Ok(record) => out.push(record),
            Err(e) => failure = Some(StoreError::from(e)),
        }
        failure.is_none()
    })?;
    failure.map_or(Ok(out), Err)
}

fn one_of(op: &str, name: &str, value: &str, allowed: &[&str]) -> Result<()> {
    if allowed.contains(&value) {
        Ok(())
    } else {
        Err(StoreError::invalid(format!(
            "{op}: {name} must be one of {}, not \"{value}\"",
            allowed.join(", ")
        )))
    }
}

fn trust_table(op: &str, name: &str, value: &str) -> Result<()> {
    TrustTable::parse(value).map(|_| ()).ok_or_else(|| {
        StoreError::invalid(format!(
            "{op}: {name} must be a trust table, not \"{value}\""
        ))
    })
}

/// Postgres `jsonb` refuses the `\u0000` escape anywhere in the document.
fn json_no_nul(op: &str, name: &str, value: &Value) -> Result<()> {
    let bad = |s: &str| s.contains('\0');
    let found = match value {
        Value::String(s) => bad(s),
        Value::Array(items) => {
            for item in items {
                json_no_nul(op, name, item)?;
            }
            false
        }
        Value::Object(map) => {
            for (k, v) in map {
                if bad(k) {
                    return Err(StoreError::invalid(format!(
                        "{op}: {name} must not contain a NUL character"
                    )));
                }
                json_no_nul(op, name, v)?;
            }
            false
        }
        _ => false,
    };
    if found {
        return Err(StoreError::invalid(format!(
            "{op}: {name} must not contain a NUL character"
        )));
    }
    Ok(())
}

fn put_record(tx: &mut dyn KvWrite, record: &ProposalRecord) -> Result<()> {
    put_json(tx, &by_id(record.id), record)
}

/// The shadow seed (`seed.rs`): stores `record`, a proposal copied from another engine with its own
/// id, status, decision and times, with the keys `insert_trust_proposal` writes: the row index
/// entries, and the pending unique key when the status is `pending`. `false` when the id already
/// holds a proposal; the pending key held by another id is the pending unique index violation.
pub(crate) fn seed_proposal(tx: &mut dyn KvWrite, record: &ProposalRecord) -> Result<bool> {
    const OP: &str = "shadow_seed trust_proposals";
    if read_record(&*tx, record.id)?.is_some() {
        return Ok(false);
    }
    one_of(OP, "action", &record.action, &ACTIONS)?;
    one_of(OP, "status", &record.status, &STATUSES)?;
    trust_table(OP, "target_table", &record.target_table)?;
    if let Some(table) = &record.related_table {
        trust_table(OP, "related_table", table)?;
    }
    if record.related_table.is_some() != record.related_id.is_some() {
        return Err(StoreError::new(
            CONSTRAINT_VIOLATION,
            "new row for relation \"trust_proposals\" violates a check constraint: related_table and related_id are both set or both null",
        ));
    }
    require_source(tx, &record.source_id)?;
    if record.status == "pending" {
        let pending = record.pending_key();
        if get_id(&*tx, &pending)?.is_some() {
            return Err(StoreError::new(
                CONSTRAINT_VIOLATION,
                "duplicate key value violates the pending trust proposal unique index",
            ));
        }
        tx.put(&pending, &record.id.to_be_bytes())?;
    }
    tx.put(
        &row_key(&record.target_table, record.target_id, record.id),
        &[],
    )?;
    if let (Some(table), Some(row)) = (&record.related_table, record.related_id) {
        tx.put(&row_key(table, row, record.id), &[])?;
    }
    put_record(tx, record)?;
    Ok(true)
}

/// Removes every proposal of a deleted source and its index entries (`ON DELETE CASCADE`).
pub(crate) fn remove_source_rows(tx: &mut dyn KvWrite, source_id: &str) -> Result<()> {
    for record in all_records(tx)? {
        if record.source_id == source_id {
            delete_record(tx, &record)?;
        }
    }
    Ok(())
}

/// Deletes one proposal with its pending-key and row-index entries.
fn delete_record(tx: &mut dyn KvWrite, record: &ProposalRecord) -> Result<()> {
    if record.status == "pending" {
        let key = record.pending_key();
        if get_id(tx, &key)? == Some(record.id) {
            tx.delete(&key)?;
        }
    }
    tx.delete(&row_key(&record.target_table, record.target_id, record.id))?;
    if let (Some(table), Some(id)) = (&record.related_table, record.related_id) {
        tx.delete(&row_key(table, id, record.id))?;
    }
    tx.delete(&by_id(record.id))
}

/// `deletePurgeTrustProposals` (a fact purge): deletes the proposals of `source_id` whose target or
/// related row is a purged fact (`facts`, id in `fact_ids`) or take (`takes`, id in `take_ids`);
/// how many.
pub(crate) fn purge_rows(
    tx: &mut dyn KvWrite,
    source_id: &str,
    fact_ids: &std::collections::HashSet<i64>,
    take_ids: &std::collections::HashSet<i64>,
) -> Result<u64> {
    let names = |table: &str, id: i64| match table {
        "facts" => fact_ids.contains(&id),
        "takes" => take_ids.contains(&id),
        _ => false,
    };
    let mut deleted = 0;
    for record in all_records(tx)? {
        let related = match (&record.related_table, record.related_id) {
            (Some(table), Some(id)) => names(table, id),
            _ => false,
        };
        if record.source_id == source_id
            && (names(&record.target_table, record.target_id) || related)
        {
            delete_record(tx, &record)?;
            deleted += 1;
        }
    }
    Ok(deleted)
}

fn get_id(read: &dyn KvRead, key: &[u8]) -> Result<Option<u64>> {
    match read.get(key)? {
        None => Ok(None),
        Some(bytes) => keys::be8(&bytes)
            .map(Some)
            .ok_or_else(|| corrupt("pending index entry is malformed")),
    }
}

/// The open contest of one row (engine-sql/trust-fence.ts `OPEN_CONTEST_SQL`): a pending `forget`
/// proposal whose target is the row.
pub(crate) fn pending_forget(read: &dyn KvRead, table: &str, row_id: u64) -> Result<bool> {
    let Ok(row_id) = i64::try_from(row_id) else {
        return Ok(false);
    };
    for id in ids_naming(read, table, row_id)? {
        let Some(p) = read_record(read, id)? else {
            return Err(corrupt("row index entry without its row"));
        };
        if p.status == "pending"
            && p.action == "forget"
            && p.target_table == table
            && p.target_id == row_id
        {
            return Ok(true);
        }
    }
    Ok(false)
}

/// A pending proposal whose target is the row (engine-sql/trust-flagged-pages.ts `listFlaggedPages`:
/// `status = 'pending'`, `target_table`, `target_id`); a proposal that only names the row as related does not count.
pub(crate) fn pending_on_target(read: &dyn KvRead, table: &str, row_id: u64) -> Result<bool> {
    let Ok(row_id) = i64::try_from(row_id) else {
        return Ok(false);
    };
    for id in ids_naming(read, table, row_id)? {
        let Some(p) = read_record(read, id)? else {
            return Err(corrupt("row index entry without its row"));
        };
        if p.status == "pending" && p.target_table == table && p.target_id == row_id {
            return Ok(true);
        }
    }
    Ok(false)
}

/// The fence guard's held arm for one fact (engine-sql/trust-fence.ts `listFenceFactRows`): a
/// `supersede_fact` or `confirm` proposal names it as `related`, is pending, rejected or undone,
/// and its before state has a `visibility` key (`before_state->'visibility' IS NOT NULL`: a JSON
/// `null` value counts, a missing key or a before state that is no object does not).
pub(crate) fn held_narrower(read: &dyn KvRead, fact_id: u64) -> Result<bool> {
    let Ok(row_id) = i64::try_from(fact_id) else {
        return Ok(false);
    };
    for id in ids_naming(read, "facts", row_id)? {
        let Some(p) = read_record(read, id)? else {
            return Err(corrupt("row index entry without its row"));
        };
        if matches!(p.action.as_str(), "supersede_fact" | "confirm")
            && p.related_table.as_deref() == Some("facts")
            && p.related_id == Some(row_id)
            && matches!(p.status.as_str(), "pending" | "rejected" | "undone")
            && p.before_state
                .as_object()
                .is_some_and(|state| state.contains_key("visibility"))
        {
            return Ok(true);
        }
    }
    Ok(false)
}

/// How many proposals hold fact `fact_id` narrower in the sense of [`held_narrower`], counting only those of
/// `source_id` when it is given (engine-sql/facts-cycle.ts `listHeldWideningFactIds`: `source_id = $1`, one row
/// per proposal).
pub(crate) fn held_narrower_in(
    read: &dyn KvRead,
    source_id: Option<&str>,
    fact_id: u64,
) -> Result<usize> {
    let Ok(row_id) = i64::try_from(fact_id) else {
        return Ok(0);
    };
    let mut n = 0;
    for id in ids_naming(read, "facts", row_id)? {
        let Some(p) = read_record(read, id)? else {
            return Err(corrupt("row index entry without its row"));
        };
        if source_id.is_none_or(|s| p.source_id == s)
            && matches!(p.action.as_str(), "supersede_fact" | "confirm")
            && p.related_table.as_deref() == Some("facts")
            && p.related_id == Some(row_id)
            && matches!(p.status.as_str(), "pending" | "rejected" | "undone")
            && p.before_state
                .as_object()
                .is_some_and(|state| state.contains_key("visibility"))
        {
            n += 1;
        }
    }
    Ok(n)
}

/// The fact pairs a pending `supersede_fact` proposal between two facts covers, both ways round (the claim-conflict
/// read leaves them out: `trust_proposals` with `status = 'pending'`, `target_table` and `related_table` `facts`).
pub(crate) fn pending_fact_supersessions(read: &dyn KvRead) -> Result<HashSet<(i64, i64)>> {
    let mut pairs = HashSet::new();
    for p in all_records(read)? {
        if p.status == "pending"
            && p.action == "supersede_fact"
            && p.target_table == "facts"
            && p.related_table.as_deref() == Some("facts")
            && let Some(related) = p.related_id
        {
            pairs.insert((p.target_id, related));
            pairs.insert((related, p.target_id));
        }
    }
    Ok(pairs)
}

/// The contested reference of one fact or take row (eligibility/sql.ts `contestedRefSql`): the
/// lowest-id pending `supersede_fact` or `supersede_take` proposal naming it, as `tp<id>:challenger`
/// when the row is the proposal's related row and `tp<id>:challenged` otherwise; `None` when no
/// such proposal names it.
pub(crate) fn contested_ref(read: &dyn KvRead, table: &str, row_id: i64) -> Result<Option<String>> {
    for id in ids_naming(read, table, row_id)? {
        let Some(p) = read_record(read, id)? else {
            return Err(corrupt("row index entry without its row"));
        };
        if p.status == "pending"
            && matches!(p.action.as_str(), "supersede_fact" | "supersede_take")
            && p.names(table, row_id)
        {
            let side = if p.related_table.as_deref() == Some(table) && p.related_id == Some(row_id)
            {
                "challenger"
            } else {
                "challenged"
            };
            return Ok(Some(format!("tp{}:{side}", p.id)));
        }
    }
    Ok(None)
}

/// The label guard's prior tiers of a page (trust/page-write.ts `labelGuardTier`): `before_state->>'prior_tier'` of
/// every `lower_page` proposal targeting the page that is not `accepted` and has a higher id than the page's last
/// accepted `lower_page` proposal whose `after_state->>'resolution'` is not `labels_applied` (0 when none), ascending by
/// id. A missing or non-text `prior_tier` reads as `->>` does (none, or the value's JSON text).
pub(crate) fn lower_page_prior_tiers(
    read: &dyn KvRead,
    page_id: i64,
) -> Result<Vec<Option<String>>> {
    let mut lowers = Vec::new();
    for id in ids_naming(read, "pages", page_id)? {
        let Some(p) = read_record(read, id)? else {
            return Err(corrupt("row index entry without its row"));
        };
        if p.action == "lower_page" && p.target_table == "pages" && p.target_id == page_id {
            lowers.push(p);
        }
    }
    let text = |state: &Value, key: &str| state.get(key).and_then(crate::jsonb::arrow_text);
    let cutoff = lowers
        .iter()
        .filter(|p| {
            p.status == "accepted"
                && text(&p.after_state, "resolution").as_deref() != Some("labels_applied")
        })
        .map(|p| p.id)
        .max()
        .unwrap_or(0);
    Ok(lowers
        .iter()
        .filter(|p| p.status != "accepted" && p.id > cutoff)
        .map(|p| text(&p.before_state, "prior_tier"))
        .collect())
}

/// `gbrain repair open-facts`' trust contest on fact `fact_id` (`openFactsReasonSql`, 'contested'): a proposal naming the
/// fact as its target or related row that is pending, or a `supersede_fact` or `confirm` widening (`before_state` has a
/// `visibility` key) the owner rejected or undid.
pub(crate) fn open_fact_contested(read: &dyn KvRead, fact_id: i64) -> Result<bool> {
    for id in ids_naming(read, "facts", fact_id)? {
        let Some(p) = read_record(read, id)? else {
            return Err(corrupt("row index entry without its row"));
        };
        if !p.names("facts", fact_id) {
            continue;
        }
        if p.status == "pending"
            || (matches!(p.action.as_str(), "supersede_fact" | "confirm")
                && matches!(p.status.as_str(), "rejected" | "undone")
                && p.before_state.get("visibility").is_some())
        {
            return Ok(true);
        }
    }
    Ok(false)
}

/// The targets (`target_table`, `target_id`) of the visibility proposals that name fact `fact_id` as their related row,
/// whatever their status: the `supersede_fact` and `confirm` proposals whose `before_state` has a `visibility` key
/// (`heldRowSql`'s grant clause, `eligibility/fence-overlay.ts`). Ascending by proposal id.
pub(crate) fn visibility_proposal_targets(
    read: &dyn KvRead,
    fact_id: u64,
) -> Result<Vec<(String, i64)>> {
    let Ok(row_id) = i64::try_from(fact_id) else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    for id in ids_naming(read, "facts", row_id)? {
        let Some(p) = read_record(read, id)? else {
            return Err(corrupt("row index entry without its row"));
        };
        if matches!(p.action.as_str(), "supersede_fact" | "confirm")
            && p.related_table.as_deref() == Some("facts")
            && p.related_id == Some(row_id)
            && p.before_state
                .as_object()
                .is_some_and(|state| state.contains_key("visibility"))
        {
            out.push((p.target_table, p.target_id));
        }
    }
    Ok(out)
}

impl Store {
    /// `insertTrustProposal(input)`: inserts a pending proposal and returns `{ id, created: true }`,
    /// or returns the pending proposal already recorded for the same action, target and related
    /// row with `created: false`.
    pub fn insert_trust_proposal(&self, input: &NewProposal) -> Result<Value> {
        let op = "insertTrustProposal";
        no_nul(
            op,
            &[
                ("action", input.action.as_str()),
                ("source_id", input.source_id.as_str()),
                ("target_table", input.target.table.as_str()),
                ("proposer", input.proposer.as_str()),
            ],
        )?;
        one_of(op, "action", &input.action, &ACTIONS)?;
        trust_table(op, "target_table", &input.target.table)?;
        if let Some(related) = &input.related {
            no_nul(op, &[("related_table", related.table.as_str())])?;
            trust_table(op, "related_table", &related.table)?;
        }
        let after = input
            .after
            .clone()
            .unwrap_or_else(|| Value::Object(Map::new()));
        json_no_nul(op, "before_state", &input.before)?;
        json_no_nul(op, "after_state", &after)?;
        let now = self.env.now_micros();
        self.write(|tx| {
            let id = next_id(tx, "trust_proposals")?;
            let record = ProposalRecord {
                id,
                action: input.action.clone(),
                source_id: input.source_id.clone(),
                target_table: input.target.table.clone(),
                target_id: input.target.id,
                related_table: input.related.as_ref().map(|r| r.table.clone()),
                related_id: input.related.as_ref().map(|r| r.id),
                before_state: input.before.clone().into(),
                after_state: after.clone().into(),
                proposer: input.proposer.clone(),
                status: "pending".into(),
                decided_at_us: None,
                decided_principal_kind: None,
                decided_principal_id: None,
                created_at_us: now,
                updated_at_us: now,
            };
            let pending = record.pending_key();
            if let Some(existing) = get_id(tx, &pending)? {
                return Ok(json!({ "id": existing, "created": false }));
            }
            require_source(tx, &input.source_id)?;
            tx.put(&pending, &id.to_be_bytes())?;
            tx.put(&row_key(&record.target_table, record.target_id, id), &[])?;
            if let (Some(table), Some(row)) = (&record.related_table, record.related_id) {
                tx.put(&row_key(table, row, id), &[])?;
            }
            put_record(tx, &record)?;
            Ok(json!({ "id": id, "created": true }))
        })
    }

    /// `getTrustProposal(id)`: the proposal's row, or `None`.
    pub fn get_trust_proposal(&self, id: i64) -> Result<Option<Value>> {
        let Ok(id) = u64::try_from(id) else {
            return Ok(None);
        };
        let read = self.read()?;
        Ok(read_record(&*read, id)?.map(|r| r.to_row()))
    }

    /// `listUnreadablePrivacyHoldIds(ids)`: the privacy holds among `ids` (a `supersede_fact`
    /// proposal whose before state names a visibility) whose target fact is missing or one the
    /// caller's widened world-only reads do not admit, ascending. A target outside `facts` reads
    /// as a missing fact, as the SQL's `LEFT JOIN` does.
    pub fn list_unreadable_privacy_hold_ids(&self, q: &HoldReadQuery) -> Result<Vec<i64>> {
        let read = self.read()?;
        let ids: std::collections::BTreeSet<i64> = q.ids.iter().copied().collect();
        let mut out = Vec::new();
        for id in ids {
            let Ok(key) = u64::try_from(id) else {
                continue;
            };
            let Some(p) = read_record(&*read, key)? else {
                continue;
            };
            let hold = p.action == "supersede_fact"
                && p.before_state
                    .as_object()
                    .is_some_and(|o| o.contains_key("visibility"));
            if !hold {
                continue;
            }
            let fact = match (p.target_table.as_str(), u64::try_from(p.target_id)) {
                ("facts", Ok(target)) => read_fact(&*read, target)?,
                _ => None,
            };
            let readable = match &fact {
                Some(row) => q.widen.admits(&*read, row)?,
                None => false,
            };
            if !readable {
                out.push(id);
            }
        }
        Ok(out)
    }

    /// `listTrustProposals(filter)`: by status (`pending` when absent; `all` for every status),
    /// source, action and `created_at >= since`, by creation time and then id, at most `limit`.
    pub fn list_trust_proposals(&self, filter: &ProposalFilter) -> Result<Vec<Value>> {
        let op = "listTrustProposals";
        let status = filter.status.as_deref().unwrap_or("pending");
        let since = match filter.since.as_deref() {
            None => None,
            Some(text) => Some(parse_iso(text).ok_or_else(|| {
                StoreError::invalid(format!("{op}: since is not an ISO timestamp: {text}"))
            })?),
        };
        let limit = usize::try_from(filter.limit.unwrap_or(500).clamp(1, 5000)).unwrap_or(500);
        let read = self.read()?;
        let mut rows: Vec<ProposalRecord> = all_records(&*read)?
            .into_iter()
            .filter(|p| status == "all" || p.status == status)
            .filter(|p| filter.source_id.as_ref().is_none_or(|s| &p.source_id == s))
            .filter(|p| filter.action.as_ref().is_none_or(|a| &p.action == a))
            .filter(|p| since.is_none_or(|t| p.created_at_us >= t))
            .collect();
        rows.sort_by_key(|p| (p.created_at_us, p.id));
        Ok(rows
            .iter()
            .take(limit)
            .map(ProposalRecord::to_row)
            .collect())
    }

    /// `pendingTrustProposalsFor(table, id)`: the pending proposals naming the row as target or
    /// related, by id.
    pub fn pending_trust_proposals_for(&self, table: &str, row_id: i64) -> Result<Vec<Value>> {
        no_nul("pendingTrustProposalsFor", &[("table", table)])?;
        let read = self.read()?;
        let mut out = Vec::new();
        for id in ids_naming(&*read, table, row_id)? {
            let p = read_record(&*read, id)?
                .ok_or_else(|| corrupt("row index entry without its row"))?;
            if p.status == "pending" && p.names(table, row_id) {
                out.push(p.to_row());
            }
        }
        Ok(out)
    }

    /// `updatePendingTrustProposalAfter(id, after)`: replaces a pending proposal's after state and
    /// stamps `updated_at`; any other proposal is left alone.
    pub fn update_pending_trust_proposal_after(&self, id: i64, after: &Value) -> Result<()> {
        json_no_nul("updatePendingTrustProposalAfter", "after_state", after)?;
        let Ok(id) = u64::try_from(id) else {
            return Ok(());
        };
        let now = self.env.now_micros();
        self.write(|tx| {
            if let Some(mut p) = read_record(tx, id)?
                && p.status == "pending"
            {
                p.after_state = after.clone().into();
                p.updated_at_us = now;
                put_record(tx, &p)?;
            }
            Ok(())
        })
    }

    /// `transitionTrustProposal(id, from, to, { after, decidedBy })`: when the proposal is in
    /// `from`, sets `to`, stamps `updated_at` (and `decided_at` for accepted, rejected and undone),
    /// replaces the after state when one is given and records the decider when one is given.
    /// False when the proposal is missing or not in `from`.
    pub fn transition_trust_proposal(
        &self,
        id: i64,
        from: &str,
        to: &str,
        after: Option<&Value>,
        decided_by: Option<&Decider>,
    ) -> Result<bool> {
        let op = "transitionTrustProposal";
        no_nul(op, &[("from", from), ("to", to)])?;
        if let Some(after) = after {
            json_no_nul(op, "after_state", after)?;
        }
        if let Some(d) = decided_by {
            no_nul(
                op,
                &[
                    ("decided_principal_kind", d.kind.as_str()),
                    ("decided_principal_id", d.id.as_str()),
                ],
            )?;
        }
        let Ok(id) = u64::try_from(id) else {
            return Ok(false);
        };
        let now = self.env.now_micros();
        self.write(|tx| {
            let Some(mut p) = read_record(tx, id)? else {
                return Ok(false);
            };
            if p.status != from {
                return Ok(false);
            }
            one_of(op, "status", to, &STATUSES)?;
            let key = p.pending_key();
            if from == "pending" && to != "pending" && get_id(tx, &key)? == Some(id) {
                tx.delete(&key)?;
            }
            if from != "pending" && to == "pending" {
                if get_id(tx, &key)?.is_some_and(|other| other != id) {
                    return Err(StoreError::new(
                        CONSTRAINT_VIOLATION,
                        "duplicate key value violates the pending trust proposal unique index",
                    ));
                }
                tx.put(&key, &id.to_be_bytes())?;
            }
            p.status = to.to_string();
            p.updated_at_us = now;
            if let Some(after) = after {
                p.after_state = after.clone().into();
            }
            if DECIDED.contains(&to) {
                p.decided_at_us = Some(now);
            }
            if let Some(d) = decided_by {
                p.decided_principal_kind = Some(d.kind.clone());
                p.decided_principal_id = Some(d.id.clone());
            }
            put_record(tx, &p)?;
            Ok(true)
        })
    }
}

/// The `trust_proposals` rows as the table probe of a fact purge's receipt reads them (`facts/purge_probe.rs`), every source's, in id
/// order. The proposer's principal is not kept (NULL, see the module docs).
pub(crate) fn probe_proposals(read: &dyn KvRead, f: EachRow) -> Result<()> {
    each_json::<ProposalRecord>(read, &[keys::TRUST, PROPOSAL], &mut |_, p| {
        f(ProbeRow {
            source_id: Some(p.source_id.clone()),
            cells: vec![
                ("action", ProbeCell::text(&p.action)),
                ("source_id", ProbeCell::text(&p.source_id)),
                ("target_table", ProbeCell::text(&p.target_table)),
                (
                    "related_table",
                    ProbeCell::opt_text(p.related_table.as_deref()),
                ),
                ("before_state", ProbeCell::exact(&p.before_state)),
                ("after_state", ProbeCell::exact(&p.after_state)),
                ("proposer", ProbeCell::text(&p.proposer)),
                ("proposer_principal_kind", ProbeCell::Null),
                ("proposer_principal_id", ProbeCell::Null),
                ("status", ProbeCell::text(&p.status)),
                (
                    "decided_principal_kind",
                    ProbeCell::opt_text(p.decided_principal_kind.as_deref()),
                ),
                (
                    "decided_principal_id",
                    ProbeCell::opt_text(p.decided_principal_id.as_deref()),
                ),
            ],
        })
    })
}

/// The shadow follow (`seed/follow.rs`): removes the proposal `id` with its index entries. `false`
/// when there is none.
pub(crate) fn remove_proposal(tx: &mut dyn KvWrite, id: u64) -> Result<bool> {
    let Some(record) = read_record(&*tx, id)? else {
        return Ok(false);
    };
    if record.status == "pending" {
        let key = record.pending_key();
        if get_id(&*tx, &key)? == Some(record.id) {
            tx.delete(&key)?;
        }
    }
    tx.delete(&row_key(&record.target_table, record.target_id, record.id))?;
    if let (Some(table), Some(row)) = (&record.related_table, record.related_id) {
        tx.delete(&row_key(table, row, record.id))?;
    }
    tx.delete(&by_id(record.id))?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::store;

    fn proposal(action: &str, target: i64, related: Option<i64>, before: Value) -> NewProposal {
        NewProposal {
            action: action.into(),
            source_id: "default".into(),
            target: ProposalRow {
                table: "facts".into(),
                id: target,
            },
            related: related.map(|id| ProposalRow {
                table: "facts".into(),
                id,
            }),
            before,
            after: None,
            proposer: "fence_projection".into(),
        }
    }

    fn id_of(v: &Value) -> (u64, bool) {
        (v["id"].as_u64().unwrap(), v["created"].as_bool().unwrap())
    }

    #[test]
    fn a_second_pending_insert_returns_the_first_and_still_takes_an_id() {
        let s = store();
        let first = s
            .insert_trust_proposal(&proposal("forget", 7, None, json!({})))
            .unwrap();
        let again = s
            .insert_trust_proposal(&proposal("forget", 7, None, json!({})))
            .unwrap();
        let other = s
            .insert_trust_proposal(&proposal("forget", 8, None, json!({})))
            .unwrap();
        assert_eq!(
            (id_of(&first), id_of(&again), id_of(&other)),
            ((1, true), (1, false), (3, true))
        );
        assert!(
            s.transition_trust_proposal(1, "pending", "rejected", None, None)
                .unwrap()
        );
        let after = s
            .insert_trust_proposal(&proposal("forget", 7, None, json!({})))
            .unwrap();
        assert_eq!(id_of(&after), (4, true));
        assert_eq!(s.pending_trust_proposals_for("facts", 7).unwrap().len(), 1);
        assert!(
            !s.transition_trust_proposal(1, "pending", "accepted", None, None)
                .unwrap()
        );
        let err = s
            .transition_trust_proposal(1, "rejected", "pending", None, None)
            .unwrap_err();
        assert_eq!(err.code, CONSTRAINT_VIOLATION);
    }

    #[test]
    fn a_held_fact_needs_a_widening_proposal_with_a_visibility_before_state() {
        let s = store();
        s.insert_trust_proposal(&proposal(
            "supersede_fact",
            1,
            Some(2),
            json!({ "visibility": null }),
        ))
        .unwrap();
        s.insert_trust_proposal(&proposal(
            "supersede_fact",
            1,
            Some(3),
            json!({ "tier": "agent_written" }),
        ))
        .unwrap();
        s.insert_trust_proposal(&proposal(
            "forget",
            4,
            Some(5),
            json!({ "visibility": "private" }),
        ))
        .unwrap();
        let read = s.read().unwrap();
        let held: Vec<bool> = (1..=5)
            .map(|id| held_narrower(&*read, id).unwrap())
            .collect();
        assert_eq!(held, vec![false, true, false, false, false]);
        drop(read);
        assert!(
            s.transition_trust_proposal(1, "pending", "accepted", None, None)
                .unwrap()
        );
        assert!(!held_narrower(&*s.read().unwrap(), 2).unwrap());
    }

    #[test]
    fn a_bad_action_table_or_source_is_refused_and_writes_nothing() {
        let s = store();
        assert!(
            s.insert_trust_proposal(&proposal("delete", 1, None, json!({})))
                .is_err()
        );
        let mut bad = proposal("forget", 1, None, json!({}));
        bad.target.table = "links".into();
        assert!(s.insert_trust_proposal(&bad).is_err());
        let mut missing = proposal("forget", 1, None, json!({}));
        missing.source_id = "nowhere".into();
        assert!(s.insert_trust_proposal(&missing).is_err());
        assert!(
            s.insert_trust_proposal(&proposal("forget", 1, None, json!({ "a": "x\u{0}" })))
                .is_err()
        );
        assert!(
            s.list_trust_proposals(&ProposalFilter {
                status: Some("all".into()),
                ..Default::default()
            })
            .unwrap()
            .is_empty()
        );
    }
}

/// `listAcceptedTakeRemovals({ sourceIds, proposalId })`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
pub struct AcceptedTakeQuery {
    pub source_ids: Vec<String>,
    pub proposal_id: Option<i64>,
}

impl Store {
    /// `listAcceptedTakeRemovals`: each accepted `forget` proposal on a take of the sources (not proposed by
    /// `takes_remove`, its `before_state.change` `deactivated` or `replaced`) with the committed `takes_remove` request
    /// that applied it (`intent.trust_accept` names the proposal, a page and a numeric `intent.row_num`), by proposal id.
    /// `accepted-takes` (src/core/repair/accepted-takes.ts) restores the take those requests removed.
    pub fn list_accepted_take_removals(&self, q: &AcceptedTakeQuery) -> Result<Vec<Value>> {
        let op = "listAcceptedTakeRemovals";
        for source in &q.source_ids {
            no_nul(op, &[("sourceIds", source)])?;
        }
        let text = |v: Option<&Value>| v.and_then(crate::jsonb::arrow_text);
        let read = self.read()?;
        let requests: Vec<_> = crate::persistence::all_requests(&*read)?
            .into_iter()
            .filter(|r| {
                r.operation == "takes_remove" && r.state == "committed" && r.page_id.is_some()
            })
            .collect();
        let mut proposals: Vec<ProposalRecord> = all_records(&*read)?
            .into_iter()
            .filter(|p| {
                p.action == "forget"
                    && p.target_table == "takes"
                    && p.status == "accepted"
                    && p.proposer != "takes_remove"
                    && matches!(
                        text(p.before_state.get("change")).as_deref(),
                        Some("deactivated" | "replaced")
                    )
                    && q.source_ids.contains(&p.source_id)
                    && q.proposal_id
                        .is_none_or(|id| i64::try_from(p.id).is_ok_and(|own| own == id))
            })
            .collect();
        proposals.sort_by_key(|p| p.id);
        let mut out = Vec::new();
        for p in &proposals {
            let id_text = p.id.to_string();
            for r in &requests {
                let row_text = text(r.intent.get("row_num"));
                let Some(row_num) = row_text
                    .as_deref()
                    .filter(|t| !t.is_empty() && t.bytes().all(|b| b.is_ascii_digit()))
                    .and_then(|t| t.parse::<i32>().ok())
                else {
                    continue;
                };
                if r.source_id != p.source_id
                    || text(r.intent.get("trust_accept")).as_deref() != Some(id_text.as_str())
                {
                    continue;
                }
                out.push(json!({
                    "proposal_id": p.id,
                    "source_id": r.source_id,
                    "slug": r.slug,
                    "page_id": r.page_id,
                    "row_num": row_num,
                    "receipt_id": r.id,
                    "change": text(p.before_state.get("change")),
                    "writer_tier": text(p.before_state.get("writer_tier")),
                }));
            }
        }
        Ok(out)
    }
}
