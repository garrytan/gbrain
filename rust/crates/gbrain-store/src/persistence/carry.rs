//! The managed carry: the calls that move a managed brain's `persistence_*` state (and the few relations that go
//! with it) from the primary into the shadow store, as native records, before an engine swap (`gbrain engine swap
//! --to rust`). See rust/docs/store/persistence.md, "Managed carry".
//!
//! The relations are not in the seed's plan (`seedPlan` and its digest are the same bytes on every brain): they have
//! their own, [`Store::managed_carry_plan`], which names each relation, its primary key columns, the columns the
//! store accepts (the whole table; a column outside the list, or one a row leaves out, is refused naming it) and how it
//! is carried:
//!
//! - `rows`: each row is written as the record the native members already read, upserted by its key.
//! - `derived`: the store holds the fact elsewhere (`git_canonical_brain` is the count of Git-canonical sources;
//!   `persistence_writer_protocols` folds into the shared-publication flag) or keeps nothing (`persistence_consumers`).
//!   The row is checked and its digest kept, and [`Store::carry_managed_finish`] checks it against the records it
//!   derives from. A `persistence_consumers` row is kept as a digest entry; finish refuses a live one (see `check_consumers`).
//!
//! Every row comes with the sort key and 32-byte digest the caller computed (`src/shadow/follow-digest.ts`). The store
//! keeps them as one entry per row under its own prefix, `M carry_digest/<relation>/<sort>`, never under the seed's
//! `shadow_digest/`, with the columns it needs to find the record again. [`Store::carry_managed_digest`] hashes the
//! entries as `relationDigest` does (`u32be(len sort) || sort || digest`, in sort order).
//!
//! The writes are seed-trust writes through `Store::write`, so a `fenced` swap fence refuses them
//! (`engine_swap_write_fenced`) until [`Store::release_swap_fence`] or the run's accept.
//!
//! What derives from the records is rebuilt by [`Store::carry_managed_finish`], from the records alone, so it is safe
//! to run again after a crash: the request-id index, the effect claim-order index, the `journal_outstanding` counters
//! and a `next_sequence` above every carried sequence and the primary's sequence floor (`journal::rebuild_request_indexes`,
//! `effects::rebuild_order_index`), then the checks of the derived relations, then the store identity: the format
//! record's `brain_id` and creation time are set to `persistence_brain.brain_id` and `writer_version_cutoff`.

mod derive;
mod publication;
mod rows;
mod validate;
#[cfg(test)]
mod tests;

use self::rows::{Kind, Spec, native, spec, specs};
pub(crate) use publication::source_has_current_protocol_2;
use crate::error::{
    CONSTRAINT_VIOLATION, INVALID_ARGUMENT, INVALID_STATE, Result, STORE_CORRUPT, StoreError,
};
use crate::kv::{KvRead, KvWrite, prefix_end};
use crate::seed::{
    DigestInput, IntervalDigest, Row, SeedRow, carry_check_owner, carry_claim, seed_trust,
};
use crate::{Store, StoredFormat, get_json, keys, put_json};
use serde::{Deserialize, Serialize};
use sha2::{Digest as _, Sha256};
use std::collections::{BTreeMap, BTreeSet};

/// The most sort keys one carry call names.
pub const MAX_SORTS: usize = 5000;

use crate::swap_fence::{CARRY_SEAL as SEAL, CARRY_STATE as STATE};
/// The meta record holding what the last finish answered, until a carry write voids it.
const RECEIPT: &str = "carry_finish";

// ---- results -------------------------------------------------------------------------------

/// One relation of [`Store::managed_carry_plan`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CarryRelation {
    pub relation: &'static str,
    pub key: &'static [&'static str],
    pub columns: &'static [&'static str],
    /// `rows` or `derived`.
    pub carry: &'static str,
}

/// What [`Store::managed_carry_plan`] returns.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CarryPlan {
    pub version: u32,
    pub relations: Vec<CarryRelation>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CarryStored {
    pub stored: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CarryCleared {
    pub cleared: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CarryDeleted {
    pub deleted: u64,
}

/// One digest entry as [`Store::carry_managed_entries`] reports it: `digest` is `None` for a sort key with no entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CarryEntryInfo {
    pub sort: String,
    pub digest: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CarryRelationDigest {
    pub relation: String,
    pub rows: u64,
    pub digest: String,
}

/// What finish left the store at.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CarryFloors {
    /// The next `persistence_requests.sequence` the store hands out.
    pub next_sequence: u64,
    /// The largest carried request `sequence`, 0 with no request.
    pub max_sequence: u64,
    /// Request records stored, and how many are not terminal (the `journal_outstanding` counter).
    pub requests: u64,
    pub outstanding: i64,
    /// Effect records stored and the largest effect id.
    pub effects: u64,
    pub max_effect_id: i64,
    /// The store identity after finish.
    pub brain_id: String,
    /// What finish did with the shared-skill publication flag the brain row carries: `adopted`, `not_adopted` (the
    /// row enables it but a worktree the primary would let publish has no protocol-2 registration at its current
    /// owner epoch), or `off` (the row does not enable it).
    pub shared_publication: String,
    /// Consumer rows the primary lists whose heartbeat had lapsed by `primaryNow`: they are not carried (the store
    /// keeps no consumer rows), and their digest entries stay in the relation's rows and digest.
    pub stale_consumers: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CarryFinish {
    pub relations: Vec<CarryRelationDigest>,
    pub floors: CarryFloors,
}

// ---- the digest entries --------------------------------------------------------------------

/// One entry: the caller's 32-byte row digest, the columns kept to find the record again and, for a relation stored
/// as native records, the SHA-256 of the record's bytes as the carry wrote them (`native_fp`). Finish compares it with
/// the record it finds, so a native write that changed a carried record after the copy is refused.
///
/// Stored as `digest(32) || json`, or `digest(32) || 0x01 || native_fp(32) || json` when the fingerprint is kept
/// (JSON never starts with 0x01, so an entry an earlier build wrote reads with no fingerprint).
struct CarryEntry {
    digest: [u8; 32],
    native_fp: Option<[u8; 32]>,
    row: SeedRow,
}

/// The fingerprint of one native record.
fn fingerprint(value: &[u8]) -> [u8; 32] {
    Sha256::digest(value).into()
}

const FP_MARK: u8 = 0x01;

impl CarryEntry {
    fn encode(&self) -> Result<Vec<u8>> {
        let mut out = self.digest.to_vec();
        if let Some(fp) = &self.native_fp {
            out.push(FP_MARK);
            out.extend_from_slice(fp);
        }
        out.extend_from_slice(&serde_json::to_vec(&self.row)?);
        Ok(out)
    }

    fn decode(bytes: &[u8]) -> Result<CarryEntry> {
        let corrupt = || StoreError::new(STORE_CORRUPT, "bad carry digest entry");
        let digest = bytes
            .get(..32)
            .and_then(|b| <[u8; 32]>::try_from(b).ok())
            .ok_or_else(corrupt)?;
        let (native_fp, json) = if bytes.get(32) == Some(&FP_MARK) {
            let fp = bytes
                .get(33..65)
                .and_then(|b| <[u8; 32]>::try_from(b).ok())
                .ok_or_else(corrupt)?;
            (Some(fp), &bytes[65..])
        } else {
            (None, &bytes[32..])
        };
        let row = serde_json::from_slice(json).map_err(|_| corrupt())?;
        Ok(CarryEntry {
            digest,
            native_fp,
            row,
        })
    }
}

fn prefix(relation: &str) -> Vec<u8> {
    keys::meta(&format!("carry_digest/{relation}/"))
}

fn entry_key(relation: &str, sort: &[u8]) -> Vec<u8> {
    let mut key = prefix(relation);
    key.extend_from_slice(sort);
    key
}

fn read_entry(read: &dyn KvRead, relation: &str, sort: &[u8]) -> Result<Option<CarryEntry>> {
    read.get(&entry_key(relation, sort))?
        .map(|b| CarryEntry::decode(&b))
        .transpose()
}

/// Calls `f` with the sort key and entry of every entry of `relation`, in sort order, one at a time.
fn for_each_entry(
    read: &dyn KvRead,
    relation: &str,
    f: &mut dyn FnMut(&[u8], CarryEntry) -> Result<()>,
) -> Result<()> {
    let prefix = prefix(relation);
    let end = prefix_end(&prefix).unwrap_or_else(|| vec![0xFF; 64]);
    let mut failure = None;
    read.scan(
        &prefix,
        &end,
        false,
        &mut |k, v| match CarryEntry::decode(v).and_then(|e| f(&k[prefix.len()..], e)) {
            Ok(()) => true,
            Err(e) => {
                failure = Some(e);
                false
            }
        },
    )?;
    failure.map_or(Ok(()), Err)
}

/// The rows and digest of every entry of `relation`, hashed as the scan reaches each (`relation_digest_stream`'s
/// algebra: `u32be(len sort) || sort || digest`).
fn digest_of(read: &dyn KvRead, relation: &str) -> Result<IntervalDigest> {
    let mut hasher = Sha256::new();
    let mut rows = 0u64;
    for_each_entry(read, relation, &mut |sort, entry| {
        hasher.update((sort.len() as u32).to_be_bytes());
        hasher.update(sort);
        hasher.update(entry.digest);
        rows += 1;
        Ok(())
    })?;
    Ok(IntervalDigest {
        rows,
        digest: to_hex(&hasher.finalize()),
    })
}

pub(super) fn carried_writer_cutoff(read: &dyn KvRead) -> Result<Option<Option<String>>> {
    Ok(rows_of(read, "persistence_brain")?.first()
        .map(|row| text(row, "writer_version_cutoff").map(str::to_owned)))
}

fn rows_of(read: &dyn KvRead, relation: &str) -> Result<Vec<SeedRow>> {
    let mut out = Vec::new();
    for_each_entry(read, relation, &mut |_, entry| {
        out.push(entry.row);
        Ok(())
    })?;
    Ok(out)
}

fn to_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn parse_hex(what: &str, text: &str) -> Result<Vec<u8>> {
    let bytes = text.as_bytes();
    if !bytes.len().is_multiple_of(2)
        || !bytes.iter().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return Err(invalid(format!(
            "carry: {what} is not lowercase hex of whole bytes"
        )));
    }
    Ok((0..bytes.len() / 2)
        .map(|i| u8::from_str_radix(&text[i * 2..i * 2 + 2], 16).unwrap_or_default())
        .collect())
}

fn invalid(message: impl Into<String>) -> StoreError {
    StoreError::new(INVALID_ARGUMENT, message)
}

// ---- the run -------------------------------------------------------------------------------

#[derive(Serialize, Deserialize)]
struct CarryState {
    run_id: String,
}

/// A run id is 1 to 64 letters, digits, `-` or `_`, as the swap fence takes it. The first write names the run; the
/// store refuses another run's carry calls until it is reseeded.
fn claim_run(tx: &mut dyn KvWrite, run_id: &str) -> Result<()> {
    let ok = !run_id.is_empty()
        && run_id.len() <= 64
        && run_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    if !ok {
        return Err(invalid(
            "a carry run id is 1 to 64 letters, digits, '-' or '_'",
        ));
    }
    match get_json::<CarryState>(&*tx, &keys::meta(STATE))? {
        Some(state) if state.run_id != run_id => Err(StoreError::new(
            INVALID_STATE,
            format!(
                "the store holds carried rows of run {} and refuses calls of run {run_id}",
                state.run_id
            ),
        )),
        Some(_) => Ok(()),
        None => put_json(
            tx,
            &keys::meta(STATE),
            &CarryState {
                run_id: run_id.to_owned(),
            },
        ),
    }
}

fn check_columns(spec: &Spec, row: &SeedRow) -> Result<()> {
    if let Some(col) = row.keys().find(|c| !spec.columns.contains(&c.as_str())) {
        return Err(invalid(format!(
            "carry {}: unknown column {col}",
            spec.relation
        )));
    }
    if let Some(col) = spec.columns.iter().find(|c| !row.contains_key(**c)) {
        return Err(invalid(format!(
            "carry {}: missing column {col}",
            spec.relation
        )));
    }
    Ok(())
}

/// Every entry sent is the one its row derives (`derive.rs`), and no two rows of the call share a sort key with
/// different native records: either would let a batch pair a row with another row's entry, or leave a native record
/// no entry can find.
fn check_entries(spec: &Spec, rows: &[SeedRow], entries: &[(Vec<u8>, [u8; 32])]) -> Result<()> {
    let mut seen: BTreeMap<Vec<u8>, Option<Vec<u8>>> = BTreeMap::new();
    for (n, (row, (sort, digest))) in rows.iter().zip(entries).enumerate() {
        derive::check_entry(spec, row, sort, digest)
            .map_err(|e| StoreError::new(e.code, format!("{} (row {n})", e.message)))?;
        let native_key = native(spec.relation)
            .map(|nat| (nat.key)(&identity_of(spec, row)))
            .transpose()?;
        if let Some(previous) = seen.insert(sort.clone(), native_key.clone())
            && previous != native_key
        {
            return Err(StoreError::new(
                INVALID_ARGUMENT,
                format!(
                    "carry_entry_mismatch: {}: two rows share the sort key {} and hold different native records (row {n})",
                    spec.relation,
                    to_hex(sort)
                ),
            ));
        }
    }
    Ok(())
}

/// Seals the carry. [`Store::accept_swap_fence`] calls it inside the accept's own transaction: from then on the native
/// store is the authority and its writers run, whatever a later run does to the fence marker. A store that holds no
/// carry (a swap that carried nothing) is not sealed.
fn sealed(read: &dyn KvRead) -> Result<bool> {
    Ok(read.get(&keys::meta(SEAL))?.is_some())
}

/// Once the carry is sealed (the swap fence was accepted) the native store is the authority and its writers run: a
/// carry write (a replayed pre-copy batch, a delete, a clear) would overwrite what they committed. Every carry write
/// reads the seal on its own transaction, so it serializes against the acceptance. `carry_sealed` is the message
/// prefix.
fn refuse_sealed(tx: &dyn KvRead) -> Result<()> {
    if sealed(tx)? {
        return Err(StoreError::new(
            INVALID_STATE,
            "carry_sealed: the engine swap fence was accepted; the carry takes no more rows, deletes or clears",
        ));
    }
    Ok(())
}

/// A carry write changes what finish answers: the stored receipt no longer describes the store.
fn void_receipt(tx: &mut dyn KvWrite) -> Result<()> {
    tx.delete(&keys::meta(RECEIPT))
}

/// A relation whose native key is not its SQL key (`persistence_effects`: `(request_id, kind)`;
/// `persistence_topology_changes`: `(principal_id, request_id)`) can change the native key of a row under one sort key.
/// The entry the new row replaces is the only thing that names the old record, so the old record goes in the same
/// write, by `remove`'s own guard (a record another row took over stays).
fn drop_moved_record(tx: &mut dyn KvWrite, spec: &Spec, sort: &[u8], row: &SeedRow) -> Result<()> {
    let Some(nat) = native(spec.relation) else {
        return Ok(());
    };
    let Some(old) = read_entry(&*tx, spec.relation, sort)? else {
        return Ok(());
    };
    if (nat.key)(&old.row)? != (nat.key)(&identity_of(spec, row))? {
        (spec.remove)(tx, &old.row)?;
    }
    Ok(())
}

fn identity_of(spec: &Spec, row: &SeedRow) -> SeedRow {
    let columns: &[&str] = if spec.keep_row {
        spec.columns
    } else {
        spec.identity
    };
    columns
        .iter()
        .filter_map(|c| Some(((*c).to_owned(), row.get(*c)?.clone())))
        .collect()
}

fn parse_sorts(sorts: &[String]) -> Result<Vec<Vec<u8>>> {
    if sorts.len() > MAX_SORTS {
        return Err(invalid(format!(
            "carry: at most {MAX_SORTS} sort keys per call"
        )));
    }
    sorts.iter().map(|s| parse_hex("a sort key", s)).collect()
}

// ---- the calls -----------------------------------------------------------------------------

impl Store {
    /// `managedCarryPlan()`: the carried relations. Read only; needs no seed.
    pub fn managed_carry_plan(&self) -> CarryPlan {
        CarryPlan {
            version: 1,
            relations: specs()
                .iter()
                .map(|s| CarryRelation {
                    relation: s.relation,
                    key: s.key,
                    columns: s.columns,
                    carry: if s.kind == Kind::Rows {
                        "rows"
                    } else {
                        "derived"
                    },
                })
                .collect(),
        }
    }

    /// `carryManagedRows({ seedId, runId, relation, rows, digests })`: stores each row as its native record (or checks
    /// it, for a derived relation) and its digest entry, in one write. `digests` align with `rows`. A row with an
    /// unknown or missing column, or one the store cannot hold, refuses the whole call and writes nothing.
    pub fn carry_managed_rows(
        &self,
        seed_id: &str,
        run_id: &str,
        relation: &str,
        rows: Vec<SeedRow>,
        digests: &[DigestInput],
    ) -> Result<CarryStored> {
        let spec = spec(relation)?;
        if digests.len() != rows.len() {
            return Err(invalid(format!(
                "carry {relation}: {} rows and {} digests",
                rows.len(),
                digests.len()
            )));
        }
        let parsed = digests
            .iter()
            .map(|d| {
                let sort = parse_hex("a sort key", &d.sort)?;
                let digest = <[u8; 32]>::try_from(parse_hex("a row digest", &d.digest)?)
                    .map_err(|_| invalid("carry: a row digest is 32 bytes"))?;
                Ok((sort, digest))
            })
            .collect::<Result<Vec<_>>>()?;
        for row in &rows {
            check_columns(spec, row)?;
        }
        check_entries(spec, &rows, &parsed)?;
        let _run = crate::swap_fence::RunScope::open(run_id);
        let stored = self.write_as(seed_trust(), |tx| {
            refuse_sealed(&*tx)?;
            carry_claim(tx, seed_id)?;
            claim_run(tx, run_id)?;
            void_receipt(tx)?;
            for (n, row) in rows.iter().enumerate() {
                drop_moved_record(tx, spec, &parsed[n].0, row)?;
                (spec.put)(tx, &Row { relation, row }).map_err(|e| {
                    // A refusal with a `carry_<reason>:` prefix keeps it first (the shadow child reads it); the row follows.
                    let message = if e.message.starts_with("carry_") {
                        format!("{} (row {n})", e.message)
                    } else {
                        format!("{relation} row {n}: {}", e.message)
                    };
                    StoreError::new(e.code, message)
                })?;
                let (sort, digest) = &parsed[n];
                let identity = identity_of(spec, row);
                // The record `put` wrote, as it stands now: finish refuses a record that no longer reads so.
                let native_fp = match native(relation) {
                    Some(nat) if spec.kind == Kind::Rows => tx
                        .get(&(nat.key)(&identity)?)?
                        .map(|bytes| fingerprint(&bytes)),
                    _ => None,
                };
                let entry = CarryEntry {
                    digest: *digest,
                    native_fp,
                    row: identity,
                };
                tx.put(&entry_key(relation, sort), &entry.encode()?)?;
            }
            Ok(rows.len() as u64)
        })?;
        self.publish_seeded_format()?;
        Ok(CarryStored { stored })
    }

    /// `carryManagedDelete({ seedId, runId, relation, sorts })`: removes the native record and the digest entry of each
    /// sort key (hex). A sort key with no entry is skipped. `deleted` counts the entries removed.
    pub fn carry_managed_delete(
        &self,
        seed_id: &str,
        run_id: &str,
        relation: &str,
        sorts: &[String],
    ) -> Result<CarryDeleted> {
        let spec = spec(relation)?;
        let sorts = parse_sorts(sorts)?;
        let _run = crate::swap_fence::RunScope::open(run_id);
        let deleted = self.write_as(seed_trust(), |tx| {
            refuse_sealed(&*tx)?;
            carry_claim(tx, seed_id)?;
            claim_run(tx, run_id)?;
            void_receipt(tx)?;
            let mut deleted = 0u64;
            for sort in &sorts {
                let Some(entry) = read_entry(&*tx, relation, sort)? else {
                    continue;
                };
                (spec.remove)(tx, &entry.row)?;
                tx.delete(&entry_key(relation, sort))?;
                deleted += 1;
            }
            Ok(deleted)
        })?;
        self.publish_seeded_format()?;
        Ok(CarryDeleted { deleted })
    }

    /// `carryManagedClear({ seedId, runId, relation })`: removes every native record the run carried for `relation`
    /// and every digest entry of it, in one write, so the run can start that relation's pre-copy again (the primary
    /// truncated it, or change tracking was lost). `cleared` counts the entries removed. A relation with none clears
    /// nothing and succeeds.
    pub fn carry_managed_clear(
        &self,
        seed_id: &str,
        run_id: &str,
        relation: &str,
    ) -> Result<CarryCleared> {
        let spec = spec(relation)?;
        let _run = crate::swap_fence::RunScope::open(run_id);
        let cleared = self.write_as(seed_trust(), |tx| {
            refuse_sealed(&*tx)?;
            carry_claim(tx, seed_id)?;
            claim_run(tx, run_id)?;
            void_receipt(tx)?;
            let mut held: Vec<(Vec<u8>, SeedRow)> = Vec::new();
            for_each_entry(&*tx, relation, &mut |sort, entry| {
                held.push((sort.to_vec(), entry.row));
                Ok(())
            })?;
            for (sort, row) in &held {
                (spec.remove)(tx, row)?;
                tx.delete(&entry_key(relation, sort))?;
            }
            Ok(held.len() as u64)
        })?;
        self.publish_seeded_format()?;
        Ok(CarryCleared { cleared })
    }

    /// `carryManagedEntries({ seedId, relation, sorts })`: the digest of each sort key (hex), in the order asked;
    /// `digest` is null where the store holds none. Read only.
    pub fn carry_managed_entries(
        &self,
        seed_id: &str,
        relation: &str,
        sorts: &[String],
    ) -> Result<Vec<CarryEntryInfo>> {
        spec(relation)?;
        let parsed = parse_sorts(sorts)?;
        let read = self.read()?;
        carry_check_owner(&*read, seed_id)?;
        sorts
            .iter()
            .zip(&parsed)
            .map(|(text, sort)| {
                Ok(CarryEntryInfo {
                    sort: text.clone(),
                    digest: read_entry(&*read, relation, sort)?.map(|e| to_hex(&e.digest)),
                })
            })
            .collect()
    }

    /// `carryManagedDigest({ seedId, relation })`: the entry count and digest of the whole relation. Read only.
    pub fn carry_managed_digest(&self, seed_id: &str, relation: &str) -> Result<IntervalDigest> {
        spec(relation)?;
        let read = self.read()?;
        carry_check_owner(&*read, seed_id)?;
        digest_of(&*read, relation)
    }

    /// `carryManagedFinish({ seedId, runId })`: rebuilds what derives from the carried records, checks the derived
    /// relations, adopts the store identity, and answers the rows and digest of every relation with the floors it
    /// left. Idempotent: a second call writes the same bytes. A failed check writes nothing.
    pub fn carry_managed_finish(
        &self,
        seed_id: &str,
        run_id: &str,
        primary_now: Option<&str>,
    ) -> Result<CarryFinish> {
        self.carry_managed_finish_with_floor(seed_id, run_id, primary_now, None)
    }

    /// [`Store::carry_managed_finish`] with the primary's sequence high-water mark: the last value
    /// `persistence_requests_sequence_seq` handed out (0 when none). The counter moves past it as well as past every
    /// carried request, so a deleted or rolled-back request cannot have its sequence handed out again.
    pub fn carry_managed_finish_with_floor(
        &self,
        seed_id: &str,
        run_id: &str,
        primary_now: Option<&str>,
        primary_sequence_floor: Option<&str>,
    ) -> Result<CarryFinish> {
        // Identity publication changes the shared handle and FORMAT outside the transaction.
        // An outer rollback cannot undo either, so refuse before staging any carry writes.
        if self.bound.is_some() {
            return Err(StoreError::new(
                INVALID_STATE,
                "carry finish changes the brain identity and cannot run inside a transaction",
            ));
        }
        let floor = match primary_sequence_floor {
            None => None,
            Some(text) => Some(text.parse::<u64>().map_err(|_| {
                StoreError::invalid(format!(
                    "carry finish primarySequenceFloor: {text:?} is not a non-negative integer"
                ))
            })?),
        };
        let now_us = match primary_now {
            None => None,
            Some(text) => Some(crate::seed::decode::timestamp_us(text).ok_or_else(|| {
                StoreError::invalid(format!(
                    "carry finish primaryNow: {text:?} is not an ISO-8601 instant"
                ))
            })?),
        };
        let _run = crate::swap_fence::RunScope::open(run_id);
        let mut finish = self.write_as(seed_trust(), |tx| {
            carry_claim(tx, seed_id)?;
            claim_run(tx, run_id)?;
            if sealed(&*tx)? {
                // A retry after acceptance: the carry is sealed, so the answer is the one the last finish stored.
                return match get_json::<CarryFinish>(&*tx, &keys::meta(RECEIPT))? {
                    Some(receipt) => Ok(receipt),
                    None => Err(StoreError::new(
                        INVALID_STATE,
                        "carry_sealed: the engine swap fence was accepted and the store holds no finish receipt",
                    )),
                };
            }
            let brain = rows_of(&*tx, "persistence_brain")?;
            if brain.len() != 1 || text(&brain[0], "singleton") != Some("1") {
                return Err(StoreError::new(
                    INVALID_STATE,
                    "carry_incomplete: persistence_brain must contain singleton 1 before finish",
                ));
            }
            let stale_consumers = check_consumers(&*tx, now_us)?;
            let requests = crate::journal::rebuild_request_indexes(tx)?;
            if let Some(floor) = floor {
                crate::journal::raise_request_sequence(tx, floor)?;
            }
            let (effects, max_effect_id) = super::effects::rebuild_order_index(tx)?;
            check_unique_credentials(&*tx)?;
            check_effects_name_requests(&*tx)?;
            validate::topology(&*tx)?;
            check_native_records(&*tx)?;
            check_git_canonical(&*tx)?;
            check_writer_protocols(&*tx)?;
            adopt_identity(tx)?;
            let shared_publication = adopt_publication_flag(tx)?;
            // The run's fence goes up in the transaction that verifies the carry: a native write can neither land
            // between the checks above and the fence (it would make them stale) nor after finish.
            crate::swap_fence::fence_in(tx, run_id)?;
            let mut relations = Vec::new();
            for s in specs() {
                let d = digest_of(&*tx, s.relation)?;
                relations.push(CarryRelationDigest {
                    relation: s.relation.to_owned(),
                    rows: d.rows,
                    digest: d.digest,
                });
            }
            let finish = CarryFinish {
                relations,
                floors: CarryFloors {
                    next_sequence: crate::journal::max_sequence(&*tx)? + 1,
                    max_sequence: requests.max_sequence,
                    requests: requests.requests,
                    outstanding: requests.outstanding,
                    effects,
                    max_effect_id,
                    brain_id: get_json::<StoredFormat>(&*tx, &keys::meta("format"))?
                        .map(|f| f.brain_id)
                        .unwrap_or_default(),
                    shared_publication: shared_publication.to_owned(),
                    stale_consumers,
                },
            };
            put_json(tx, &keys::meta(RECEIPT), &finish)?;
            Ok(finish)
        })?;
        self.publish_seeded_format()?;
        // Every answer, a retry and a sealed receipt included, leaves the handle and `FORMAT` at the committed identity.
        self.reconcile_identity()?;
        finish.floors.brain_id = self.brain_id();
        Ok(finish)
    }
}

impl Store {
    /// Moves the open handle and `FORMAT` to the brain id the committed format record holds. The record commits with
    /// the carry; `FORMAT` follows by atomic rename. A failed rename leaves the record ahead of the file, so every
    /// finish compares the record with the handle and the file, and a retry repairs what an earlier call left.
    fn reconcile_identity(&self) -> Result<()> {
        // Seed publication uses the same FORMAT.tmp; hold its lock through read, compare and rename.
        let _publishing = crate::seed::PUBLISH_FORMAT
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let stored: Option<StoredFormat> = get_json(&*self.read()?, &keys::meta("format"))?;
        let Some(stored) = stored else {
            return Ok(());
        };
        if let Some(dir) = &self.dir
            && crate::format::read(dir)?.is_none()
        {
            // Not a success: the committed identity is not on disk, and a store reopened without `FORMAT` would not
            // carry it.
            return Err(StoreError::new(
                crate::error::STORE_IO,
                "FORMAT is missing from the brain directory, so the carried brain identity could not be published; reopen the store to rebuild it",
            ));
        }
        if self.brain_id() != stored.brain_id {
            self.set_brain_id(&stored.brain_id);
        }
        if let Some(dir) = &self.dir
            && let Some(mut on_disk) = crate::format::read(dir)?
            && on_disk.brain_id != stored.brain_id
        {
            on_disk.brain_id = stored.brain_id;
            crate::format::write(dir, &on_disk)?;
        }
        Ok(())
    }
}

// ---- finish: checks and identity -----------------------------------------------------------

/// A consumer heartbeat older than this on the primary's clock has lapsed (`CONSUMER_LAPSED_MS` in
/// `src/core/persistence/consumer-heartbeat.ts`); the owner scans stop counting it.
const CONSUMER_LAPSED_US: i64 = 60_000_000;

/// The store keeps no consumer rows, so a consumer the primary still lists would be dropped by the swap. A row whose
/// heartbeat had lapsed at `now_us` (the primary's clock) is a dead process's leftover: it is not carried, and
/// the count is answered. Any other row refuses (`invalid_state`, `carry_consumer_live`). With no `now_us` every row
/// counts as live. The rows stay in the relation's digest, so the finish digest still equals the primary's.
fn check_consumers(read: &dyn KvRead, now_us: Option<i64>) -> Result<u64> {
    let mut stale = 0;
    for row in rows_of(read, "persistence_consumers")? {
        let renewed = text(&row, "renewed_at").and_then(crate::seed::decode::timestamp_us);
        if let (Some(now), Some(renewed)) = (now_us, renewed)
            && now - renewed >= CONSUMER_LAPSED_US
        {
            stale += 1;
            continue;
        }
        return Err(StoreError::new(
            INVALID_STATE,
            format!(
                "carry_consumer_live: persistence_consumers: host {} pid {} is still listed as a consumer (renewed {}); the Rust store keeps no consumer rows. Stop every consumer, then retry",
                text(&row, "host_id").unwrap_or("?"),
                text(&row, "pid").unwrap_or("?"),
                text(&row, "renewed_at").unwrap_or("?")
            ),
        ));
    }
    Ok(stale)
}

/// `persistence_local_writers_credential_hash_key`: two writers may not share a credential hash.
fn check_unique_credentials(read: &dyn KvRead) -> Result<()> {
    let mut seen = BTreeSet::new();
    let mut failure = None;
    crate::kv::scan_prefix(read, &[keys::WRITER], false, &mut |_, v| {
        let hash = serde_json::from_slice::<serde_json::Value>(v)
            .ok()
            .and_then(|v| {
                v.get("credential_hash")
                    .and_then(|h| h.as_str().map(str::to_owned))
            });
        match hash {
            Some(hash) if seen.insert(hash.clone()) => true,
            _ => {
                failure = Some(StoreError::new(
                    CONSTRAINT_VIOLATION,
                    "persistence_local_writers_credential_hash_key: two local writers share one credential hash",
                ));
                false
            }
        }
    })?;
    failure.map_or(Ok(()), Err)
}

/// Every digest entry of a `rows` relation has its native record, and the relation holds no other native record: the
/// keys the entries name are exactly the keys under the relation's prefix, so the counts are equal. A mismatch is
/// `invalid_state` with the `carry_native_mismatch` message prefix, naming the relation and a sort key or key.
fn check_native_records(read: &dyn KvRead) -> Result<()> {
    for s in specs().iter().filter(|s| s.kind == Kind::Rows) {
        let Some(n) = native(s.relation) else {
            continue;
        };
        // (native key, sort key, fingerprint)
        type Wanted = (Vec<u8>, Vec<u8>, Option<[u8; 32]>);
        let mut wanted: Vec<Wanted> = Vec::new();
        for_each_entry(read, s.relation, &mut |sort, entry| {
            wanted.push(((n.key)(&entry.row)?, sort.to_vec(), entry.native_fp));
            Ok(())
        })?;
        let prefix = (n.prefix)()?;
        let mut held: BTreeMap<Vec<u8>, [u8; 32]> = BTreeMap::new();
        crate::kv::scan_prefix(read, &prefix, false, &mut |k, v| {
            held.insert(k.to_vec(), fingerprint(v));
            true
        })?;
        let named: BTreeSet<&Vec<u8>> = wanted.iter().map(|(k, _, _)| k).collect();
        let mismatch = |what: String| {
            StoreError::new(
                INVALID_STATE,
                format!(
                    "carry_native_mismatch: {}: {} digest entries, {} native records: {what}",
                    s.relation,
                    wanted.len(),
                    held.len()
                ),
            )
        };
        if let Some((_, sort, _)) = wanted.iter().find(|(k, _, _)| !held.contains_key(k)) {
            return Err(mismatch(format!(
                "the entry with sort {} has no native record",
                to_hex(sort)
            )));
        }
        if let Some(k) = held.keys().find(|k| !named.contains(k)) {
            return Err(mismatch(format!(
                "the native record under key {} has no digest entry",
                to_hex(k)
            )));
        }
        if named.len() != wanted.len() {
            return Err(mismatch("two entries name one native record".into()));
        }
        // The same keys are there; each record must still be the bytes the carry wrote. A native writer that reached
        // the store after the copy (a mode change, a counter bump, a request moving state) would otherwise be
        // certified as the primary's row.
        if let Some((key, sort, fp)) = wanted
            .iter()
            .find(|(k, _, fp)| fp.is_none_or(|fp| held.get(k) != Some(&fp)))
        {
            let how = if fp.is_some() {
                "no longer the record the carry wrote"
            } else {
                "carried with no fingerprint (carry the relation again)"
            };
            return Err(StoreError::new(
                INVALID_STATE,
                format!(
                    "carry_native_changed: {}: the native record under key {} (entry sort {}) is {how}",
                    s.relation,
                    to_hex(key),
                    to_hex(sort)
                ),
            ));
        }
    }
    Ok(())
}

/// `persistence_effects_request_id_fkey`: every effect names a carried request.
fn check_effects_name_requests(read: &dyn KvRead) -> Result<()> {
    let mut requests = BTreeSet::new();
    crate::kv::scan_prefix(read, &[keys::PERSISTENCE, 0x05], false, &mut |_, v| {
        let request = serde_json::from_slice::<serde_json::Value>(v)
            .ok()
            .and_then(|v| {
                v.get("request_id")
                    .and_then(|r| r.as_str().map(str::to_owned))
            })
            .unwrap_or_default();
        requests.insert(request);
        true
    })?;
    // Looked up after the scan: a read inside a scan callback would open the table twice.
    for request in requests {
        if read.get(&keys::request(&request))?.is_none() {
            return Err(StoreError::new(
                CONSTRAINT_VIOLATION,
                format!(
                    "persistence_effects_request_id_fkey: an effect names request {request}, which was not carried"
                ),
            ));
        }
    }
    Ok(())
}

fn text<'a>(row: &'a SeedRow, col: &str) -> Option<&'a str> {
    row.get(col).and_then(|v| v.as_deref())
}

/// `git_canonical_brain.strict_sources` is the count of sources whose `config.canonical` is `git`, which the store
/// derives from the source records (`get_source_strictness`): the carried count must equal it.
fn check_git_canonical(read: &dyn KvRead) -> Result<()> {
    let rows = rows_of(read, "git_canonical_brain")?;
    let Some(row) = rows.first() else {
        return Ok(());
    };
    let held = crate::sources::all_sources(read)?
        .iter()
        .filter(|s| {
            s.config
                .get("canonical")
                .and_then(serde_json::Value::as_str)
                == Some("git")
        })
        .count();
    let carried: usize = text(row, "strict_sources")
        .and_then(|n| n.parse().ok())
        .unwrap_or(usize::MAX);
    if carried != held {
        return Err(StoreError::new(
            INVALID_STATE,
            format!(
                "git_canonical_brain.strict_sources is {carried} on the primary; the carried sources hold {held} Git-canonical"
            ),
        ));
    }
    Ok(())
}

/// `persistence_writer_protocols_worktree_id_fkey`: each registered protocol names a carried worktree. The protocol
/// itself folds into the shared-publication flag that `persistence_brain` carries; the store keeps no per-worktree row.
fn check_writer_protocols(read: &dyn KvRead) -> Result<()> {
    for row in rows_of(read, "persistence_writer_protocols")? {
        let worktree = text(&row, "worktree_id")
            .unwrap_or_default()
            .to_ascii_lowercase();
        if read
            .get(&super::worktrees::worktree_key(&worktree))?
            .is_none()
        {
            return Err(StoreError::new(
                CONSTRAINT_VIOLATION,
                format!(
                    "persistence_writer_protocols_worktree_id_fkey: worktree {worktree} was not carried"
                ),
            ));
        }
    }
    Ok(())
}

/// Sets the format record's `brain_id` and creation time to the carried `persistence_brain` row's `brain_id` and
/// `writer_version_cutoff` (the SQL engines key local writer credentials and owner sockets on the brain id, and count
/// writer versions from the cutoff). Returns the new brain id when it changed; the caller then moves the open handle
/// and `FORMAT` after the commit, as a restore does. Nothing changes when the row matches the record.
fn adopt_identity(tx: &mut dyn KvWrite) -> Result<Option<String>> {
    let Some(row) = rows_of(&*tx, "persistence_brain")?.into_iter().next() else {
        return Ok(None);
    };
    let Some(mut format) = get_json::<StoredFormat>(&*tx, &keys::meta("format"))? else {
        return Err(StoreError::new(
            STORE_CORRUPT,
            "the format record went missing",
        ));
    };
    let mut changed = false;
    let mut brain_id = None;
    if let Some(id) = text(&row, "brain_id").map(str::to_ascii_lowercase)
        && id != format.brain_id
    {
        format.rotated_from = Some(std::mem::replace(&mut format.brain_id, id.clone()));
        brain_id = Some(id);
        changed = true;
    }
    if let Some(cutoff) = text(&row, "writer_version_cutoff").and_then(crate::seed::timestamp_us)
        && cutoff != format.created_at_us
    {
        format.created_at_us = cutoff;
        changed = true;
    }
    if changed {
        put_json(tx, &keys::meta("format"), &format)?;
    }
    Ok(brain_id)
}

/// Adopts the shared-skill publication flag the carried `persistence_brain` row holds. The primary lets a source
/// publish only through an active worktree bound to it whose current owner host and epoch have a protocol-2
/// registration (`assertSharedSkillPersistence`; the activation guard asks the same of every such worktree). The store
/// keeps one flag, so it adopts it only when its carried mode is enabled and every worktree bound to a live source
/// meets that; otherwise it keeps the flag off (the floor as carried) and answers `not_adopted`. Returns `adopted`,
/// `not_adopted` or `off`.
fn adopt_publication_flag(tx: &mut dyn KvWrite) -> Result<&'static str> {
    let Some(row) = rows_of(&*tx, "persistence_brain")?.into_iter().next() else {
        return Ok("off");
    };
    let enabled = crate::persistence::brain_managed_in(&*tx)?;
    let wants = text(&row, "skill_bundles_enabled").is_some_and(|v| matches!(v, "t" | "true"));
    let floor = text(&row, "writer_protocol_floor")
        .and_then(|n| n.parse::<i64>().ok())
        .unwrap_or(1);
    let activated = text(&row, "activated_at")
        .and_then(crate::seed::timestamp_us)
        .unwrap_or(0);
    let adopt = enabled && wants && owners_registered(&*tx)?;
    crate::shared_skill_publication::set_publication_flag_in(tx, adopt, floor, activated)?;
    Ok(match (wants, adopt) {
        (false, _) => "off",
        (true, true) => "adopted",
        (true, false) => "not_adopted",
    })
}

/// Every live source that can publish a skill (not archived, with a local path, not the storage shelf) has a source
/// binding of its incarnation, and the binding's worktree is `active` with its owner host and epoch registered at
/// protocol 2. A source with no binding at all fails: the primary refuses a publication for it, and the one flag
/// cannot open for the brain while any such source exists.
fn owners_registered(read: &dyn KvRead) -> Result<bool> {
    let sources: Vec<_> = crate::sources::all_sources(read)?
        .into_iter()
        .filter(|s| !s.archived)
        .collect();
    let live: BTreeSet<(String, String)> = sources
        .iter()
        .map(|s| (s.id.clone(), s.incarnation.to_ascii_lowercase()))
        .collect();
    let mut unbound: BTreeSet<(String, String)> = sources
        .iter()
        .filter(|s| {
            s.local_path.is_some()
                && s.config.get("role").and_then(serde_json::Value::as_str)
                    != Some("storage_manifest")
        })
        .map(|s| (s.id.clone(), s.incarnation.to_ascii_lowercase()))
        .collect();
    let registered: BTreeSet<(String, String, i64)> =
        rows_of(read, "persistence_writer_protocols")?
            .iter()
            .filter(|r| text(r, "protocol_version") == Some("2"))
            .filter_map(|r| {
                Some((
                    text(r, "worktree_id")?.to_ascii_lowercase(),
                    text(r, "host_id")?.to_ascii_lowercase(),
                    text(r, "owner_epoch")?.parse().ok()?,
                ))
            })
            .collect();
    let Some(nat) = native("persistence_source_bindings") else {
        return Ok(true);
    };
    let mut bound: Vec<(String, String, String)> = Vec::new();
    crate::kv::scan_prefix(read, &(nat.prefix)()?, false, &mut |_, v| {
        if let Ok(b) = serde_json::from_slice::<serde_json::Value>(v) {
            let field = |k: &str| {
                b.get(k)
                    .and_then(|x| x.as_str())
                    .map(str::to_ascii_lowercase)
            };
            if let (Some(source), Some(incarnation), Some(worktree)) = (
                b.get("source_id").and_then(|x| x.as_str()),
                field("source_incarnation"),
                field("worktree_id"),
            ) {
                bound.push((source.to_owned(), incarnation, worktree));
            }
        }
        true
    })?;
    // Looked up after the scan: a read inside a scan callback would open the table twice.
    for (source, incarnation, worktree) in bound {
        if !live.contains(&(source.clone(), incarnation.clone())) {
            continue;
        }
        let record: Option<serde_json::Value> =
            get_json(read, &super::worktrees::worktree_key(&worktree))?;
        let covered = record.is_some_and(|w| {
            w.get("state").and_then(|x| x.as_str()) == Some("active")
                && w.get("owner_host_id")
                    .and_then(|x| x.as_str())
                    .zip(w.get("owner_epoch").and_then(serde_json::Value::as_i64))
                    .is_some_and(|(host, epoch)| {
                        registered.contains(&(worktree.clone(), host.to_ascii_lowercase(), epoch))
                    })
        });
        if !covered {
            return Ok(false);
        }
        unbound.remove(&(source, incarnation));
    }
    Ok(unbound.is_empty())
}
