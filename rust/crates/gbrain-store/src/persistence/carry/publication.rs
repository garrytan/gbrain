use super::*;

/// Whether `source_id` still has the protocol-2 registration of its current canonical owner.
/// Native brains without a carried persistence-brain row retain their existing publication behavior.
/// On a carried brain, writer protocol rows are digest entries, so this joins live native binding
/// and worktree records to copied evidence rather than treating an old registration as current.
pub(crate) fn source_has_current_protocol_2(
    read: &dyn KvRead,
    source_id: &str,
    incarnation: &str,
) -> Result<bool> {
    if super::carried_writer_cutoff(read)?.is_none() {
        return Ok(true);
    }
    if !crate::persistence::brain_managed_in(read)? {
        return Ok(false);
    }
    let Some(source) = crate::sources::read_source(read, source_id)? else {
        return Ok(false);
    };
    if source.archived || !source.incarnation.eq_ignore_ascii_case(incarnation) {
        return Ok(false);
    }
    let Some(binding) = native("persistence_source_bindings") else {
        return Ok(false);
    };
    let mut worktree_id = None;
    crate::kv::scan_prefix(read, &(binding.prefix)()?, false, &mut |_, value| {
        let Ok(row) = serde_json::from_slice::<serde_json::Value>(value) else {
            return true;
        };
        if row.get("source_id").and_then(serde_json::Value::as_str) == Some(source_id)
            && row
                .get("source_incarnation")
                .and_then(serde_json::Value::as_str)
                .is_some_and(|value| value.eq_ignore_ascii_case(incarnation))
        {
            worktree_id = row
                .get("worktree_id")
                .and_then(serde_json::Value::as_str)
                .map(str::to_owned);
            return false;
        }
        true
    })?;
    let Some(worktree_id) = worktree_id else {
        return Ok(false);
    };
    let worktree: Option<serde_json::Value> =
        get_json(read, &super::super::worktrees::worktree_key(&worktree_id))?;
    let Some((host_id, owner_epoch)) = worktree.and_then(|row| {
        if row.get("state").and_then(serde_json::Value::as_str) != Some("active") {
            return None;
        }
        row.get("owner_host_id")
            .and_then(serde_json::Value::as_str)
            .zip(row.get("owner_epoch").and_then(serde_json::Value::as_i64))
            .map(|(host, epoch)| (host.to_owned(), epoch))
    }) else {
        return Ok(false);
    };
    Ok(rows_of(read, "persistence_writer_protocols")?
        .iter()
        .any(|row| {
            text(row, "protocol_version") == Some("2")
                && text(row, "worktree_id")
                    .is_some_and(|value| value.eq_ignore_ascii_case(&worktree_id))
                && text(row, "host_id").is_some_and(|value| value.eq_ignore_ascii_case(&host_id))
                && text(row, "owner_epoch").and_then(|value| value.parse::<i64>().ok())
                    == Some(owner_epoch)
        }))
}
