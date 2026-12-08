//! The request protocol's active-owner check, including imported terminal history.
use crate::error::{CONSTRAINT_VIOLATION, Result, StoreError};
use crate::journal::RequestRecord;
use crate::kv::KvRead;
use crate::{get_json, keys};
use serde_json::Value;

pub(crate) fn check(read: &dyn KvRead, request: &RequestRecord) -> Result<()> {
    if request.extra.get("target_kind").and_then(Value::as_str) != Some("skill_bundle") {
        return Ok(());
    }
    let previous: Option<RequestRecord> = get_json(read, &keys::request(&request.id))?;
    let terminal = matches!(request.state.as_str(), "committed" | "failed" | "conflict" | "cancelled");
    let entering_running = request.state == "running"
        && previous.as_ref().is_some_and(|old| old.state != "running");
    if !(entering_running || (previous.is_none() && !terminal)) {
        return Ok(());
    }
    // Native publication has no worktree owner in classic mode. A managed brain,
    // or any request that names a worktree, still needs exact owner registration.
    let worktree = request.extra.get("worktree_id").and_then(Value::as_str);
    if worktree.is_none() && !super::brain_managed_in(read)? {
        return Ok(());
    }
    let refuse = || StoreError::new(CONSTRAINT_VIOLATION,
        "writer_not_quiesced: canonical owner capability must be revalidated");
    let id = worktree.ok_or_else(refuse)?;
    let owner = super::worktree_rows::read_worktree_row(read, id)?.ok_or_else(refuse)?;
    if owner.state != "active" || owner.owner_host_id.is_none() {
        return Err(refuse());
    }
    let registered = super::carry::rows_of(read, "persistence_writer_protocols")?.iter().any(|row| {
        let text = |key: &str| row.get(key).and_then(|v| v.as_deref());
        text("worktree_id").is_some_and(|v| v.eq_ignore_ascii_case(id))
            && text("host_id").is_some_and(|v| owner.owned_by(Some(v)))
            && text("owner_epoch").and_then(|v| v.parse::<i64>().ok()) == Some(owner.owner_epoch)
            && text("protocol_version") == Some("2")
    });
    if !registered { return Err(refuse()); }
    Ok(())
}
