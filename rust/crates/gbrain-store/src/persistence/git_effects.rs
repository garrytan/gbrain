//! The managed Git effect runner's statements (`gitEffectStore()`,
//! `src/core/engine-sql/git-effects.ts`; rust/docs/store/managed-mode.md): the
//! checks a Git group makes against its worktree's requests before it commits, the yield to
//! publications still queued, and the plain outcome of a group whose root has no durability.
//!
//! Every write names its effects by id and claim token (`e.id=t.id AND e.execution_token=t.token`),
//! so an effect whose claim moved changes nothing. The store keeps no persistence protocol
//! setting, so the protocol predicate always holds.

use super::effect_worker::{after, delay_us, has_parked, pg_uuid};
use super::effects::{effect_by_id, write_effect};
use super::write_claim_terms::worktree_of;
use super::{all_requests, extra_is_null, extra_time};
use crate::error::{Result, StoreError};
use crate::fence;
use crate::kv::{KvRead, KvWrite};
use crate::leases::{CLAIM_EFFECT, LeaseToken};
use serde::Deserialize;
use serde_json::{Value, json};

/// The data keys a plain outcome drops (`data-'retry_slugs'-...-'busy_at'`).
const PLAIN_DROPS: [&str; 6] = [
    "retry_slugs",
    "target_failures",
    "failing_target",
    "busy_retries",
    "busy_since",
    "busy_at",
];

/// One claimed effect a write names (`jsonb_to_recordset ... AS t(id bigint,token uuid)`).
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GitClaimRef {
    pub id: String,
    #[serde(default)]
    pub token: Option<String>,
}

/// One read of `gitEffectStore()`, named by `kind`.
#[derive(Debug, Clone, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum GitEffectRead {
    /// `GIT_PUBLICATIONS_PENDING_SQL`: a request on the worktree is queued or running.
    PublicationsPending { worktree_id: String },
    /// `GIT_RECOVERING_PUBLICATIONS_SQL`: `{ publishing }`, `bool_and` over the worktree's
    /// requests that hold a recovery record (null when none does).
    RecoveringPublications { worktree_id: String },
    /// `GIT_WORKTREE_RECOVERING_SQL`: a request on the worktree holds a recovery record.
    WorktreeRecovering { worktree_id: String },
}

/// One write of `gitEffectStore()`, named by `kind`.
#[derive(Debug, Clone, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum GitEffectWrite {
    /// `GIT_YIELD_SQL`: each claimed effect is queued again, `publication_pending`, due after
    /// `delay_ms`.
    YieldToPublications {
        claims: Vec<GitClaimRef>,
        delay_ms: f64,
        /// The caller's host registration (lane L5): the yield releases claims taken under its epoch only.
        #[serde(default)]
        fence: Option<LeaseToken>,
    },
    /// `GIT_PLAIN_OUTCOME_SQL`: each claimed effect with no recovery settles with the outcome:
    /// `failed` `targets_parked` when it parked targets, else `committed`.
    RecordPlainOutcome {
        claims: Vec<GitClaimRef>,
        outcome_json: String,
        /// The caller's host registration (lane L5): the outcome settles claims taken under its epoch only.
        #[serde(default)]
        fence: Option<LeaseToken>,
    },
}

/// The request rows on worktree `w`, lower-case uuid.
fn on_worktree(read: &dyn KvRead, worktree: &str) -> Result<Vec<super::RequestRecord>> {
    let w = pg_uuid(worktree)?;
    Ok(all_requests(read)?
        .into_iter()
        .filter(|r| worktree_of(r).as_deref() == Some(w.as_str()))
        .collect())
}

fn git_effect_rows_in(read: &dyn KvRead, now: i64, what: &GitEffectRead) -> Result<Value> {
    match what {
        GitEffectRead::PublicationsPending { worktree_id } => Ok(json!(
            on_worktree(read, worktree_id)?
                .iter()
                .any(|r| r.state == "queued" || r.state == "running")
        )),
        GitEffectRead::RecoveringPublications { worktree_id } => {
            let recovering: Vec<_> = on_worktree(read, worktree_id)?
                .into_iter()
                .filter(|r| !extra_is_null(r, "recovery"))
                .collect();
            // `bool_and` over no rows is null; one row is always returned.
            let publishing = if recovering.is_empty() {
                Value::Null
            } else {
                json!(recovering.iter().all(|r| {
                    (r.state == "running"
                        && extra_time(r, "claim_expires_at").is_some_and(|t| t > now))
                        || matches!(
                            r.state.as_str(),
                            "committed" | "conflict" | "failed" | "cancelled"
                        )
                }))
            };
            Ok(json!({ "publishing": publishing }))
        }
        GitEffectRead::WorktreeRecovering { worktree_id } => Ok(json!(
            on_worktree(read, worktree_id)?
                .iter()
                .any(|r| !extra_is_null(r, "recovery"))
        )),
    }
}

/// `t(id bigint, token uuid)`: the claim's id and token as Postgres casts them.
fn claim_key(claim: &GitClaimRef) -> Result<(i64, Option<String>)> {
    let id = claim.id.trim().parse::<i64>().map_err(|_| {
        StoreError::invalid(format!(
            "invalid input syntax for type bigint: \"{}\"",
            claim.id
        ))
    })?;
    Ok((id, claim.token.as_deref().map(pg_uuid).transpose()?))
}

/// Before anything is written: every effect the claims name whose claim holds (`matches`) was claimed under `fence`'s
/// lease name and epoch (`CLAIM_EFFECT`). One that was not refuses the whole write. No fence on a plain store, no check; a multi-user store with none refuses a claim a live holder owns.
fn claims_held(
    store: &crate::Store,
    tx: &mut dyn KvWrite,
    fence: Option<&LeaseToken>,
    claims: &[GitClaimRef],
    plain: bool,
) -> Result<()> {
    if fence.is_none() && !store.multiuser() {
        return Ok(());
    }
    for claim in claims {
        let (id, token) = claim_key(claim)?;
        let Some(token) = token else { continue };
        let Some(e) = effect_by_id(&*tx, id)? else {
            continue;
        };
        if e.execution_token.as_deref() != Some(token.as_str()) || (plain && e.recovery.is_some()) {
            continue;
        }
        fence::claim_held(store, tx, CLAIM_EFFECT, &id.to_string(), fence)?;
    }
    Ok(())
}

fn git_effect_write_in(
    store: &crate::Store,
    tx: &mut dyn KvWrite,
    what: &GitEffectWrite,
) -> Result<Value> {
    let now = store.env.now_micros();
    match what {
        GitEffectWrite::YieldToPublications {
            claims,
            delay_ms,
            fence,
        } => {
            fence::begin(store, tx, fence.as_ref(), "git_yield_to_publications")?;
            claims_held(store, tx, fence.as_ref(), claims, false)?;
            let delay_us = delay_us(*delay_ms)?;
            for claim in claims {
                let (id, token) = claim_key(claim)?;
                // `e.execution_token=t.token`: a null token matches no row.
                let Some(token) = token else { continue };
                let Some(mut e) = effect_by_id(&*tx, id)? else {
                    continue;
                };
                if e.execution_token.as_deref() != Some(token.as_str()) {
                    continue;
                }
                e.state = "queued".into();
                e.execution_token = None;
                e.claim_expires_at_us = None;
                e.claim_owner = None;
                e.error_code = Some("publication_pending".into());
                e.next_attempt_at_us = after(now, delay_us)?;
                e.updated_at_us = now;
                write_effect(tx, &e)?;
                fence::claim_ended(store, tx, CLAIM_EFFECT, &e.id.to_string(), fence.as_ref())?;
            }
            Ok(Value::Null)
        }
        GitEffectWrite::RecordPlainOutcome {
            claims,
            outcome_json,
            fence,
        } => {
            fence::begin(store, tx, fence.as_ref(), "git_record_plain_outcome")?;
            claims_held(store, tx, fence.as_ref(), claims, true)?;
            let outcome: Value = serde_json::from_str(outcome_json).map_err(|e| {
                StoreError::invalid(format!("invalid input syntax for type json: {e}"))
            })?;
            for claim in claims {
                let (id, token) = claim_key(claim)?;
                let Some(token) = token else { continue };
                let Some(mut e) = effect_by_id(&*tx, id)? else {
                    continue;
                };
                if e.execution_token.as_deref() != Some(token.as_str()) || e.recovery.is_some() {
                    continue;
                }
                // `jsonb_array_length(COALESCE(data->'parked','[]'))>0`: a `parked` that is no array refuses
                // the whole batch, as it does there, instead of reading as empty.
                let parked = has_parked(&e.data)?;
                e.state = if parked { "failed" } else { "committed" }.into();
                e.error_code = parked.then(|| "targets_parked".to_string());
                if let Value::Object(map) = &mut e.data {
                    for key in PLAIN_DROPS {
                        map.remove(key);
                    }
                }
                e.execution_token = None;
                e.claim_expires_at_us = None;
                e.claim_owner = None;
                e.outcome = Some(outcome.clone());
                e.updated_at_us = now;
                write_effect(tx, &e)?;
                fence::claim_ended(store, tx, CLAIM_EFFECT, &e.id.to_string(), fence.as_ref())?;
            }
            Ok(Value::Null)
        }
    }
}

impl crate::Store {
    /// One `gitEffectStore()` read (`GitEffectRead`) as JSON.
    pub fn git_effect_rows(&self, what: &GitEffectRead) -> Result<Value> {
        let now = self.env.now_micros();
        git_effect_rows_in(&*self.read()?, now, what)
    }

    /// One `gitEffectStore()` write (`GitEffectWrite`); its result as JSON.
    pub fn git_effect_write(&self, what: &GitEffectWrite) -> Result<Value> {
        self.write(|tx| git_effect_write_in(self, tx, what))
    }
}

#[cfg(test)]
mod tests {
    use super::{GitClaimRef, GitEffectWrite};
    use crate::Store;
    use crate::persistence::effects::{EffectRecord, effect_by_id, effect_entries_for_test};
    use crate::test_support::store;
    use serde_json::{Value, json};

    const TOKEN: &str = "c0000000-0000-4000-8000-0000000000c1";

    fn effect(id: i64, data: Value) -> EffectRecord {
        EffectRecord {
            id,
            request_id: format!("b0000000-0000-4000-8000-00000000000{id}"),
            kind: "publish".into(),
            revision: None,
            data,
            state: "running".into(),
            execution_token: Some(TOKEN.into()),
            updated_at_us: 1,
            source_id: Some("default".into()),
            source_incarnation: None,
            worktree_id: None,
            claim_expires_at_us: Some(99),
            next_attempt_at_us: 0,
            attempts: 1,
            error_code: None,
            outcome: None,
            recovery: None,
            recovery_bytes: 0,
            claim_owner: None,
        }
    }

    fn seed(s: &Store, effects: &[EffectRecord]) {
        s.write(|tx| {
            for (k, v) in effect_entries_for_test(effects) {
                tx.put(&k, &v)?;
            }
            Ok(())
        })
        .unwrap();
    }

    fn claims(ids: &[i64]) -> Vec<GitClaimRef> {
        ids.iter()
            .map(|id| GitClaimRef {
                id: id.to_string(),
                token: Some(TOKEN.into()),
            })
            .collect()
    }

    fn stored(s: &Store, id: i64) -> EffectRecord {
        effect_by_id(&*s.read().unwrap(), id).unwrap().unwrap()
    }

    #[test]
    fn a_parked_value_that_is_no_array_refuses_the_batch_instead_of_settling_it_committed() {
        for bad in [json!("x"), json!({ "a": 1 }), json!(7), json!(null)] {
            let s = store();
            seed(
                &s,
                &[
                    effect(1, json!({ "parked": bad, "keep": 1 })),
                    effect(2, json!({ "parked": [] })),
                ],
            );
            let err = s
                .git_effect_write(&GitEffectWrite::RecordPlainOutcome {
                    claims: claims(&[2, 1]),
                    outcome_json: "{}".into(),
                    fence: None,
                })
                .unwrap_err();
            assert!(
                err.message.contains("cannot get array length"),
                "{bad}: {err}"
            );
            for id in [1, 2] {
                let e = stored(&s, id);
                assert_eq!(
                    (e.state.as_str(), e.execution_token.as_deref()),
                    ("running", Some(TOKEN)),
                    "{bad}"
                );
            }
        }
        // A parked list still settles as failed, and no list as committed.
        let s = store();
        seed(
            &s,
            &[effect(1, json!({ "parked": ["t"] })), effect(2, json!({}))],
        );
        s.git_effect_write(&GitEffectWrite::RecordPlainOutcome {
            claims: claims(&[1, 2]),
            outcome_json: "{}".into(),
            fence: None,
        })
        .unwrap();
        assert_eq!(stored(&s, 1).state, "failed");
        assert_eq!(stored(&s, 2).state, "committed");
    }

    #[test]
    fn a_yield_delay_no_timestamp_can_hold_refuses_before_any_effect_changes() {
        for delay_ms in [1e30, -1e30, 9.3e15, f64::MAX] {
            let s = store();
            seed(&s, &[effect(1, json!({})), effect(2, json!({}))]);
            let err = s
                .git_effect_write(&GitEffectWrite::YieldToPublications {
                    claims: claims(&[1, 2]),
                    delay_ms,
                    fence: None,
                })
                .unwrap_err();
            assert!(err.message.contains("out of range"), "{delay_ms}: {err}");
            for id in [1, 2] {
                assert_eq!(stored(&s, id).state, "running", "{delay_ms}");
            }
        }
        let s = store();
        seed(&s, &[effect(1, json!({}))]);
        s.git_effect_write(&GitEffectWrite::YieldToPublications {
            claims: claims(&[1]),
            delay_ms: 5_000.0,
            fence: None,
        })
        .unwrap();
        assert_eq!(stored(&s, 1).state, "queued");
    }
}
