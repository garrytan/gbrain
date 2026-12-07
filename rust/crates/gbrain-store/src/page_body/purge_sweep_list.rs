//! `listDerivationPurgeSweeps` (`src/core/engine-sql/doctor-persistence.ts`): each recorded derivation sweep with the
//! request that made it, its source and its age, oldest first.
//!
//! The records are those of `purge_record.rs`. A record's key is the persistence request's id, and the statement joins
//! that request to report the client's request id, which is null once the request row is gone (`LEFT JOIN`). The store
//! walks no sweep under a statement budget or a scope lock, so no record is stalled and none has a stall or pending
//! reason, as `readDerivationPurgeState` answers.

use super::purge_record::SweepRecord;
use super::{DERIVATION_PURGE, kind_key};
use crate::Store;
use crate::cli_reads::pg_text::timestamptz_text;
use crate::error::Result;
use crate::facts::purge_probe::each_json;
use crate::kv::KvRead;
use crate::persistence::request_by_id;
use serde_json::{Value, json};

/// The rows of `ORDER BY x.created_at, x.request_id`.
pub(crate) fn list_derivation_purge_sweeps_in(read: &dyn KvRead) -> Result<Value> {
    let mut records: Vec<SweepRecord> = Vec::new();
    each_json::<SweepRecord>(read, &kind_key(DERIVATION_PURGE), &mut |_, record| {
        records.push(record);
        Ok(true)
    })?;
    records.sort_by(|a, b| {
        (a.created_at_us, a.request_id.as_str()).cmp(&(b.created_at_us, b.request_id.as_str()))
    });
    let mut rows = Vec::with_capacity(records.len());
    for record in records {
        let request = request_by_id(read, &record.request_id)?;
        rows.push(json!({
            "request_id": request.map(|r| r.request_id),
            "source_id": record.source_id,
            "stalled": false,
            "reason": null,
            "pending_reason": null,
            "created_at": timestamptz_text(record.created_at_us),
        }));
    }
    Ok(Value::Array(rows))
}

impl Store {
    /// `listDerivationPurgeSweeps()`.
    pub fn list_derivation_purge_sweeps(&self) -> Result<Value> {
        list_derivation_purge_sweeps_in(&*self.read()?)
    }
}
