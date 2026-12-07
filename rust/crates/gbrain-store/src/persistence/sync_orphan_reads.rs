//! The request reads of the managed-sync orphan classification (`src/core/engine-sql/managed-sync-orphans.ts`):
//! one source's `persistence_requests` rows with the columns its predicates test
//! (rust/docs/store/repair-bookkeeping.md, "Managed-sync orphans"). The TypeScript store member
//! evaluates the predicates over these rows and the op checkpoint listing.

use super::effects::all_effects;
use super::{all_requests, extra_is_null};
use crate::Store;
use crate::error::Result;
use crate::kv::KvRead;
use serde_json::{Value, json};

/// `listSourceRequestRows(sourceId)`: every request of the source as `{ request_id,
/// source_incarnation, state, recovery, error_code, error_message, error_detail, intent, sequence,
/// principal_kind, principal_id }`, in sequence order. `recovery` is whether the request's
/// `recovery` column is not null.
pub(crate) fn list_source_request_rows_in(read: &dyn KvRead, source_id: &str) -> Result<Value> {
    let mut rows: Vec<_> = all_requests(read)?
        .into_iter()
        .filter(|r| r.source_id == source_id)
        .collect();
    rows.sort_by_key(|r| r.sequence);
    Ok(Value::Array(
        rows.iter()
            .map(|r| {
                json!({
                    "request_id": r.request_id,
                    "source_incarnation": r.source_incarnation,
                    "state": r.state,
                    "recovery": !extra_is_null(r, "recovery"),
                    "error_code": r.error_code,
                    "error_message": r.error_message,
                    "error_detail": r.extra.get("error_detail").cloned().filter(|d| !d.is_null()),
                    "intent": r.intent,
                    "sequence": r.sequence,
                    "principal_kind": r.principal_kind,
                    "principal_id": r.principal_id,
                })
            })
            .collect(),
    ))
}

/// The open work of one source incarnation, as `listOwnedContentRows` counts it
/// (`src/core/engine-sql/owned-content.ts`): `pending` is the requests that are queued or running
/// with no recovery plus the `withdrawal-mirror` effects that are queued or running with no
/// recovery; `recovering` is the requests that are recovering or hold a recovery plus the effects
/// that hold one (any kind). Returned as `{ pending, recovering }`.
pub(crate) fn source_work_counts_in(
    read: &dyn KvRead,
    source_id: &str,
    incarnation: &str,
) -> Result<Value> {
    let live = |source: Option<&str>, at: &str| {
        source == Some(source_id) && at.eq_ignore_ascii_case(incarnation)
    };
    let (mut pending, mut recovering) = (0u64, 0u64);
    for r in all_requests(read)? {
        if !live(Some(&r.source_id), &r.source_incarnation) {
            continue;
        }
        let held = !extra_is_null(&r, "recovery");
        if matches!(r.state.as_str(), "queued" | "running") && !held {
            pending += 1;
        }
        if r.state == "recovering" || held {
            recovering += 1;
        }
    }
    for e in all_effects(read)? {
        if !live(e.source_id.as_deref(), e.source_incarnation.as_deref().unwrap_or("")) {
            continue;
        }
        let held = e.recovery.is_some();
        if e.kind == "withdrawal-mirror" && matches!(e.state.as_str(), "queued" | "running") && !held
        {
            pending += 1;
        }
        if held {
            recovering += 1;
        }
    }
    Ok(json!({ "pending": pending, "recovering": recovering }))
}

impl Store {
    /// `sourceWorkCounts(sourceId, incarnation)`.
    pub fn source_work_counts(&self, source_id: &str, incarnation: &str) -> Result<Value> {
        source_work_counts_in(&*self.read()?, source_id, incarnation)
    }

    /// `listSourceRequestRows(sourceId)`.
    pub fn list_source_request_rows(&self, source_id: &str) -> Result<Value> {
        list_source_request_rows_in(&*self.read()?, source_id)
    }
}
