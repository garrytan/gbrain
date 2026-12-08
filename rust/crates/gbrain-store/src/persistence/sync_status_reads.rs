//! The request, effect, fence and refresh reads of `gbrain sync status` and `gbrain doctor`
//! (`src/core/engine-sql/sync-status-reads.ts`, `src/core/persistence/sync-status-sql.ts`;
//! rust/docs/store/journal.md, "TypeScript journal members"): the committed row, the head request of
//! the source's worktree, the recovery probe, the receipt beside a managed-sync cursor and the
//! writeback and refresh columns of the source row. Each is evaluated over the records the write
//! path keeps (requests, effects, the source binding, refreshes and held generations), and none
//! adds a key.
//!
//! Each statement answers what its Postgres text answers: the same columns, filters and row
//! choice. A timestamp comes back as its ISO text, a `bigint` count as a number.

use super::checkpoint_validation::{has_recovery, is_open, on_worktree};
use super::effects::{EffectRecord, all_effects};
use super::worktree_admission::{ACTIVE_REFRESH_STATES, RefreshRecord, all_refreshes};
use super::worktree_rows::read_source_binding;
use super::worktrees::worktree_owner_host;
use super::{all_requests, extra_time, json_text, sql_like, uuid_param};
use crate::Store;
use crate::env::iso;
use crate::error::Result;
use crate::generations::held_fence::source_holds_generation;
use crate::journal::RequestRecord;
use crate::kv::KvRead;
use crate::sources::read_source;
use serde_json::{Value, json};

/// `now() - interval '10 minutes'`, in microseconds.
const COMMITTED_WINDOW_US: i64 = 10 * 60 * 1_000_000;
/// `GIT_PUSH_CODES` (`sync-status-sql.ts`) and `targets_parked`: the error codes of a Git effect whose
/// push is held.
const PUSH_HELD_CODES: [&str; 7] = [
    "targets_parked",
    "git_push_unavailable",
    "push_unconfirmed",
    "integrate_conflict",
    "publish_secret_found",
    "publish_scan_unreadable",
    "push_credential_refused",
];

/// `intent->>'kind'`.
fn intent_kind(r: &RequestRecord) -> Option<String> {
    json_text(r.intent.get("kind"))
}

/// `data ? 'settled'`: an object's key, an array's string element or a string equal to it.
fn has_settled(data: &Value) -> bool {
    match data {
        Value::Object(map) => map.contains_key("settled"),
        Value::Array(items) => items.iter().any(|v| v.as_str() == Some("settled")),
        Value::String(s) => s == "settled",
        _ => false,
    }
}

/// The push-held predicate of one effect of `source_id`.
fn push_held(e: &EffectRecord, source_id: &str) -> bool {
    e.source_id.as_deref() == Some(source_id)
        && e.kind == "git"
        && matches!(e.state.as_str(), "queued" | "running" | "failed")
        && e.error_code
            .as_deref()
            .is_some_and(|c| PUSH_HELD_CODES.contains(&c))
        && !has_settled(&e.data)
}

/// `SYNC_STATUS_COMMITTED_SQL`: `{ n, git_push_held, fence_held, last_committed_at }`.
pub(crate) fn committed_row_in(read: &dyn KvRead, source_id: &str, now_us: i64) -> Result<Value> {
    let since = now_us.saturating_sub(COMMITTED_WINDOW_US);
    let requests = all_requests(read)?;
    let n = requests
        .iter()
        .filter(|r| {
            r.source_id == source_id
                && r.state == "committed"
                && matches!(
                    intent_kind(r).as_deref(),
                    Some("managed_sync_import" | "managed_sync_delete")
                )
                && r.completed_at_us.is_some_and(|at| at > since)
        })
        .count();
    let git_push_held = all_effects(read)?.iter().any(|e| push_held(e, source_id));
    let fence_held = source_holds_generation(read, source_id, &["fact_fence", "take_fence"])?;
    let last = match read_source_binding(read, source_id)? {
        Some(binding) => requests
            .iter()
            .filter(|r| {
                on_worktree(r, &binding.worktree_id)
                    && r.source_incarnation
                        .eq_ignore_ascii_case(&binding.source_incarnation)
                    && r.state == "committed"
                    && sql_like(&intent_kind(r).unwrap_or_default(), "managed_sync_%")
            })
            .filter_map(|r| r.completed_at_us)
            .max(),
        None => None,
    };
    Ok(json!({
        "n": n,
        "git_push_held": git_push_held,
        "fence_held": fence_held,
        "last_committed_at": last.map(iso),
    }))
}

/// The head probe of the source's bound worktree: the first unfinished request, running first and
/// then by sequence, or null when the source has no binding at its incarnation or nothing is open.
pub(crate) fn head_request_row_in(
    read: &dyn KvRead,
    source_id: &str,
    now_us: i64,
) -> Result<Value> {
    let Some(source) = read_source(read, source_id)? else {
        return Ok(Value::Null);
    };
    let Some(binding) = read_source_binding(read, source_id)? else {
        return Ok(Value::Null);
    };
    if !binding
        .source_incarnation
        .eq_ignore_ascii_case(&source.incarnation)
    {
        return Ok(Value::Null);
    }
    let mut open: Vec<RequestRecord> = all_requests(read)?
        .into_iter()
        .filter(|r| on_worktree(r, &binding.worktree_id) && is_open(r))
        .collect();
    open.sort_by_key(|r| (r.state != "running", r.sequence));
    let Some(head) = open.first() else {
        return Ok(Value::Null);
    };
    Ok(json!({
        "head_state": head.state,
        "head_request_id": head.id,
        "head_write_request_id": head.request_id,
        "head_claim_phase": head.extra.get("claim_phase").cloned().unwrap_or(Value::Null),
        "head_token": json_text(head.extra.get("execution_token")),
        "head_lapsed": extra_time(head, "claim_expires_at").is_some_and(|at| at < now_us),
        "head_kind": intent_kind(head),
    }))
}

/// The recovery probe: `n` requests of the source hold a recovery record, and the first by sequence
/// names `request_id`, `slug` and whether its block is an unexpected-bytes one. The row is always
/// there, with nulls when no request holds one.
pub(crate) fn recovery_probe_row_in(read: &dyn KvRead, source_id: &str) -> Result<Value> {
    let mut held: Vec<RequestRecord> = all_requests(read)?
        .into_iter()
        .filter(|r| r.source_id == source_id && has_recovery(r))
        .collect();
    held.sort_by_key(|r| r.sequence);
    let first = held.first();
    Ok(json!({
        "n": held.len(),
        "request_id": first.map(|r| r.request_id.clone()),
        "slug": first.map(|r| r.slug.clone()),
        "blocked": first.and_then(|r| r.blocked_reason.as_deref()).map(|reason| {
            matches!(reason, "unexpected_staging_bytes" | "unexpected_file_bytes")
        }),
    }))
}

/// The receipt beside a managed-sync cursor: the request `request_id` of the source at
/// `incarnation` written by the principal `kind` / `id`, as `{ state, request_id, error_code,
/// error_message, error_detail }`, or null when none matches.
pub(crate) fn cursor_receipt_in(
    read: &dyn KvRead,
    source_id: &str,
    incarnation: &str,
    request_id: &str,
    principal_kind: &str,
    principal_id: &str,
) -> Result<Value> {
    let want = uuid_param(request_id, "requestId")?;
    let mut matching: Vec<RequestRecord> = all_requests(read)?
        .into_iter()
        .filter(|r| {
            r.source_id == source_id
                && r.source_incarnation.eq_ignore_ascii_case(incarnation)
                && r.request_id.eq_ignore_ascii_case(&want)
                && r.principal_id == principal_id
                && r.principal_kind == principal_kind
        })
        .collect();
    matching.sort_by_key(|r| r.sequence);
    Ok(match matching.first() {
        None => Value::Null,
        Some(r) => json!({
            "state": r.state,
            "request_id": r.request_id,
            "error_code": r.error_code,
            "error_message": r.error_message,
            "error_detail": crate::jsonb::order(
                r.extra.get("error_detail").cloned().unwrap_or(Value::Null),
            ),
        }),
    })
}

/// The request id (`persistence_requests.request_id`) of the request that owns the first failed,
/// unsettled Git effect among the requests the pass row's `obligations.converged.writeback` names
/// (by internal id), or null.
fn writeback_failed(read: &dyn KvRead, writeback: &[String]) -> Result<Value> {
    let mut ids = Vec::with_capacity(writeback.len());
    for id in writeback {
        ids.push(uuid_param(id, "id")?);
    }
    if ids.is_empty() {
        return Ok(Value::Null);
    }
    let mut failed: Vec<EffectRecord> = all_effects(read)?
        .into_iter()
        .filter(|e| {
            e.kind == "git"
                && e.state == "failed"
                && !has_settled(&e.data)
                && ids.iter().any(|id| id.eq_ignore_ascii_case(&e.request_id))
        })
        .collect();
    failed.sort_by_key(|e| e.id);
    if failed.is_empty() {
        return Ok(Value::Null);
    }
    let requests = all_requests(read)?;
    for e in &failed {
        if let Some(owner) = requests
            .iter()
            .find(|r| r.id.eq_ignore_ascii_case(&e.request_id))
        {
            return Ok(json!(owner.request_id));
        }
    }
    Ok(Value::Null)
}

/// One refresh as `row_to_json` of the source row's refresh column.
fn refresh_json(read: &dyn KvRead, r: &RefreshRecord) -> Result<Value> {
    let pick = |column: &str| r.extra.get(column).cloned().unwrap_or(Value::Null);
    Ok(json!({
        "id": r.id,
        "worktree_id": r.worktree_id,
        "state": r.state,
        "source_ids": r.source_ids,
        "outcome": crate::jsonb::order(Value::Object(r.outcome.clone())),
        "old_head": pick("old_head"),
        "target_head": r.target_head,
        "barrier_sequence": pick("barrier_sequence"),
        "updated_at": iso(r.updated_at_us),
        "owner_host_id": worktree_owner_host(read, &r.worktree_id)?,
    }))
}

/// The open refresh that names the source (an active state), or null.
fn open_refresh(read: &dyn KvRead, source_id: &str) -> Result<Value> {
    let mut named: Vec<RefreshRecord> = all_refreshes(read)?
        .into_iter()
        .filter(|r| {
            r.source_ids.iter().any(|s| s == source_id)
                && ACTIVE_REFRESH_STATES.contains(&r.state.as_str())
        })
        .collect();
    named.sort_by(|a, b| a.id.cmp(&b.id));
    match named.first() {
        Some(r) => refresh_json(read, r),
        None => Ok(Value::Null),
    }
}

/// The `writeback_failed` and `refresh` columns of `SYNC_STATUS_SOURCE_SQL`: `{ writeback_failed,
/// refresh }`, with `writeback` the ids the pass row's `obligations.converged.writeback` array lists.
pub(crate) fn source_extras_in(
    read: &dyn KvRead,
    source_id: &str,
    writeback: &[String],
) -> Result<Value> {
    Ok(json!({
        "writeback_failed": writeback_failed(read, writeback)?,
        "refresh": open_refresh(read, source_id)?,
    }))
}

impl Store {
    /// `readSyncStatusCommittedRow(sourceId)`.
    pub fn sync_status_committed_row(&self, source_id: &str) -> Result<Value> {
        let now = self.env.now_micros();
        committed_row_in(&*self.read()?, source_id, now)
    }

    /// `readSyncHeadRequestRow(sourceId)`: the head request row, or null.
    pub fn sync_head_request_row(&self, source_id: &str) -> Result<Value> {
        let now = self.env.now_micros();
        head_request_row_in(&*self.read()?, source_id, now)
    }

    /// `readSyncRecoveryProbeRow(sourceId)`.
    pub fn sync_recovery_probe_row(&self, source_id: &str) -> Result<Value> {
        recovery_probe_row_in(&*self.read()?, source_id)
    }

    /// The receipt of a managed-sync cursor's pending request, or null.
    pub fn sync_cursor_receipt(
        &self,
        source_id: &str,
        incarnation: &str,
        request_id: &str,
        principal_kind: &str,
        principal_id: &str,
    ) -> Result<Value> {
        cursor_receipt_in(
            &*self.read()?,
            source_id,
            incarnation,
            request_id,
            principal_kind,
            principal_id,
        )
    }

    /// The failed writeback and open refresh of the source row.
    pub fn sync_status_source_extras(
        &self,
        source_id: &str,
        writeback: &[String],
    ) -> Result<Value> {
        source_extras_in(&*self.read()?, source_id, writeback)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::generations::{SeedGeneration, seed_generation};
    use crate::journal::write_request;
    use crate::persistence::WriteRequestInsert;
    use crate::persistence::effects::effect_entries_for_test;
    use crate::persistence::worktree_admission::put_refresh;
    use crate::persistence::worktree_rows::rows::{put_source_binding, put_worktree};
    use crate::test_support::store;
    use crate::{get_json, keys};
    use serde_json::Map;

    const WT: &str = "a1000000-0000-4000-8000-000000000001";
    const OTHER_WT: &str = "a1000000-0000-4000-8000-000000000002";
    const HOST: &str = "c1000000-0000-4000-8000-000000000001";
    const NOW: i64 = 1_800_000_000_000_000;
    const MINUTE: i64 = 60_000_000;

    fn rid(n: u8) -> String {
        format!("b0000000-0000-4000-8000-0000000000{n:02x}")
    }

    fn incarnation(s: &Store) -> String {
        s.read_source_membership("default").unwrap().unwrap()["incarnation"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    /// Admits request `n` of principal `p1` on `worktree`, in state `state` with intent `intent`.
    fn admit(s: &Store, n: u8, worktree: &str, state: &str, intent: Value) -> String {
        let input: WriteRequestInsert = serde_json::from_value(json!({
            "principalKind": "local_cli", "principalId": "p1", "requestId": rid(n),
            "operation": "submit_job", "sourceId": "default", "sourceIncarnation": incarnation(s),
            "slug": format!("notes/{n}"), "digest": "d", "intent": intent, "authority": {},
            "intentBytes": 1, "terminalReservation": 4096, "targetKind": "page",
            "protocolVersion": 1, "admitterVersion": "v", "counterKeys": [], "state": state,
            "worktreeId": worktree,
        }))
        .unwrap();
        s.insert_write_request(&input).unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    fn edit(s: &Store, id: &str, f: impl Fn(&mut RequestRecord)) {
        s.write(|tx| {
            let mut r: RequestRecord = get_json(&*tx, &keys::request(id))?.unwrap();
            f(&mut r);
            write_request(tx, &r)
        })
        .unwrap();
    }

    /// A store with the two worktrees a request can name.
    fn world() -> Store {
        let s = store();
        s.write(|tx| {
            put_worktree(tx, WT, Some(HOST), "active")?;
            put_worktree(tx, OTHER_WT, None, "active")
        })
        .unwrap();
        s
    }

    fn bound(s: &Store) {
        s.write(|tx| put_source_binding(tx, "default", &incarnation(s), WT, 1))
            .unwrap();
    }

    fn effect(s: &Store, id: i64, request: &str, state: &str, code: Option<&str>, data: Value) {
        let record = EffectRecord {
            id,
            request_id: request.into(),
            kind: "git".into(),
            revision: None,
            data,
            state: state.into(),
            execution_token: None,
            updated_at_us: 1,
            source_id: Some("default".into()),
            source_incarnation: None,
            worktree_id: Some(WT.into()),
            claim_expires_at_us: None,
            next_attempt_at_us: 0,
            attempts: 0,
            error_code: code.map(Into::into),
            outcome: None,
            recovery: None,
            recovery_bytes: 0,
            claim_owner: None,
        };
        s.write(|tx| {
            for (k, v) in effect_entries_for_test(std::slice::from_ref(&record)) {
                tx.put(&k, &v)?;
            }
            Ok(())
        })
        .unwrap();
    }

    fn committed_at(s: &Store, id: &str, at: i64) {
        edit(s, id, |r| {
            r.state = "committed".into();
            r.completed_at_us = Some(at);
        });
    }

    fn committed(s: &Store) -> Value {
        committed_row_in(&*s.read().unwrap(), "default", NOW).unwrap()
    }

    #[test]
    fn a_brain_with_no_requests_effects_or_fences_answers_zero_and_null() {
        let s = world();
        assert_eq!(
            committed(&s),
            json!({ "n": 0, "git_push_held": false, "fence_held": false, "last_committed_at": null })
        );
        let read = s.read().unwrap();
        assert_eq!(
            head_request_row_in(&*read, "default", NOW).unwrap(),
            Value::Null
        );
        assert_eq!(
            recovery_probe_row_in(&*read, "default").unwrap(),
            json!({ "n": 0, "request_id": null, "slug": null, "blocked": null })
        );
        assert_eq!(
            source_extras_in(&*read, "default", &[]).unwrap(),
            json!({ "writeback_failed": null, "refresh": null })
        );
    }

    #[test]
    fn only_page_requests_committed_inside_ten_minutes_count() {
        let s = world();
        let import = json!({ "kind": "managed_sync_import" });
        let fresh = admit(&s, 1, WT, "queued", import.clone());
        let delete = admit(
            &s,
            2,
            WT,
            "queued",
            json!({ "kind": "managed_sync_delete" }),
        );
        let old = admit(&s, 3, WT, "queued", import.clone());
        let checkpoint = admit(
            &s,
            4,
            WT,
            "queued",
            json!({ "kind": "managed_sync_checkpoint" }),
        );
        let failed = admit(&s, 5, WT, "queued", import);
        committed_at(&s, &fresh, NOW - MINUTE);
        committed_at(&s, &delete, NOW - 9 * MINUTE);
        committed_at(&s, &old, NOW - 10 * MINUTE);
        committed_at(&s, &checkpoint, NOW - MINUTE);
        edit(&s, &failed, |r| {
            r.state = "failed".into();
            r.completed_at_us = Some(NOW - MINUTE);
        });
        assert_eq!(
            committed(&s)["n"],
            json!(2),
            "the window is open at ten minutes, kinds are two"
        );
    }

    #[test]
    fn the_newest_managed_sync_commit_is_read_through_the_source_binding() {
        let s = world();
        let page = admit(
            &s,
            1,
            WT,
            "queued",
            json!({ "kind": "managed_sync_import" }),
        );
        let checkpoint = admit(
            &s,
            2,
            WT,
            "queued",
            json!({ "kind": "managed_sync_checkpoint" }),
        );
        let other_kind = admit(
            &s,
            3,
            WT,
            "queued",
            json!({ "kind": "connector_v2_import" }),
        );
        let other_tree = admit(
            &s,
            4,
            OTHER_WT,
            "queued",
            json!({ "kind": "managed_sync_import" }),
        );
        committed_at(&s, &page, NOW - 30 * MINUTE);
        committed_at(&s, &checkpoint, NOW - 20 * MINUTE);
        committed_at(&s, &other_kind, NOW - MINUTE);
        committed_at(&s, &other_tree, NOW - MINUTE);
        assert_eq!(
            committed(&s)["last_committed_at"],
            Value::Null,
            "no binding, no newest commit"
        );
        bound(&s);
        let row = committed(&s);
        assert_eq!(row["last_committed_at"], json!(iso(NOW - 20 * MINUTE)));
        assert_eq!(
            row["n"],
            json!(1),
            "the count keeps its window and ignores the worktree"
        );
    }

    #[test]
    fn a_git_push_is_held_by_an_unsettled_effect_with_a_push_code() {
        let s = world();
        let req = admit(&s, 1, WT, "queued", json!({}));
        let held = |state: &str, code: Option<&str>, data: Value| {
            effect(&s, 1, &req, state, code, data);
            committed(&s)["git_push_held"].clone()
        };
        assert_eq!(
            held("failed", Some("push_unconfirmed"), json!({})),
            json!(true)
        );
        assert_eq!(
            held("queued", Some("targets_parked"), json!({})),
            json!(true)
        );
        assert_eq!(
            held("running", Some("integrate_conflict"), json!({})),
            json!(true)
        );
        assert_eq!(
            held("committed", Some("push_unconfirmed"), json!({})),
            json!(false),
            "a done effect"
        );
        assert_eq!(
            held("failed", Some("git_failed"), json!({})),
            json!(false),
            "another code"
        );
        assert_eq!(held("failed", None, json!({})), json!(false), "no code");
        assert_eq!(
            held(
                "failed",
                Some("push_unconfirmed"),
                json!({ "settled": true })
            ),
            json!(false),
            "a settled effect"
        );
        assert_eq!(
            held("failed", Some("push_unconfirmed"), json!({ "other": 1 })),
            json!(true)
        );
    }

    #[test]
    fn a_held_fence_generation_sets_fence_held() {
        let s = world();
        let seed = |id: u64, state: &str| {
            s.write(|tx| {
                seed_generation(
                    tx,
                    id,
                    &SeedGeneration {
                        source_id: "default".into(),
                        kind: "take_fence".into(),
                        owner_key: "page:a".into(),
                        generation: 1,
                        state: state.into(),
                        created_at_us: 1,
                    },
                )
                .map(|_| ())
            })
            .unwrap();
        };
        seed(1, "live");
        assert_eq!(committed(&s)["fence_held"], json!(false));
        seed(2, "held");
        assert_eq!(committed(&s)["fence_held"], json!(true));
    }

    #[test]
    fn the_head_request_is_the_running_one_then_the_first_queued_on_the_bound_worktree() {
        let s = world();
        let queued = admit(
            &s,
            1,
            WT,
            "queued",
            json!({ "kind": "managed_sync_import" }),
        );
        let running = admit(
            &s,
            2,
            WT,
            "queued",
            json!({ "kind": "managed_sync_delete" }),
        );
        let elsewhere = admit(&s, 3, OTHER_WT, "queued", json!({}));
        let done = admit(&s, 4, WT, "queued", json!({}));
        committed_at(&s, &done, NOW);
        assert_eq!(
            head_request_row_in(&*s.read().unwrap(), "default", NOW).unwrap(),
            Value::Null,
            "an unbound source has no head"
        );
        bound(&s);
        let head = |s: &Store| head_request_row_in(&*s.read().unwrap(), "default", NOW).unwrap();
        assert_eq!(head(&s)["head_request_id"], json!(queued));
        assert_eq!(head(&s)["head_write_request_id"], json!(rid(1)));
        assert_eq!(head(&s)["head_kind"], json!("managed_sync_import"));
        edit(&s, &running, |r| {
            r.state = "running".into();
            r.extra
                .insert("claim_phase".into(), json!({ "phase": "publish" }));
            r.extra.insert("execution_token".into(), json!("tok-1"));
            r.extra
                .insert("claim_expires_at".into(), json!(iso(NOW - 1)));
        });
        let row = head(&s);
        assert_eq!(
            row["head_request_id"],
            json!(running),
            "a running request goes first"
        );
        assert_eq!(row["head_state"], json!("running"));
        assert_eq!(row["head_claim_phase"], json!({ "phase": "publish" }));
        assert_eq!(row["head_token"], json!("tok-1"));
        assert_eq!(row["head_lapsed"], json!(true));
        edit(&s, &running, |r| {
            r.extra
                .insert("claim_expires_at".into(), json!(iso(NOW + MINUTE)));
        });
        assert_eq!(head(&s)["head_lapsed"], json!(false));
        edit(&s, &running, |r| {
            r.extra.remove("claim_expires_at");
            r.state = "recovering".into();
        });
        let row = head(&s);
        assert_eq!(
            row["head_request_id"],
            json!(queued),
            "a recovering request queues by sequence"
        );
        assert_eq!(row["head_lapsed"], json!(false));
        assert_eq!(row["head_claim_phase"], Value::Null);
        assert_eq!(row["head_token"], Value::Null);
        committed_at(&s, &queued, NOW);
        committed_at(&s, &running, NOW);
        assert_eq!(head(&s), Value::Null, "nothing open on the worktree");
        let _ = elsewhere;
    }

    #[test]
    fn a_binding_of_another_incarnation_has_no_head() {
        let s = world();
        admit(&s, 1, WT, "queued", json!({}));
        s.write(|tx| {
            put_source_binding(tx, "default", "d0000000-0000-4000-8000-000000000009", WT, 1)
        })
        .unwrap();
        assert_eq!(
            head_request_row_in(&*s.read().unwrap(), "default", NOW).unwrap(),
            Value::Null
        );
        s.write(|tx| put_source_binding(tx, "default", &incarnation(&s).to_uppercase(), WT, 1))
            .unwrap();
        assert!(
            head_request_row_in(&*s.read().unwrap(), "default", NOW)
                .unwrap()
                .is_object()
        );
    }

    #[test]
    fn the_recovery_probe_counts_recoveries_and_names_the_first_by_sequence() {
        let s = world();
        let first = admit(&s, 1, WT, "queued", json!({}));
        let second = admit(&s, 2, WT, "queued", json!({}));
        admit(&s, 3, WT, "queued", json!({}));
        let recover = |id: &str, reason: Option<&str>| {
            edit(&s, id, |r| {
                r.extra.insert("recovery".into(), json!({ "version": 1 }));
                r.blocked_reason = reason.map(Into::into);
            });
        };
        recover(&second, Some("unexpected_file_bytes"));
        let probe = |s: &Store| recovery_probe_row_in(&*s.read().unwrap(), "default").unwrap();
        assert_eq!(
            probe(&s),
            json!({ "n": 1, "request_id": rid(2), "slug": "notes/2", "blocked": true })
        );
        recover(&first, None);
        assert_eq!(
            probe(&s),
            json!({ "n": 2, "request_id": rid(1), "slug": "notes/1", "blocked": null })
        );
        recover(&first, Some("something_else"));
        assert_eq!(probe(&s)["blocked"], json!(false));
        recover(&first, Some("unexpected_staging_bytes"));
        assert_eq!(probe(&s)["blocked"], json!(true));
        edit(&s, &first, |r| {
            r.extra.insert("recovery".into(), Value::Null);
        });
        assert_eq!(probe(&s)["n"], json!(1), "a null recovery is none");
    }

    #[test]
    fn a_cursor_receipt_needs_the_request_the_principal_and_the_incarnation() {
        let s = world();
        let id = admit(&s, 1, WT, "queued", json!({}));
        edit(&s, &id, |r| {
            r.state = "failed".into();
            r.error_code = Some("revision_conflict".into());
            r.error_message = Some("moved".into());
            r.extra
                .insert("error_detail".into(), json!({ "bb": 1, "a": 2 }));
        });
        let inc = incarnation(&s);
        let receipt = |req: &str, kind: &str, who: &str, incarnation: &str| {
            cursor_receipt_in(&*s.read().unwrap(), "default", incarnation, req, kind, who).unwrap()
        };
        let want = json!({
            "state": "failed", "request_id": rid(1), "error_code": "revision_conflict",
            "error_message": "moved", "error_detail": { "a": 2, "bb": 1 },
        });
        assert_eq!(receipt(&rid(1), "local_cli", "p1", &inc), want);
        assert_eq!(
            receipt(&rid(1).to_uppercase(), "local_cli", "p1", &inc),
            want,
            "a uuid has no case"
        );
        assert_eq!(receipt(&rid(1), "local_stdio", "p1", &inc), Value::Null);
        assert_eq!(receipt(&rid(1), "local_cli", "p2", &inc), Value::Null);
        assert_eq!(receipt(&rid(2), "local_cli", "p1", &inc), Value::Null);
        assert_eq!(
            receipt(
                &rid(1),
                "local_cli",
                "p1",
                "d0000000-0000-4000-8000-000000000009"
            ),
            Value::Null
        );
        let bad = cursor_receipt_in(
            &*s.read().unwrap(),
            "default",
            &inc,
            "nope",
            "local_cli",
            "p1",
        )
        .unwrap_err();
        assert_eq!(bad.message, "requestId is not a UUID");
        edit(&s, &id, |r| {
            r.extra.remove("error_detail");
        });
        assert_eq!(
            receipt(&rid(1), "local_cli", "p1", &inc)["error_detail"],
            Value::Null
        );
    }

    #[test]
    fn the_failed_writeback_is_the_first_unsettled_failed_git_effect_of_a_listed_request() {
        let s = world();
        let a = admit(&s, 1, WT, "queued", json!({}));
        let b = admit(&s, 2, WT, "queued", json!({}));
        let c = admit(&s, 3, WT, "queued", json!({}));
        effect(&s, 5, &a, "failed", Some("git_failed"), json!({}));
        effect(&s, 3, &b, "failed", Some("git_failed"), json!({}));
        effect(
            &s,
            1,
            &c,
            "failed",
            Some("git_failed"),
            json!({ "settled": true }),
        );
        let read = |ids: &[&str]| {
            let ids: Vec<String> = ids.iter().map(|i| i.to_string()).collect();
            source_extras_in(&*s.read().unwrap(), "default", &ids).unwrap()["writeback_failed"]
                .clone()
        };
        assert_eq!(
            read(&[&a, &b, &c]),
            json!(rid(2)),
            "the lowest effect id, not the listing order"
        );
        assert_eq!(read(&[&a]), json!(rid(1)));
        assert_eq!(read(&[&c]), Value::Null, "a settled effect is not failed");
        assert_eq!(read(&[]), Value::Null);
        assert_eq!(read(&[&b.to_uppercase()]), json!(rid(2)));
        effect(&s, 3, &b, "committed", None, json!({}));
        assert_eq!(read(&[&b]), Value::Null, "a done effect is not failed");
        let bad =
            source_extras_in(&*s.read().unwrap(), "default", &["nope".to_string()]).unwrap_err();
        assert_eq!(bad.message, "id is not a UUID");
    }

    #[test]
    fn the_open_refresh_names_the_source_and_carries_its_worktree_owner() {
        let s = world();
        s.write(|tx| put_worktree(tx, WT, Some(HOST), "active"))
            .unwrap();
        let refresh = |id: &str, state: &str, sources: &[&str]| RefreshRecord {
            id: id.into(),
            worktree_id: WT.into(),
            source_ids: sources.iter().map(|s| s.to_string()).collect(),
            state: state.into(),
            target_head: "t".into(),
            outcome: Map::from_iter([("k".to_string(), json!(1))]),
            created_at_us: 1,
            updated_at_us: NOW,
            completed_at_us: None,
            released_at_us: None,
            extra: Map::from_iter([
                ("old_head".to_string(), json!("o")),
                ("barrier_sequence".to_string(), json!(7)),
            ]),
        };
        let put = |r: RefreshRecord| s.write(|tx| put_refresh(tx, &r)).unwrap();
        let read =
            || source_extras_in(&*s.read().unwrap(), "default", &[]).unwrap()["refresh"].clone();
        put(refresh(
            "f0000000-0000-4000-8000-0000000000f1",
            "completed",
            &["default"],
        ));
        put(refresh(
            "f0000000-0000-4000-8000-0000000000f2",
            "draining",
            &["other"],
        ));
        assert_eq!(
            read(),
            Value::Null,
            "a finished refresh and another source's are not open"
        );
        put(refresh(
            "f0000000-0000-4000-8000-0000000000f3",
            "recovery_required",
            &["x", "default"],
        ));
        assert_eq!(
            read(),
            json!({
                "id": "f0000000-0000-4000-8000-0000000000f3", "worktree_id": WT,
                "state": "recovery_required", "source_ids": ["x", "default"], "outcome": { "k": 1 },
                "old_head": "o", "target_head": "t", "barrier_sequence": 7,
                "updated_at": iso(NOW), "owner_host_id": HOST,
            })
        );
    }
}
