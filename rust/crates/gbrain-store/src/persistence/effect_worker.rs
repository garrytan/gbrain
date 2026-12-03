//! The effect worker's statements: the claim of the next due effect and the updates that settle a
//! claim (`src/core/engine-sql/persistence-effect-worker.ts`; rust/docs/store/persistence.md,
//! "Effect worker").
//!
//! Every statement here names its effect by id and, once claimed, by the claim's execution token,
//! as the Postgres statements do (`WHERE id=$1 AND execution_token=$2::uuid`). An effect on a
//! worktree is claimed only by the worktree's owner host, while no refresh fences the worktree and
//! no effect or request there carries a recovery (`write_claim_terms.rs`); a recovery on a
//! worktree never blocks an effect without one.

use super::effects::{EffectRecord, all_effects, effect_by_id, write_effect};
use super::worktree_admission::all_refreshes;
use super::write_claim_terms::effect_claimable_on_worktree;
use super::{all_requests, is_uuid, json_text};
use crate::Store;
use crate::env::Env;
use crate::error::{Result, StoreError};
use crate::fence;
use crate::kv::{KvRead, KvWrite};
use crate::leases::{CLAIM_EFFECT, LeaseToken, LostReason, lease_lost};
use serde::Deserialize;
use serde_json::{Map, Value, json};

/// A `::uuid` parameter, lower-cased; anything else refuses with the Postgres cast's own words.
pub(super) fn pg_uuid(text: &str) -> Result<String> {
    if is_uuid(text) {
        Ok(text.to_lowercase())
    } else {
        Err(StoreError::invalid(format!(
            "invalid input syntax for type uuid: \"{text}\""
        )))
    }
}

/// The claim lease: `claim_expires_at=now()+interval '2 minutes'`.
pub(super) const CLAIM_LEASE_US: i64 = 120_000_000;

/// The data keys a completed claim drops (`data-'retry_slugs'-'target_failures'-...`).
const COMPLETED_DROPS: [&str; 6] = [
    "retry_slugs",
    "target_failures",
    "failing_target",
    "busy_retries",
    "busy_since",
    "busy_at",
];

/// `$1` as Postgres casts an effect id to bigint: surrounding whitespace and a sign are accepted.
pub(super) fn effect_id(text: &str) -> Result<i64> {
    text.trim().parse::<i64>().map_err(|_| {
        StoreError::invalid(format!("invalid input syntax for type bigint: \"{text}\""))
    })
}

/// `$N::double precision*interval '1 millisecond'`, in microseconds.
/// An interval past what a 64-bit microsecond count holds refuses, and never saturates.
pub(super) fn delay_us(ms: f64) -> Result<i64> {
    let us = (ms * 1000.0).round();
    // 2^63 is exactly representable: `-2^63 <= us < 2^63` is the i64 range.
    if !us.is_finite() || !(-9_223_372_036_854_775_808.0..9_223_372_036_854_775_808.0).contains(&us)
    {
        return Err(StoreError::invalid(format!(
            "interval out of range: {ms} milliseconds"
        )));
    }
    Ok(us as i64)
}

/// `now + interval`: a timestamp that no 64-bit microsecond count holds refuses.
pub(super) fn after(now: i64, delay_us: i64) -> Result<i64> {
    now.checked_add(delay_us)
        .ok_or_else(|| StoreError::invalid("timestamp out of range"))
}

/// `jsonb_array_length(COALESCE(data->'parked','[]'::jsonb))>0`: a `parked` that is no array
/// refuses, as `jsonb_array_length` does.
pub(super) fn has_parked(data: &Value) -> Result<bool> {
    match data.get("parked") {
        None => Ok(false),
        Some(Value::Array(items)) => Ok(!items.is_empty()),
        Some(Value::Object(_)) => Err(StoreError::invalid(
            "cannot get array length of a non-array",
        )),
        Some(_) => Err(StoreError::invalid("cannot get array length of a scalar")),
    }
}

/// `data - key - key ...` on an object; any other value is returned as it is (`-` on a scalar
/// refuses on Postgres, and the worker stores objects only).
pub(super) fn without(data: &Value, drop: &[&str]) -> Value {
    match data {
        Value::Object(map) => Value::Object(
            map.iter()
                .filter(|(k, _)| !drop.contains(&k.as_str()))
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect(),
        ),
        other => other.clone(),
    }
}

/// `jsonb_set(data, '{key}', value)`: sets a top-level key of an object.
fn with_key(data: Value, key: &str, value: Value) -> Value {
    match data {
        Value::Object(mut map) => {
            map.insert(key.into(), value);
            Value::Object(map)
        }
        other => other,
    }
}

/// `data || patch` for two objects: the patch's keys win.
fn merged(data: &Value, patch: &Value) -> Value {
    match (data, patch) {
        (Value::Object(base), Value::Object(extra)) => {
            let mut map: Map<String, Value> = base.clone();
            for (k, v) in extra {
                map.insert(k.clone(), v.clone());
            }
            Value::Object(map)
        }
        _ => patch.clone(),
    }
}

/// The owner key a claim stamp names: `concat_ws(':', pid, nonce, start)` of `claim_owner->'owner'`.
fn owner_key(stamp: Option<&Value>) -> String {
    let owner = stamp.and_then(|s| s.get("owner"));
    ["pid", "nonce", "start"]
        .iter()
        .filter_map(|k| json_text(owner.and_then(|o| o.get(*k))))
        .collect::<Vec<_>>()
        .join(":")
}

/// `DEAD_OWNER_EFFECT_SQL`: a running effect with no recovery whose stamp of its current token names
/// an owner in `dead`.
fn dead_owner_claim(e: &EffectRecord, dead: &[String]) -> bool {
    e.state == "running"
        && e.recovery.is_none()
        && json_text(e.claim_owner.as_ref().and_then(|s| s.get("token")))
            .is_some_and(|t| e.execution_token.as_deref() == Some(t.as_str()))
        && dead.contains(&owner_key(e.claim_owner.as_ref()))
}

/// `CLAIMABLE_EFFECT_SQL` without its row lock: the next effect host `host_id` may claim.
pub(crate) fn select_claimable_effect_in(
    read: &dyn KvRead,
    now: i64,
    host_id: &str,
    dead_owners: &[String],
) -> Result<Option<EffectRecord>> {
    let host = pg_uuid(host_id)?;
    let effects = all_effects(read)?;
    let mirror_pending = |e: &EffectRecord| {
        effects.iter().any(|m| {
            m.request_id == e.request_id
                && m.kind == "withdrawal-mirror"
                && (m.state == "queued" || m.state == "running")
        })
    };
    let due: Vec<&EffectRecord> = effects
        .iter()
        .filter(|e| {
            let due_state = e.state == "queued"
                || (e.state == "running" && e.claim_expires_at_us.is_some_and(|t| t < now))
                || dead_owner_claim(e, dead_owners);
            due_state
                && e.next_attempt_at_us <= now
                && e.recovery.is_none()
                && (e.kind == "withdrawal-mirror" || !mirror_pending(e))
        })
        .collect();
    // A due effect on a worktree is claimable only by its owner host, while no refresh fences the
    // worktree and nothing there is in recovery (`write_claim_terms.rs`).
    let requests = all_requests(read)?;
    let refreshes = all_refreshes(read)?;
    let mut claimable = Vec::new();
    for e in due {
        let ok = match &e.worktree_id {
            None => true,
            Some(w) => {
                effect_claimable_on_worktree(read, w, &host, &effects, &requests, &refreshes)?
            }
        };
        if ok {
            claimable.push(e);
        }
    }
    Ok(claimable
        .into_iter()
        .min_by_key(|e| (e.next_attempt_at_us, e.id))
        .cloned())
}

/// `claimCoalescedGitEffects(input)`'s input: the host, its worktree, how many, the owner keys
/// proved dead, and the `claim_owner` owner as JSON text (`$5::text::jsonb`).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CoalescedGitClaim {
    pub host_id: String,
    pub worktree_id: String,
    pub limit: i64,
    #[serde(default)]
    pub dead_owners: Vec<String>,
    pub owner_json: String,
    /// The caller's host registration (lane L5). Each claimed effect records its lease name and epoch
    /// (`CLAIM_EFFECT`, the effect id as decimal text), as the ordinary effect claim does, so `settle_effect` and the
    /// Git effect writes finish it only under the same epoch.
    #[serde(default)]
    pub fence: Option<LeaseToken>,
}

/// `CLAIM_COALESCED_GIT_EFFECTS_SQL`: up to `limit` ready single-file Git effects of the worktree
/// (a `relative_path` key and no `targets`, `source_scan` or `version` key), oldest due first, each
/// claimed under a fresh token with `claim_owner = { token, owner }`, a 2-minute lease and one more
/// attempt. The worktree must be owned by the host, unfenced and free of recoveries
/// (`effect_claimable_on_worktree`, the statement's InitPlan); an effect behind an unsettled
/// withdrawal mirror of its request is skipped. The claimed rows, in claim order.
///
/// Guarantee (no row lock): the statement's `FOR UPDATE ... SKIP LOCKED` keeps two claimers from
/// taking one effect. Here the read of every candidate and its stamp run in one store write
/// transaction. While explicit transactions hold the writer no other commit interleaves; under
/// optimistic transactions (multi-user mode) every candidate and stamped row is in the read set and a
/// racing claim aborts with `write_conflict` instead of claiming twice
/// (`claim_coalesced_git_effects` asserts, and carries the proof).
pub(crate) fn claim_coalesced_git_effects_in(
    tx: &mut dyn KvWrite,
    env: &dyn Env,
    input: &CoalescedGitClaim,
) -> Result<Vec<Value>> {
    let host = pg_uuid(&input.host_id)?;
    let worktree = pg_uuid(&input.worktree_id)?;
    let limit = usize::try_from(input.limit)
        .map_err(|_| StoreError::invalid("LIMIT must not be negative".to_string()))?;
    let owner: Value = serde_json::from_str(&input.owner_json)
        .map_err(|e| StoreError::invalid(format!("invalid input syntax for type json: {e}")))?;
    let now = env.now_micros();
    let effects = all_effects(&*tx)?;
    let requests = all_requests(&*tx)?;
    let refreshes = all_refreshes(&*tx)?;
    if limit == 0
        || !effect_claimable_on_worktree(&*tx, &worktree, &host, &effects, &requests, &refreshes)?
    {
        return Ok(Vec::new());
    }
    let mirror_pending = |e: &EffectRecord| {
        effects.iter().any(|m| {
            m.request_id == e.request_id
                && m.kind == "withdrawal-mirror"
                && (m.state == "queued" || m.state == "running")
        })
    };
    let has = |e: &EffectRecord, key: &str| e.data.get(key).is_some();
    let mut ready: Vec<&EffectRecord> = effects
        .iter()
        .filter(|e| {
            let due_state = e.state == "queued"
                || (e.state == "running" && e.claim_expires_at_us.is_some_and(|t| t < now))
                || dead_owner_claim(e, &input.dead_owners);
            e.worktree_id.as_deref() == Some(worktree.as_str())
                && e.kind == "git"
                && has(e, "relative_path")
                && !has(e, "targets")
                && !has(e, "source_scan")
                && !has(e, "version")
                && due_state
                && e.next_attempt_at_us <= now
                && e.recovery.is_none()
                && !mirror_pending(e)
        })
        .collect();
    ready.sort_by_key(|e| (e.next_attempt_at_us, e.id));
    let mut claimed = Vec::new();
    for e in ready.into_iter().take(limit) {
        let mut e = e.clone();
        let token = env.new_uuid();
        e.state = "running".into();
        e.execution_token = Some(token.clone());
        e.claim_owner = Some(json!({ "token": token, "owner": owner.clone() }));
        e.claim_expires_at_us = Some(now + CLAIM_LEASE_US);
        e.attempts += 1;
        e.updated_at_us = now;
        write_effect(tx, &e)?;
        claimed.push(e.to_row());
    }
    Ok(claimed)
}

/// The effect a settle statement names: `WHERE id=$1 AND execution_token=$2::uuid`, plus
/// `recovery IS NULL` when `no_recovery` is set.
pub(super) fn claimed(
    read: &dyn KvRead,
    id: &str,
    token: Option<&str>,
    no_recovery: bool,
) -> Result<Option<EffectRecord>> {
    let id = effect_id(id)?;
    // A null token matches no row (`execution_token=NULL` is never true).
    let Some(token) = token.map(pg_uuid).transpose()? else {
        return Ok(None);
    };
    Ok(effect_by_id(read, id)?.filter(|e| {
        e.execution_token.as_deref() == Some(token.as_str())
            && (!no_recovery || e.recovery.is_none())
    }))
}

/// `stampEffectClaim(claim)`: claims effect `id` with `token`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectClaim {
    pub id: String,
    pub token: String,
    /// The `claim_owner` stamp as JSON text (`$3::text::jsonb`).
    pub owner_json: String,
    /// The caller's host registration (lane L5). The claim records its lease name and epoch.
    #[serde(default)]
    pub fence: Option<LeaseToken>,
    /// The owner keys the caller proved dead (as `select_claimable_effect` takes them): a multi-user stamp may take
    /// a running effect held by one of them before its lease runs out.
    #[serde(default)]
    pub dead_owners: Vec<String>,
}

/// Whether a stamp may take effect `e` now (multi-user): queued, or running with a lapsed lease or a dead owner's
/// claim, and no recovery record (a recovering effect keeps its own path). A finished or failed effect is not.
fn effect_claimable_now(e: &EffectRecord, now: i64, dead_owners: &[String]) -> bool {
    e.recovery.is_none()
        && match e.state.as_str() {
            "queued" => true,
            "running" => {
                e.claim_expires_at_us.is_some_and(|t| t < now) || dead_owner_claim(e, dead_owners)
            }
            _ => false,
        }
}

pub(crate) fn stamp_effect_claim_in(
    tx: &mut dyn KvWrite,
    env: &dyn Env,
    claim: &EffectClaim,
) -> Result<Option<Value>> {
    claim_effect_in(tx, env, claim, false)
}

/// `claimEffectRecovery`'s statement: the same stamp, only while the effect holds a recovery record
/// (`WHERE id=$1 AND recovery IS NOT NULL`).
pub(crate) fn claim_effect_recovery_in(
    tx: &mut dyn KvWrite,
    env: &dyn Env,
    claim: &EffectClaim,
) -> Result<Option<Value>> {
    claim_effect_in(tx, env, claim, true)
}

fn claim_effect_in(
    tx: &mut dyn KvWrite,
    env: &dyn Env,
    claim: &EffectClaim,
    recovering_only: bool,
) -> Result<Option<Value>> {
    let id = effect_id(&claim.id)?;
    let token = pg_uuid(&claim.token)?;
    let owner: Value = serde_json::from_str(&claim.owner_json)
        .map_err(|e| StoreError::invalid(format!("invalid input syntax for type json: {e}")))?;
    let Some(mut e) = effect_by_id(&*tx, id)? else {
        return Ok(None);
    };
    if recovering_only && e.recovery.is_none() {
        return Ok(None);
    }
    let now = env.now_micros();
    e.state = "running".into();
    e.execution_token = Some(token);
    e.claim_owner = Some(owner);
    e.claim_expires_at_us = Some(now + CLAIM_LEASE_US);
    e.attempts += 1;
    e.updated_at_us = now;
    write_effect(tx, &e)?;
    Ok(Some(e.to_row()))
}

/// The effect claim a vector install runs under (lane L5, G2): the install's own write asserts the host fence and the
/// claim's epoch, so a worker whose host lease was taken over during its provider call installs nothing.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallClaim {
    pub effect_id: String,
    /// The execution token the worker's claim minted.
    pub token: String,
    /// The caller's host registration.
    #[serde(default)]
    pub fence: Option<LeaseToken>,
}

impl Store {
    /// Inside the install's write transaction, on a multi-user store: the host's lease is held now, the effect is
    /// still `running` under `claim.token`, and the claim was taken under this fence's lease name and epoch. Refuses
    /// `lease_lost` (nothing written) otherwise. A plain store never calls it.
    pub(crate) fn assert_install_claim(
        &self,
        tx: &mut dyn KvWrite,
        claim: &InstallClaim,
    ) -> Result<()> {
        let fence = claim.fence.as_ref();
        fence::begin(self, tx, fence, "install_vectors")?;
        let id = effect_id(&claim.effect_id)?;
        let token = pg_uuid(&claim.token)?;
        fence::claim_held(self, tx, CLAIM_EFFECT, &id.to_string(), fence)?;
        let live = effect_by_id(&*tx, id)?.is_some_and(|e| {
            e.state == "running" && e.execution_token.as_deref() == Some(token.as_str())
        });
        if !live {
            return Err(lease_lost(
                LostReason::ClaimEpochMismatch,
                fence.map_or("install_vectors", |f| f.name.as_str()),
                fence.map_or(0, |f| f.epoch),
                None,
            ));
        }
        Ok(())
    }
}

/// One claimed effect a settle statement names: its id and its claim's execution token.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectSettle {
    pub id: String,
    /// The claim's execution token; null matches no claim.
    #[serde(default)]
    pub token: Option<String>,
    /// `advanceEffectRow`: the slug the cursor moves to.
    #[serde(default)]
    pub slug: Option<String>,
    /// `completeEffectRow`: the outcome as JSON text.
    #[serde(default)]
    pub outcome_json: Option<String>,
    /// `requeueEffectRow` / `parkEffectRow`: the new data, `retryBusyEffectRow`: the patch, as JSON text.
    #[serde(default)]
    pub data_json: Option<String>,
    /// `retryEffectRow` / `requeueEffectRow` / `failEffectRow`: the error code.
    #[serde(default)]
    pub reason: Option<String>,
    /// `retryEffectRow` / `retryBusyEffectRow` / `requeueEffectRow`: the wait before the next claim.
    #[serde(default)]
    pub delay_ms: Option<f64>,
    /// The caller's host registration (lane L5): a claimed effect settles only under the epoch it was claimed under.
    #[serde(default)]
    pub fence: Option<LeaseToken>,
}

fn json_param(text: Option<&str>, what: &str) -> Result<Value> {
    let Some(text) = text else {
        return Err(StoreError::invalid(format!("{what} is required")));
    };
    serde_json::from_str(text)
        .map_err(|e| StoreError::invalid(format!("invalid input syntax for type json: {e}")))
}

/// Clears the claim: `execution_token=NULL,claim_expires_at=NULL,claim_owner=NULL`.
fn release(e: &mut EffectRecord, now: i64) {
    e.execution_token = None;
    e.claim_expires_at_us = None;
    e.claim_owner = None;
    e.updated_at_us = now;
}

/// Which settle statement runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Settle {
    Renew,
    Advance,
    Complete,
    Retry,
    RetryBusy,
    Requeue,
    Park,
    Fail,
}

/// Runs one settle statement; `true` when it matched the claim.
pub(crate) fn settle_effect_in(
    tx: &mut dyn KvWrite,
    env: &dyn Env,
    action: Settle,
    spec: &EffectSettle,
) -> Result<bool> {
    // retryEffect and retryBusyEffect also settle a claim that holds a recovery record.
    let no_recovery = !matches!(action, Settle::Retry | Settle::RetryBusy);
    // Parameters are cast before any row is read, as Postgres binds them.
    let delay = match action {
        Settle::Retry | Settle::RetryBusy | Settle::Requeue => {
            Some(delay_us(spec.delay_ms.unwrap_or(0.0))?)
        }
        _ => None,
    };
    let payload = match action {
        Settle::Complete => Some(json_param(spec.outcome_json.as_deref(), "outcome")?),
        Settle::RetryBusy | Settle::Requeue | Settle::Park => {
            Some(json_param(spec.data_json.as_deref(), "data")?)
        }
        _ => None,
    };
    let Some(mut e) = claimed(&*tx, &spec.id, spec.token.as_deref(), no_recovery)? else {
        return Ok(false);
    };
    let now = env.now_micros();
    match action {
        Settle::Renew => {
            if e.state != "running" {
                return Ok(false);
            }
            e.claim_expires_at_us = Some(now + CLAIM_LEASE_US);
            e.updated_at_us = now;
        }
        Settle::Advance => {
            let slug = spec
                .slug
                .clone()
                .ok_or_else(|| StoreError::invalid("slug is required"))?;
            let base = if e.kind == "embedding" {
                with_key(e.data.clone(), "embedding_attempt_base", json!(e.attempts))
            } else {
                without(&e.data, &["target_failures", "failing_target"])
            };
            e.data = with_key(base, "after_slug", Value::String(slug));
            e.state = "queued".into();
            e.next_attempt_at_us = now;
            e.error_code = None;
            release(&mut e, now);
        }
        Settle::Complete => {
            let parked = has_parked(&e.data)?;
            e.state = if parked { "failed" } else { "committed" }.into();
            e.error_code = parked.then(|| "targets_parked".to_string());
            e.data = without(&e.data, &COMPLETED_DROPS);
            e.outcome = payload;
            release(&mut e, now);
        }
        Settle::Retry => {
            e.state = "queued".into();
            e.error_code = spec.reason.clone();
            e.next_attempt_at_us = after(now, delay.unwrap_or(0))?;
            release(&mut e, now);
        }
        Settle::RetryBusy => {
            e.state = "queued".into();
            e.error_code = Some("writer_busy".into());
            e.data = merged(&e.data, payload.as_ref().unwrap_or(&Value::Null));
            e.next_attempt_at_us = after(now, delay.unwrap_or(0))?;
            release(&mut e, now);
        }
        Settle::Requeue => {
            e.state = "queued".into();
            e.data = payload.unwrap_or(Value::Null);
            e.error_code = spec.reason.clone();
            e.next_attempt_at_us = after(now, delay.unwrap_or(0))?;
            release(&mut e, now);
        }
        Settle::Park => {
            e.state = "failed".into();
            e.data = payload.unwrap_or(Value::Null);
            e.error_code = Some("targets_parked".into());
            release(&mut e, now);
        }
        Settle::Fail => {
            e.state = "failed".into();
            e.error_code = spec.reason.clone();
            release(&mut e, now);
        }
    }
    if e.data.is_null() {
        return Err(super::violation(
            "null value in column \"data\" of relation \"persistence_effects\" violates not-null constraint",
        ));
    }
    write_effect(tx, &e)?;
    Ok(true)
}

/// `readMirrorGateRows(requestIds)`: every withdrawal mirror of these requests that has not
/// committed, or committed with its publications recorded, as `{ request_id, state, data }`.
pub(crate) fn read_mirror_gate_rows_in(
    read: &dyn KvRead,
    request_ids: &[String],
) -> Result<Vec<Value>> {
    let ids = request_ids
        .iter()
        .map(|id| pg_uuid(id))
        .collect::<Result<Vec<_>>>()?;
    Ok(all_effects(read)?
        .into_iter()
        .filter(|e| {
            e.kind == "withdrawal-mirror"
                && (e.state != "committed" || e.data.get("published").is_some())
                && ids.contains(&e.request_id)
        })
        .map(|e| json!({ "request_id": e.request_id, "state": e.state, "data": e.data }))
        .collect())
}

/// `jsonb_array_elements(COALESCE(data->'parked','[]'))` holds a target whose `error_code` is
/// `code`; a `parked` that is not an array refuses as `jsonb_array_elements` does.
pub(super) fn parked_with(data: &Value, code: &str) -> Result<bool> {
    match data.get("parked") {
        None => Ok(false),
        Some(Value::Array(items)) => Ok(items
            .iter()
            .any(|t| t.get("error_code").and_then(Value::as_str) == Some(code))),
        Some(Value::Object(_)) => Err(StoreError::invalid(
            "cannot extract elements from an object",
        )),
        Some(_) => Err(StoreError::invalid("cannot extract elements from a scalar")),
    }
}

/// `hasRearmableTargets(requestIds, code)`: a Git or embedding effect of one of the requests,
/// unclaimed and not recovering, not settled, with a target parked under `code`, whose request's
/// withdrawal mirror has committed.
pub(crate) fn has_rearmable_targets_in(
    read: &dyn KvRead,
    request_ids: &[String],
    code: &str,
) -> Result<bool> {
    let ids = request_ids
        .iter()
        .map(|id| pg_uuid(id))
        .collect::<Result<Vec<_>>>()?;
    let effects = all_effects(read)?;
    for e in &effects {
        if !ids.contains(&e.request_id)
            || !matches!(e.kind.as_str(), "git" | "embedding")
            || !matches!(e.state.as_str(), "queued" | "failed")
            || e.execution_token.is_some()
            || e.recovery.is_some()
            || e.data.get("settled").is_some()
            || !parked_with(&e.data, code)?
        {
            continue;
        }
        if effects.iter().any(|m| {
            m.request_id == e.request_id && m.kind == "withdrawal-mirror" && m.state == "committed"
        }) {
            return Ok(true);
        }
    }
    Ok(false)
}

impl Store {
    /// `readMirrorGateRows(requestIds)`.
    pub fn read_mirror_gate_rows(&self, request_ids: &[String]) -> Result<Vec<Value>> {
        read_mirror_gate_rows_in(&*self.read()?, request_ids)
    }

    /// `hasRearmableTargets(requestIds, code)`.
    pub fn has_rearmable_targets(&self, request_ids: &[String], code: &str) -> Result<bool> {
        has_rearmable_targets_in(&*self.read()?, request_ids, code)
    }

    /// `selectClaimableEffect(hostId, deadOwners)`: the next effect to claim as its row, or null.
    /// In multi-user mode it passes through its row in `lock_skips::MULTIUSER_PROVEN` (read set, `select_claimable_effect_never_hands_one_effect_to_two_claimants`): a concurrent writer of what the lock protected refuses the commit `write_conflict`.
    pub fn select_claimable_effect(&self, host_id: &str, dead_owners: &[String]) -> Result<Value> {
        self.assert_serialized_transactions("selectClaimableEffect")?;
        let now = self.lease_clock();
        Ok(
            select_claimable_effect_in(&*self.read()?, now, host_id, dead_owners)?
                .map_or(Value::Null, |e| e.to_row()),
        )
    }

    /// `lockEffectClaimRow(effectId)`: the effect's `{ state, execution_token }`, or null when no
    /// effect has the id. The row lock PGLite takes is skipped while explicit transactions hold the writer (`serialized_transactions`), which this fn asserts; the fn is the read.
    /// In multi-user mode it passes through its row in `lock_skips::MULTIUSER_PROVEN` (read set, `lock_effect_claim_row_refuses_when_the_effect_was_claimed`): a concurrent writer of what the lock protected refuses the commit `write_conflict`.
    pub fn lock_effect_claim_row(&self, effect_id: i64) -> Result<Value> {
        self.lock_effect_claim_row_claimed(effect_id, None)
    }

    /// `lock_effect_claim_row` for an effect's install (embedding, links, facts), read inside the install's own
    /// transaction. On a multi-user store, with a `claim`, the host fence must be held now and a claim that is
    /// running under `claim.token` must have been taken under this fence's lease name and epoch (`lease_lost`
    /// otherwise, before the row is answered). A claim that no longer runs under the token is answered as it always
    /// was, and the caller stops on the state and token it reads. A plain store ignores the claim.
    pub fn lock_effect_claim_row_claimed(
        &self,
        effect_id: i64,
        claim: Option<&InstallClaim>,
    ) -> Result<Value> {
        self.assert_serialized_transactions("lockEffectClaimRow")?;
        let read = self.read()?;
        let effect = effect_by_id(&*read, effect_id)?;
        if let Some(claim) = claim.filter(|_| self.multiuser()) {
            let fence = claim.fence.as_ref();
            crate::leases::check_fence(self, &*read, fence, "lock_effect_claim_row")?;
            let token = pg_uuid(&claim.token)?;
            if let Some(e) = &effect
                && e.state == "running"
                && e.execution_token.as_deref() == Some(token.as_str())
            {
                let id = effect_id.to_string();
                match fence {
                    Some(fence) => {
                        crate::leases::check_claim_epoch(&*read, CLAIM_EFFECT, &id, fence)?
                    }
                    None => crate::leases::check_claim_unheld(
                        &*read,
                        CLAIM_EFFECT,
                        &id,
                        self.env.clock_micros(),
                    )?,
                }
            }
        }
        Ok(effect.map_or(
            Value::Null,
            |e| json!({ "state": e.state, "execution_token": e.execution_token }),
        ))
    }

    /// `stampEffectClaim(claim)`: the claimed row, or null when no effect has the id.
    pub fn stamp_effect_claim(&self, claim: &EffectClaim) -> Result<Option<Value>> {
        self.write(|tx| {
            fence::begin(self, tx, claim.fence.as_ref(), "stamp_effect_claim")?;
            // Multi-user: only an effect that is claimable now, read in this same write (see `effect_claimable_now`).
            if self.multiuser()
                && let Some(e) = effect_by_id(&*tx, effect_id(&claim.id)?)?
                && !effect_claimable_now(&e, self.lease_clock(), &claim.dead_owners)
            {
                return Ok(None);
            }
            let row = stamp_effect_claim_in(tx, &*self.claim_env(), claim)?;
            if row.is_some() {
                let id = effect_id(&claim.id)?.to_string();
                fence::claim_taken(
                    self,
                    tx,
                    CLAIM_EFFECT,
                    &id,
                    claim.fence.as_ref(),
                    "stamp_effect_claim",
                    None,
                )?;
            }
            Ok(row)
        })
    }

    /// `claimEffectRecovery(claim)`: the claimed row, or null when the effect holds no recovery record.
    pub fn claim_effect_recovery(&self, claim: &EffectClaim) -> Result<Option<Value>> {
        self.write(|tx| {
            fence::begin(self, tx, claim.fence.as_ref(), "claim_effect_recovery")?;
            let row = claim_effect_recovery_in(tx, &*self.env, claim)?;
            if row.is_some() {
                let id = effect_id(&claim.id)?.to_string();
                fence::claim_taken(
                    self,
                    tx,
                    CLAIM_EFFECT,
                    &id,
                    claim.fence.as_ref(),
                    "claim_effect_recovery",
                    None,
                )?;
            }
            Ok(row)
        })
    }

    /// `claimCoalescedGitEffects(input)`: the claimed rows, in claim order. The `FOR UPDATE ... SKIP LOCKED` PGLite
    /// and Postgres hold until the claiming transaction ends is skipped while explicit transactions hold the writer
    /// (`serialized_transactions`), which this fn asserts first.
    /// In multi-user mode it passes through its row in `lock_skips::MULTIUSER_PROVEN` (read set, `claim_coalesced_git_effects_never_hands_one_effect_to_two_claimants`): the candidates and the stamped rows are read through the transaction's handle, so a racing claim refuses the commit `write_conflict`.
    pub fn claim_coalesced_git_effects(&self, input: &CoalescedGitClaim) -> Result<Vec<Value>> {
        self.assert_serialized_transactions("claimCoalescedGitEffects")?;
        self.write(|tx| {
            fence::begin(
                self,
                tx,
                input.fence.as_ref(),
                "claim_coalesced_git_effects",
            )?;
            let rows = claim_coalesced_git_effects_in(tx, &*self.env, input)?;
            for id in rows.iter().filter_map(|row| row["id"].as_str()) {
                fence::claim_taken(
                    self,
                    tx,
                    CLAIM_EFFECT,
                    id,
                    input.fence.as_ref(),
                    "claim_coalesced_git_effects",
                    None,
                )?;
            }
            Ok(rows)
        })
    }

    /// One settle statement (`renewEffectClaim`, `advanceEffectRow`, `completeEffectRow`, ...):
    /// `true` when it matched the claim.
    pub fn settle_effect(&self, action: Settle, spec: &EffectSettle) -> Result<bool> {
        let fence = spec.fence.as_ref();
        self.write(|tx| {
            fence::begin(self, tx, fence, "settle_effect")?;
            let no_recovery = !matches!(action, Settle::Retry | Settle::RetryBusy);
            // The id and the token are cast after the payload, as Postgres binds them and as this member always has
            // (a malformed id with a missing payload says the payload is missing). So the fence's claim check runs
            // only on an id and token that parse; any other call goes on to `settle_effect_in`, which refuses them
            // in its own order. With no fence nothing here reads the id before `settle_effect_in` does.
            if (fence.is_some() || self.multiuser())
                && let Ok(id) = effect_id(&spec.id)
                && spec.token.as_deref().is_none_or(|t| pg_uuid(t).is_ok())
                && claimed(&*tx, &spec.id, spec.token.as_deref(), no_recovery)?.is_some()
            {
                fence::claim_held(self, tx, CLAIM_EFFECT, &id.to_string(), fence)?;
            }
            let settled = settle_effect_in(tx, &*self.claim_env(), action, spec)?;
            // Every settle but a renewal ends the claim (it releases the execution token). A settle that matched
            // a claim parsed its id.
            if settled && action != Settle::Renew {
                let id = effect_id(&spec.id)?.to_string();
                fence::claim_ended(self, tx, CLAIM_EFFECT, &id, fence)?;
            }
            Ok(settled)
        })
    }
}

/// `rearmLinksEffects`'s spec: the source, the requests whose `links` effects re-arm, and optionally their slugs.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LinksRearm {
    pub source_id: String,
    pub request_ids: Vec<String>,
    #[serde(default)]
    pub slugs: Option<Vec<String>>,
}

impl Store {
    /// `rearmLinksEffects(opts)`: queues again, unclaimed and due now, each `links` effect of the
    /// requests in the source (of the slugs when given) that carries no `batch_reconciled` and no
    /// recovery, and marks it re-armed. Returns how many re-armed. The store keeps no persistence
    /// protocol setting, so the protocol predicate always holds.
    pub fn rearm_links_effects(&self, spec: &LinksRearm) -> Result<u64> {
        if spec.request_ids.is_empty() {
            return Ok(0);
        }
        let ids: Vec<String> = spec
            .request_ids
            .iter()
            .map(|id| pg_uuid(id))
            .collect::<Result<_>>()?;
        let now = self.env.now_micros();
        self.write(|tx| {
            let mut rearmed = 0u64;
            for mut e in all_effects(&*tx)? {
                let slug_ok = match &spec.slugs {
                    None => true,
                    Some(slugs) => e
                        .data
                        .get("slug")
                        .and_then(Value::as_str)
                        .is_some_and(|s| slugs.iter().any(|w| w == s)),
                };
                if e.kind != "links"
                    || e.source_id.as_deref() != Some(spec.source_id.as_str())
                    || !ids.iter().any(|id| *id == e.request_id.to_lowercase())
                    || !slug_ok
                    || e.data.get("batch_reconciled").is_some()
                    || e.recovery.is_some()
                {
                    continue;
                }
                e.state = "queued".into();
                release(&mut e, now);
                e.next_attempt_at_us = now;
                e.error_code = None;
                e.outcome = None;
                e.data = with_key(e.data, "batch_reconciled", Value::Bool(true));
                write_effect(tx, &e)?;
                rearmed += 1;
            }
            Ok(rearmed)
        })
    }
}
