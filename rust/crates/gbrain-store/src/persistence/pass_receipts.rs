//! `listPassAdmittedReceipts(sourceId, passId)` (`src/core/engine-sql/doctor-brain.ts`): the failed,
//! conflicted or cancelled write requests of one source whose intent names one managed-sync pass.
//!
//! The statement has no `ORDER BY`; the rows come in the order the requests were admitted (their
//! creation time, then their journal sequence).

use super::{all_requests, json_text};
use crate::Store;
use crate::error::Result;
use crate::kv::KvRead;
use serde_json::{Value, json};

/// `intent->>'passId' = $2` over the requests of `source_id` in a terminal-failure state.
pub(crate) fn list_pass_admitted_receipts_in(
    read: &dyn KvRead,
    source_id: &str,
    pass_id: &str,
) -> Result<Value> {
    let mut hits: Vec<_> = all_requests(read)?
        .into_iter()
        .filter(|r| {
            r.source_id == source_id
                && matches!(r.state.as_str(), "failed" | "conflict" | "cancelled")
                && json_text(r.intent.get("passId")).as_deref() == Some(pass_id)
        })
        .collect();
    hits.sort_by_key(|r| (r.created_at_us, r.sequence));
    Ok(Value::Array(
        hits.into_iter()
            .map(|r| {
                json!({
                    "source_id": r.source_id,
                    "error_code": r.error_code,
                    "error_message": r.error_message,
                    "error_detail": r.extra.get("error_detail").cloned().unwrap_or(Value::Null),
                })
            })
            .collect(),
    ))
}

impl Store {
    /// `listPassAdmittedReceipts(sourceId, passId)`.
    pub fn list_pass_admitted_receipts(&self, source_id: &str, pass_id: &str) -> Result<Value> {
        list_pass_admitted_receipts_in(&*self.read()?, source_id, pass_id)
    }
}
