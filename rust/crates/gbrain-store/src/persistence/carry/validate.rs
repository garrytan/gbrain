//! Cross-relation constraints checked only after every carry batch arrives.
use super::*;
use serde_json::Value;

fn scan_native(
    read: &dyn KvRead,
    relation: &str,
    visit: &mut dyn FnMut(&[u8], &Value) -> Result<()>,
) -> Result<()> {
    let Some(layout) = native(relation) else {
        return Ok(());
    };
    let mut error = None;
    crate::kv::scan_prefix(read, &(layout.prefix)()?, false, &mut |key, bytes| {
        let row = match serde_json::from_slice(bytes) {
            Ok(row) => row,
            Err(e) => {
                error = Some(StoreError::from(e));
                return false;
            }
        };
        if let Err(e) = visit(key, &row) {
            error = Some(e);
            return false;
        }
        true
    })?;
    error.map_or(Ok(()), Err)
}

fn checkpoint_pair(key: &[u8], has_path: bool) -> Result<(String, String)> {
    let mut parts = key[2..].splitn(3, |byte| *byte == 0);
    let (Some(op), Some(fingerprint)) = (parts.next(), parts.next()) else {
        return Err(StoreError::new(
            STORE_CORRUPT,
            "malformed op checkpoint key",
        ));
    };
    if has_path != parts.next().is_some() {
        return Err(StoreError::new(
            STORE_CORRUPT,
            "malformed op checkpoint key",
        ));
    }
    let op = std::str::from_utf8(op)
        .map_err(|_| StoreError::new(STORE_CORRUPT, "malformed op checkpoint key"))?;
    let fingerprint = std::str::from_utf8(fingerprint)
        .map_err(|_| StoreError::new(STORE_CORRUPT, "malformed op checkpoint key"))?;
    Ok((op.to_owned(), fingerprint.to_owned()))
}

pub(super) fn topology(read: &dyn KvRead) -> Result<()> {
    let mut worktrees = BTreeSet::new();
    scan_native(read, "persistence_worktrees", &mut |_, row| {
        if let Some(id) = row.get("id").and_then(Value::as_str) {
            worktrees.insert(id.to_ascii_lowercase());
        }
        Ok(())
    })?;
    let mut refresh_ids = BTreeSet::new();
    let mut active = BTreeSet::new();
    scan_native(read, "persistence_worktree_refreshes", &mut |_, row| {
        if let Some(id) = row.get("id").and_then(Value::as_str) {
            refresh_ids.insert(id.to_ascii_lowercase());
        }
        if row.get("state").and_then(Value::as_str).is_some_and(|s| {
            matches!(
                s,
                "draining" | "fenced" | "merged" | "syncing" | "recovery_required"
            )
        }) && !active.insert(
            row.get("worktree_id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_ascii_lowercase(),
        ) {
            return Err(StoreError::new(
                CONSTRAINT_VIOLATION,
                "persistence_worktree_refreshes_active: two active refreshes name one worktree",
            ));
        }
        Ok(())
    })?;
    for relation in [
        "persistence_source_bindings",
        "persistence_host_bindings",
        "persistence_requests",
        "persistence_effects",
        "persistence_worktree_refreshes",
    ] {
        scan_native(read, relation, &mut |_, row| {
            for (column, present) in [
                ("worktree_id", &worktrees),
                ("deferred_refresh_id", &refresh_ids),
            ] {
                let id = row
                    .get(column)
                    .or_else(|| row.get("extra").and_then(|e| e.get(column)))
                    .and_then(Value::as_str);
                if let Some(id) = id {
                    if !present.contains(&id.to_ascii_lowercase()) {
                        return Err(StoreError::new(
                            CONSTRAINT_VIOLATION,
                            format!("{relation}_{column}_fkey: {id} was not carried"),
                        ));
                    }
                }
            }
            Ok(())
        })?;
    }
    let mut checkpoints = BTreeSet::new();
    scan_native(read, "op_checkpoints", &mut |key, _| {
        checkpoints.insert(checkpoint_pair(key, false)?);
        Ok(())
    })?;
    let mut error = None;
    crate::kv::scan_prefix(
        read,
        &[keys::PERSISTENCE, super::super::CHECKPOINT_PATH],
        false,
        &mut |key, _| match checkpoint_pair(key, true) {
            Ok(pair) if checkpoints.contains(&pair) => true,
            Ok((op, fingerprint)) => {
                error = Some(StoreError::new(
                    CONSTRAINT_VIOLATION,
                    format!("op_checkpoint_paths_parent_fkey: {op}/{fingerprint} was not carried"),
                ));
                false
            }
            Err(e) => {
                error = Some(e);
                false
            }
        },
    )?;
    error.map_or(Ok(()), Err)
}
