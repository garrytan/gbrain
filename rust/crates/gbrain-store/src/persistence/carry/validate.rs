//! Cross-relation constraints checked only after every carry batch arrives.
use super::*;
use serde_json::Value;

fn native_rows(read: &dyn KvRead, relation: &str) -> Result<Vec<Value>> {
    let Some(layout) = native(relation) else { return Ok(Vec::new()); };
    let mut rows = Vec::new();
    let mut error = None;
    crate::kv::scan_prefix(read, &(layout.prefix)()?, false, &mut |_, bytes| {
        match serde_json::from_slice(bytes) {
            Ok(row) => rows.push(row),
            Err(e) => error = Some(StoreError::from(e)),
        }
        error.is_none()
    })?;
    error.map_or(Ok(rows), Err)
}

pub(super) fn topology(read: &dyn KvRead) -> Result<()> {
    let worktrees: BTreeSet<String> = native_rows(read, "persistence_worktrees")?
        .iter().filter_map(|r| r.get("id").and_then(Value::as_str).map(str::to_ascii_lowercase)).collect();
    let refreshes = native_rows(read, "persistence_worktree_refreshes")?;
    let refresh_ids: BTreeSet<String> = refreshes.iter()
        .filter_map(|r| r.get("id").and_then(Value::as_str).map(str::to_ascii_lowercase)).collect();
    for relation in ["persistence_source_bindings", "persistence_host_bindings",
        "persistence_requests", "persistence_effects", "persistence_worktree_refreshes"] {
        for row in native_rows(read, relation)? {
            for (column, present) in [("worktree_id", &worktrees), ("deferred_refresh_id", &refresh_ids)] {
                let id = row.get(column).or_else(|| row.get("extra").and_then(|e| e.get(column))).and_then(Value::as_str);
                if let Some(id) = id && !present.contains(&id.to_ascii_lowercase()) {
                    return Err(StoreError::new(CONSTRAINT_VIOLATION,
                        format!("{relation}_{column}_fkey: {id} was not carried")));
                }
            }
        }
    }
    let mut active = BTreeSet::new();
    for row in refreshes {
        if row.get("state").and_then(Value::as_str).is_some_and(|s| matches!(s,
            "draining" | "fenced" | "merged" | "syncing" | "recovery_required"))
            && !active.insert(row.get("worktree_id").and_then(Value::as_str).unwrap_or_default().to_ascii_lowercase()) {
            return Err(StoreError::new(CONSTRAINT_VIOLATION,
                "persistence_worktree_refreshes_active: two active refreshes name one worktree"));
        }
    }
    Ok(())
}
