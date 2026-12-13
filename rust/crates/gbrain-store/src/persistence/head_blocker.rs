//! The head-blocker probe (`readHeadBlockerRows`, `src/core/engine-sql/head-blocker.ts`;
//! rust/docs/store/persistence.md, "Head-blocker probe"): for each queued request asked about,
//! whether a consumer on a host may claim it now and, when it may not, the facts that name why.
//!
//! A request with a null worktree has no worktree to join, so the columns of the Postgres
//! statement that read through it (the owner and state, the refresh fence, effect recoveries,
//! withdrawal mirrors, request recoveries and the running rows ahead of a sync row) are null for
//! it, as Postgres answers a null worktree. A request on a worktree gets each of them from the
//! worktree's rows, and its `earlier` rows are the pending ones on the same worktree.
//! `readRecoveringHeadRow` is the same recovery record joined to the worktree's owner.

use super::effects::{EffectRecord, all_effects};
use super::worktree_admission::{RefreshRecord, all_refreshes, released_deferred_in};
use super::worktree_rows::read_worktree_row;
use super::write_claim_terms::{WorktreeClaims, fenced, mirror_covers, worktree_of};
use super::{
    ClaimableSpec, all_requests, claimable, extra_bool, extra_is_null, extra_time,
    foreground_priority, json_text, passes_queued_sync, pending, sync_kind, uuid_param,
};
use crate::Store;
use crate::env::Env;
use crate::error::Result;
use crate::journal::RequestRecord;
use crate::kv::KvRead;
use serde::Deserialize;
use serde_json::{Value, json};

/// `HeadBlockerSpec`: the queued requests asked about (internal ids), the consumer's host id and the
/// `foreground_priority` switch as the environment set it, or `None` to read the config row.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct HeadBlockerSpec {
    pub ids: Vec<String>,
    /// `$1`: the consumer's host id (a uuid), which selects the worktrees it may claim from.
    pub host_id: Option<String>,
    pub priority: Option<bool>,
}

/// `REF(alias)`: what the probe names of a blocking request.
fn request_ref(e: &RequestRecord, now: i64) -> Value {
    json!({
        "request_id": e.request_id,
        "state": e.state,
        "claim_phase": e.extra.get("claim_phase").cloned().unwrap_or(Value::Null),
        "execution_token": json_text(e.extra.get("execution_token")),
        "claim_lapsed": extra_time(e, "claim_expires_at").is_some_and(|t| t < now),
        "publication_started": extra_bool(e, "publication_started"),
        "recovery": !extra_is_null(e, "recovery"),
        "principal_kind": e.principal_kind,
        "principal_id": e.principal_id,
    })
}

/// `r.recovery->>key` of a request.
fn recovery_text(r: &RequestRecord, key: &str) -> Value {
    json_text(r.extra.get("recovery").and_then(|v| v.get(key))).map_or(Value::Null, Value::String)
}

/// The recovery record the statement names of request `b` (`request_recovery` and `readRecoveringHeadRow`'s `ref`).
fn recovery_ref(b: &RequestRecord) -> Value {
    let files: Vec<Value> = b
        .extra
        .get("recovery")
        .and_then(|v| v.get("files"))
        .and_then(Value::as_array)
        .map(|files| {
            files
                .iter()
                .map(|f| {
                    json!({
                        "path": json_text(f.get("path")),
                        "before": json_text(f.get("beforeHash")),
                        "after": json_text(f.get("afterHash")),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    json!({
        "request_id": b.request_id,
        "state": b.state,
        "blocked_reason": b.blocked_reason,
        "slug": b.slug,
        "version": recovery_text(b, "version"),
        "path": recovery_text(b, "path"),
        "before": recovery_text(b, "beforeHash"),
        "after": recovery_text(b, "afterHash"),
        "files": if files.is_empty() { Value::Null } else { Value::Array(files) },
    })
}

/// `r.worktree_id` of the effect's request: the effect names the request by internal id.
fn effect_request_id(all: &[RequestRecord], e: &EffectRecord) -> Value {
    all.iter()
        .find(|q| q.id.eq_ignore_ascii_case(&e.request_id))
        .map_or(Value::Null, |q| Value::String(q.request_id.clone()))
}

fn some_or_null(rows: Vec<Value>) -> Value {
    if rows.is_empty() {
        Value::Null
    } else {
        Value::Array(rows)
    }
}

/// What the probe reads through request `r`'s worktree `w`: `(fence, effect_recovery, mirrors, request_recovery)`.
fn worktree_facts(
    all: &[RequestRecord],
    effects: &[EffectRecord],
    refreshes: &[RefreshRecord],
    r: &RequestRecord,
    w: &str,
) -> (Value, Value, Value, Value) {
    let on = |id: Option<&str>| id.is_some_and(|id| id.eq_ignore_ascii_case(w));
    let fence = refreshes
        .iter()
        .find(|f| fenced(std::slice::from_ref(f), w))
        .map_or(Value::Null, |f| json!({ "id": f.id, "state": f.state }));
    let mut recovering: Vec<&EffectRecord> = effects
        .iter()
        .filter(|e| on(e.worktree_id.as_deref()) && e.recovery.is_some())
        .collect();
    recovering.sort_by_key(|e| e.id);
    let effect_recovery = recovering
        .iter()
        .map(|e| {
            let rec = e.recovery.as_ref();
            json!({
                "id": e.id.to_string(),
                "request_id": effect_request_id(all, e),
                "error_code": e.error_code,
                "slug": json_text(rec.and_then(|v| v.get("slug"))),
                "path": json_text(rec.and_then(|v| v.get("path"))),
                "before": json_text(rec.and_then(|v| v.get("beforeHash"))),
                "after": json_text(rec.and_then(|v| v.get("afterHash"))),
                "version": rec.and_then(|v| v.get("version")).cloned().unwrap_or(Value::Null),
            })
        })
        .collect();
    let mut mirrors: Vec<&EffectRecord> = effects
        .iter()
        .filter(|m| {
            on(m.worktree_id.as_deref())
                && m.kind == "withdrawal-mirror"
                && matches!(m.state.as_str(), "queued" | "running")
                && mirror_covers(&m.data, &r.slug)
        })
        .collect();
    mirrors.sort_by_key(|m| m.id);
    let mut bound: Vec<&RequestRecord> = all
        .iter()
        .filter(|b| worktree_of(b).as_deref() == Some(w) && !extra_is_null(b, "recovery"))
        .collect();
    bound.sort_by_key(|b| b.sequence);
    (
        fence,
        some_or_null(effect_recovery),
        some_or_null(
            mirrors
                .iter()
                .map(|m| Value::String(m.id.to_string()))
                .collect(),
        ),
        some_or_null(bound.into_iter().map(recovery_ref).collect()),
    )
}

pub(crate) fn read_head_blocker_rows_in(
    read: &dyn KvRead,
    env: &dyn Env,
    spec: &HeadBlockerSpec,
) -> Result<Vec<Value>> {
    let mut ids = Vec::with_capacity(spec.ids.len());
    for id in &spec.ids {
        ids.push(uuid_param(id, "ids")?);
    }
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let priority = foreground_priority(read, spec.priority)?;
    let all = all_requests(read)?;
    let pending = pending(&all);
    let now = env.now_micros();
    let worktrees = WorktreeClaims::new(read, &all)?;
    let effects = all_effects(read)?;
    let refreshes = all_refreshes(read)?;
    let claim = ClaimableSpec {
        host_id: spec.host_id.clone(),
        ..ClaimableSpec::default()
    };
    let mut out = Vec::new();
    for r in all
        .iter()
        .filter(|r| r.state == "queued" && ids.contains(&r.id.to_lowercase()))
    {
        let w = worktree_of(r);
        // `EARLIER_HEAD`: a pending row of the same worktree (or, for a null worktree, of the same source
        // incarnation) ahead of `r` that the head may not pass, or an earlier deferred row that was released.
        let mut earlier: Vec<&RequestRecord> = Vec::new();
        for e in &all {
            let same_scope = match &w {
                Some(w) => worktree_of(e).as_deref() == Some(w.as_str()),
                None => {
                    extra_is_null(e, "worktree_id") && e.source_incarnation == r.source_incarnation
                }
            };
            if !same_scope || e.sequence >= r.sequence {
                continue;
            }
            let pending_state = matches!(e.state.as_str(), "queued" | "running" | "recovering");
            let blocks = (pending_state && passes_queued_sync(e, r, priority, &[]) == Some(false))
                || released_deferred_in(read, e)?;
            if blocks {
                earlier.push(e);
            }
        }
        earlier.sort_by_key(|e| e.sequence);
        let (owner, state) = match &w {
            Some(w) => read_worktree_row(read, w)?.map_or((Value::Null, Value::Null), |row| {
                (
                    row.owner_host_id
                        .map_or(Value::Null, |h| Value::String(h.to_lowercase())),
                    Value::String(row.state),
                )
            }),
            None => (Value::Null, Value::Null),
        };
        let (fence, effect_recovery, mirrors, request_recovery) = match &w {
            Some(w) => worktree_facts(&all, &effects, &refreshes, r, w),
            None => (Value::Null, Value::Null, Value::Null, Value::Null),
        };
        // `ahead`: with the foreground switch on, a managed-sync row names the running foreground writes queued
        // after it on its worktree.
        let ahead = match &w {
            Some(w) if priority && sync_kind(&r.intent) => {
                let mut rows: Vec<&RequestRecord> = all
                    .iter()
                    .filter(|a| {
                        worktree_of(a).as_deref() == Some(w.as_str())
                            && a.sequence > r.sequence
                            && matches!(a.state.as_str(), "running" | "recovering")
                            && !sync_kind(&a.intent)
                    })
                    .collect();
                rows.sort_by_key(|a| a.sequence);
                some_or_null(rows.into_iter().map(|a| request_ref(a, now)).collect())
            }
            _ => Value::Null,
        };
        let backoff = extra_time(r, "next_attempt_at")
            .filter(|t| *t > now)
            .and_then(|_| r.extra.get("next_attempt_at").cloned());
        out.push(json!({
            "id": r.id,
            "request_id": r.request_id,
            "worktree_id": json_text(r.extra.get("worktree_id")),
            "owner_host_id": owner,
            "worktree_state": state,
            "backoff_until": backoff.unwrap_or(Value::Null),
            "claimable": claimable(r, &pending, &worktrees, priority, &claim, &[], now)?,
            "fence": fence,
            "effect_recovery": effect_recovery,
            "mirrors": mirrors,
            "request_recovery": request_recovery,
            "earlier": some_or_null(earlier.iter().map(|e| request_ref(e, now)).collect()),
            "ahead": ahead,
        }));
    }
    Ok(out)
}

impl Store {
    /// `readHeadBlockerRows(ids, hostId, { priority })`: one probe row per queued request asked
    /// about. The host id decides only worktree ownership, and no request here has a worktree.
    pub fn read_head_blocker_rows(&self, spec: &HeadBlockerSpec) -> Result<Vec<Value>> {
        read_head_blocker_rows_in(&*self.read()?, &*self.env, spec)
    }

    /// `readRecoveringHeadRow(id)`: the recovery record of request `id` and the owner of its worktree, or `None`
    /// when the request has no recovery record, no worktree, or its worktree row is gone (the statement's inner
    /// join). An id that is not a uuid refuses with the cast's message.
    pub fn read_recovering_head_row(&self, id: &str) -> Result<Option<Value>> {
        let id = uuid_param(id, "id")?;
        let read = self.read()?;
        let all = all_requests(&*read)?;
        let Some(r) = all
            .iter()
            .find(|r| r.id.eq_ignore_ascii_case(&id) && !extra_is_null(r, "recovery"))
        else {
            return Ok(None);
        };
        let Some(w) = worktree_of(r) else {
            return Ok(None);
        };
        let Some(row) = read_worktree_row(&*read, &w)? else {
            return Ok(None);
        };
        Ok(Some(json!({
            "ref": recovery_ref(r),
            "owner_host_id": row.owner_host_id.map_or(Value::Null, |h| Value::String(h.to_lowercase())),
        })))
    }
}

#[cfg(test)]
mod tests {
    use super::HeadBlockerSpec;
    use crate::Store;
    use crate::journal::RequestRecord;
    use crate::persistence::effects::{EffectRecord, effect_entries_for_test};
    use crate::persistence::worktree_admission::{RefreshRecord, put_refresh};
    use crate::test_support::store;
    use serde_json::{Value, json};

    const HOST_A: &str = "00000000-0000-4000-8000-00000000000a";
    const HOST_B: &str = "00000000-0000-4000-8000-00000000000b";
    const WORKTREE: &str = "e0000000-0000-4000-8000-0000000000e1";
    const REQ_1: &str = "b0000000-0000-4000-8000-0000000000b1";
    const REQ_2: &str = "b0000000-0000-4000-8000-0000000000b2";
    const REQ_3: &str = "b0000000-0000-4000-8000-0000000000b3";
    const REQ_4: &str = "b0000000-0000-4000-8000-0000000000b4";

    fn admit(s: &Store, request: &str, slug: &str, kind: &str, worktree: Option<&str>) -> String {
        let inc = s.read_source_membership("default").unwrap().unwrap()["incarnation"].clone();
        let input: crate::persistence::WriteRequestInsert = serde_json::from_value(json!({
            "principalKind": "local_cli", "principalId": "p1", "requestId": request,
            "operation": "put_page", "sourceId": "default", "sourceIncarnation": inc, "slug": slug,
            "worktreeId": worktree, "digest": "d", "intent": { "kind": kind }, "authority": {},
            "intentBytes": 1, "terminalReservation": 4096, "targetKind": "page",
            "protocolVersion": 1, "admitterVersion": "v", "counterKeys": [], "state": "queued",
        }))
        .unwrap();
        s.insert_write_request(&input).unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    fn world(state: &str) -> Store {
        let s = store();
        let worktree = serde_json::from_value(
            json!({ "id": WORKTREE, "ownerHostId": HOST_A, "ownerEpoch": 1, "state": state }),
        )
        .unwrap();
        s.insert_worktree(&worktree).unwrap();
        s
    }

    fn probe(s: &Store, ids: &[&str], host: Option<&str>, priority: bool) -> Vec<Value> {
        let spec: HeadBlockerSpec =
            serde_json::from_value(json!({ "ids": ids, "hostId": host, "priority": priority }))
                .unwrap();
        s.read_head_blocker_rows(&spec).unwrap()
    }

    /// Rewrites request `id` with `edit` applied to its record.
    fn edit_request(s: &Store, id: &str, edit: impl Fn(&mut RequestRecord)) {
        s.write(|tx| {
            let mut r: RequestRecord = crate::get_json(&*tx, &crate::keys::request(id))?.unwrap();
            edit(&mut r);
            crate::journal::write_request(tx, &r)
        })
        .unwrap();
    }

    fn reserved_request_column(field: &str) {
        let s = world("active");
        let id = admit(&s, REQ_1, "notes/a", "put_page", Some(WORKTREE));
        let object = json!({"nested": [{"$serde_json::private::RawValue": "not JSON"}]});
        edit_request(&s, &id, |r| match field {
            "intent" => r.intent = object.clone(),
            "authority" => r.authority = object.clone(),
            "outcome" => r.outcome = Some(object.clone()),
            "recovery" => {
                r.extra.insert("recovery".into(), object.clone());
            }
            _ => unreachable!(),
        });
        assert_eq!(probe(&s, &[&id], Some(HOST_A), false).len(), 1, "{field}");
        let read = s.read().unwrap();
        let r: RequestRecord = crate::get_json(&*read, &crate::keys::request(&id))
            .unwrap()
            .unwrap();
        let got = match field {
            "intent" => r.intent,
            "authority" => r.authority,
            "outcome" => r.outcome.unwrap(),
            _ => r.extra["recovery"].clone(),
        };
        assert_eq!(got, object, "{field}");
    }

    #[test]
    fn part8_head_blockers_reserved_intent() {
        reserved_request_column("intent");
    }
    #[test]
    fn part8_head_blockers_reserved_authority() {
        reserved_request_column("authority");
    }
    #[test]
    fn part8_head_blockers_reserved_outcome() {
        reserved_request_column("outcome");
    }
    #[test]
    fn part8_head_blockers_reserved_recovery() {
        reserved_request_column("recovery");
    }

    /// An effect whose `field` holds a reserved key as the first key of a stored object (the order
    /// `jsonb::order` leaves after a read-modify-write) reads back unchanged through the head-blocker
    /// probe, the git-gap census and `all_effects`.
    fn reserved_effect_column(field: &str) {
        let s = world("active");
        let id = admit(&s, REQ_1, "notes/a", "put_page", Some(WORKTREE));
        let object = json!({"nested": [{"$serde_json::private::RawValue": "not JSON"}]});
        let mut effect = EffectRecord {
            id: 1,
            request_id: id.clone(),
            kind: "withdrawal-mirror".into(),
            revision: None,
            data: json!({}),
            state: "queued".into(),
            execution_token: None,
            updated_at_us: 1,
            source_id: Some("default".into()),
            source_incarnation: None,
            worktree_id: Some(WORKTREE.into()),
            claim_expires_at_us: None,
            next_attempt_at_us: 0,
            attempts: 0,
            error_code: None,
            outcome: None,
            recovery: None,
            recovery_bytes: 0,
            claim_owner: None,
        };
        match field {
            "data" => effect.data = object.clone(),
            "outcome" => effect.outcome = Some(object.clone()),
            "recovery" => effect.recovery = Some(object.clone()),
            "claim_owner" => effect.claim_owner = Some(object.clone()),
            _ => unreachable!(),
        }
        s.write(|tx| {
            for (k, v) in effect_entries_for_test(std::slice::from_ref(&effect)) {
                tx.put(&k, &v)?;
            }
            Ok(())
        })
        .unwrap();
        assert_eq!(probe(&s, &[&id], Some(HOST_A), false).len(), 1, "{field}");
        s.read_git_gap_source_rows("default", &[], "sync-hold")
            .unwrap_or_else(|e| panic!("{field}: git-gap census: {e}"));
        let read = s.read().unwrap();
        let all = crate::persistence::all_effects(&*read).unwrap();
        assert_eq!(all, vec![effect], "{field}");
    }

    #[test]
    fn part8_head_blockers_reserved_effect_data() {
        reserved_effect_column("data");
    }
    #[test]
    fn part8_head_blockers_reserved_effect_outcome() {
        reserved_effect_column("outcome");
    }
    #[test]
    fn part8_head_blockers_reserved_effect_recovery() {
        reserved_effect_column("recovery");
    }
    #[test]
    fn part8_head_blockers_reserved_effect_claim_owner() {
        reserved_effect_column("claim_owner");
    }

    #[test]
    fn a_request_on_a_worktree_names_its_owner_state_claimant_and_the_request_ahead() {
        let s = world("draining");
        admit(&s, REQ_1, "notes/a", "put_page", Some(WORKTREE));
        let second = admit(&s, REQ_2, "notes/b", "put_page", Some(WORKTREE));
        let rows = probe(&s, &[&second], Some(HOST_A), false);
        assert_eq!(rows[0]["worktree_id"], WORKTREE);
        assert_eq!(rows[0]["owner_host_id"], HOST_A);
        assert_eq!(rows[0]["worktree_state"], "draining");
        assert_eq!(rows[0]["claimable"], false);
        assert_eq!(rows[0]["earlier"][0]["request_id"], REQ_1);

        // An active worktree is claimed in its order, by its owner only.
        let s = world("active");
        let first = admit(&s, REQ_1, "notes/a", "put_page", Some(WORKTREE));
        let second = admit(&s, REQ_2, "notes/b", "put_page", Some(WORKTREE));
        assert_eq!(
            probe(&s, &[&first], Some(HOST_A), false)[0]["claimable"],
            true
        );
        assert_eq!(
            probe(&s, &[&first], Some(HOST_B), false)[0]["claimable"],
            false
        );
        assert_eq!(
            probe(&s, &[&first], Some(HOST_B), false)[0]["owner_host_id"],
            HOST_A
        );
        let behind = probe(&s, &[&second], Some(HOST_A), false);
        assert_eq!(behind[0]["claimable"], false);
        assert_eq!(behind[0]["earlier"].as_array().unwrap().len(), 1);
        assert_eq!(
            probe(&s, &[&first], Some(HOST_A), false)[0]["earlier"],
            Value::Null
        );
    }

    #[test]
    fn a_fence_a_recovery_a_mirror_and_a_running_write_are_named_on_the_head() {
        let s = world("active");
        let first = admit(&s, REQ_1, "notes/a", "put_page", Some(WORKTREE));
        let second = admit(&s, REQ_2, "notes/b", "put_page", Some(WORKTREE));
        let sync = admit(&s, REQ_3, "notes/c", "managed_sync_run", Some(WORKTREE));
        let behind = admit(&s, REQ_4, "notes/d", "put_page", Some(WORKTREE));
        edit_request(&s, &behind, |r| r.state = "running".into());
        edit_request(&s, &first, |r| {
            r.state = "running".into();
            r.extra.insert(
                "recovery".into(),
                json!({ "version": "7", "path": "a.md", "beforeHash": "b1", "afterHash": "a1",
                        "files": [{ "path": "a.md", "beforeHash": "b1", "afterHash": "a1" }] }),
            );
        });
        let refresh: RefreshRecord = serde_json::from_value(json!({
            "id": "f0000000-0000-4000-8000-0000000000f1", "worktree_id": WORKTREE, "source_ids": ["default"],
            "state": "fenced", "target_head": "h", "created_at_us": 1, "updated_at_us": 1,
        }))
        .unwrap();
        let effect = |id: i64, kind: &str, recovery: Option<Value>, data: Value| EffectRecord {
            id,
            request_id: first.clone(),
            kind: kind.into(),
            revision: None,
            data,
            state: "queued".into(),
            execution_token: None,
            updated_at_us: 1,
            source_id: Some("default".into()),
            source_incarnation: None,
            worktree_id: Some(WORKTREE.into()),
            claim_expires_at_us: None,
            next_attempt_at_us: 0,
            attempts: 0,
            error_code: recovery.as_ref().map(|_| "git_failed".into()),
            outcome: None,
            recovery,
            recovery_bytes: 0,
            claim_owner: None,
        };
        let effects = [
            effect(
                1,
                "publish",
                Some(
                    json!({ "slug": "notes/a", "path": "a.md", "beforeHash": "x", "afterHash": "y", "version": 3 }),
                ),
                json!({}),
            ),
            effect(
                2,
                "withdrawal-mirror",
                None,
                json!({ "targets": [{ "slug": "notes/b" }] }),
            ),
        ];
        s.write(|tx| {
            put_refresh(tx, &refresh)?;
            for (k, v) in effect_entries_for_test(&effects) {
                tx.put(&k, &v)?;
            }
            Ok(())
        })
        .unwrap();

        let row = &probe(&s, &[&second], Some(HOST_A), false)[0];
        assert_eq!(row["claimable"], false);
        assert_eq!(row["fence"], json!({ "id": refresh.id, "state": "fenced" }));
        assert_eq!(
            row["effect_recovery"],
            json!([{ "id": "1", "request_id": REQ_1, "error_code": "git_failed", "slug": "notes/a",
                     "path": "a.md", "before": "x", "after": "y", "version": 3 }])
        );
        assert_eq!(row["mirrors"], json!(["2"]));
        assert_eq!(
            row["request_recovery"],
            json!([{ "request_id": REQ_1, "state": "running", "blocked_reason": null, "slug": "notes/a",
                     "version": "7", "path": "a.md", "before": "b1", "after": "a1",
                     "files": [{ "path": "a.md", "before": "b1", "after": "a1" }] }])
        );
        assert_eq!(row["ahead"], Value::Null, "only a sync row has rows ahead");
        // A sync row with the foreground switch on names the running foreground write queued after it.
        let sync_row = &probe(&s, &[&sync], Some(HOST_A), true)[0];
        assert_eq!(sync_row["ahead"].as_array().unwrap().len(), 1);
        assert_eq!(sync_row["ahead"][0]["request_id"], REQ_4);
        assert_eq!(sync_row["ahead"][0]["state"], "running");
        assert_eq!(
            probe(&s, &[&sync], Some(HOST_A), false)[0]["ahead"],
            Value::Null
        );
        // A head that is itself recovering: its record and the worktree's owner; none for a request without one.
        let head = s.read_recovering_head_row(&first).unwrap().unwrap();
        assert_eq!(head["owner_host_id"], HOST_A);
        assert_eq!(head["ref"], row["request_recovery"][0]);
        assert!(s.read_recovering_head_row(&second).unwrap().is_none());
        assert!(s.read_recovering_head_row("not-a-uuid").is_err());
        let _ = sync;
    }
}
