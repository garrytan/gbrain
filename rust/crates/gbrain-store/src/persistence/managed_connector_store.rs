//! The managed connector sync's statements (`runSyncStatement`, `src/core/engine-sql/managed-connector-statements.ts`;
//! row 70): the source row and lease reads a connector sync starts with, the page-purge probe, the managed-connector
//! checkpoint and retry-pointer rows of the run's keys, the pending ledger's request read, the connector state row and its
//! lease-guarded upsert, and the strict-source probe of git-door.ts.
//!
//! Each name answers what its Postgres text answers, from the records the store keeps. `read` and `write` return `None` for
//! a name that is not one of these, and the caller falls through to managed_sync_run_store.rs and managed_sync_store.rs. The
//! row locks of the SQL (`FOR SHARE`) are stated guarantees, as in managed_sync_store.rs: an explicit transaction is
//! Serialized, and under optimistic transactions the rows read are in the transaction's read set, so a racing change
//! aborts the commit with `write_conflict`.
//!
//! The lease (`connector_lease`, `connector_state_put`) is the cycle lock record: live (`ttl_expires_at > now`), with the
//! run's acquisition token and the run's fence text (`extract(epoch from acquired_at)::text`, `jobs::live_lock_lease`, the
//! same formatter `acquire_cycle_lock` hands the handle). `connector_state_put` checks it and writes in one write
//! transaction, so a takeover cannot land between the check and the write.
//!
//! A request id that is not a UUID is refused `invalid` here where Postgres raises 22P02; the pending ledger holds only
//! the UUIDs the sync wrote, so the sync never sends one.

use std::collections::HashSet;

use serde_json::{Value, json};

use super::managed_sync_store::{
    first_text, jsonb_param, op_row, op_rows, opt_text, put_row, rows, text, texts,
};
use super::{RequestRecord, all_requests, json_text, uuid_param};
use crate::env::Env;
use crate::error::Result;
use crate::kv::{KvRead, KvWrite};
use crate::sources::read_source;

/// Whether cycle lock `id` is live with `token` and `fence` (the SQL's `acquisition_token=$::uuid AND
/// extract(epoch from acquired_at)::text=$ AND ttl_expires_at>now()`).
fn lease_held(
    read: &dyn KvRead,
    env: &dyn Env,
    id: &str,
    token: &str,
    fence: &str,
) -> Result<bool> {
    let token = uuid_param(token, "acquisition_token")?;
    Ok(crate::jobs::live_lock_lease(read, id, env.now_micros())?
        .is_some_and(|(held, held_fence)| held.eq_ignore_ascii_case(&token) && held_fence == fence))
}

/// One read statement of the managed connector sync, or `None` for a name this module does not answer.
pub(super) fn read(
    read: &dyn KvRead,
    env: &dyn Env,
    name: &str,
    p: &[Value],
) -> Result<Option<Value>> {
    Ok(Some(match name {
        "connector_source_row" => match read_source(read, &text(p, 0)?)? {
            Some(s) => rows(vec![json!({
                "incarnation": s.incarnation, "archived": s.archived, "local_path": s.local_path,
                "config": Value::Object(s.config.clone()),
            })]),
            None => rows(vec![]),
        },
        "connector_lease" => {
            let id = text(p, 0)?;
            if lease_held(read, env, &id, &text(p, 1)?, &text(p, 2)?)? {
                rows(vec![json!({ "id": id })])
            } else {
                rows(vec![])
            }
        }
        "source_has_page_purges" => {
            if crate::facts::has_page_purges(read, &text(p, 0)?)? {
                rows(vec![json!({ "?column?": 1 })])
            } else {
                rows(vec![])
            }
        }
        "connector_checkpoints" => {
            let keys: HashSet<String> = texts(p, 0)?.into_iter().collect();
            rows(
                op_rows(read, "managed-connector")?
                    .into_iter()
                    .filter(|(fingerprint, _)| keys.contains(fingerprint))
                    .map(|(fingerprint, row)| {
                        json!({
                            "fingerprint": fingerprint,
                            "completed_keys": row.completed_keys,
                            "at": row.updated_at_us as f64 / 1_000_000.0,
                        })
                    })
                    .collect(),
            )
        }
        "connector_retry_pointers" => {
            let keys: HashSet<String> = texts(p, 0)?.into_iter().collect();
            let (principal_id, principal_kind) = (text(p, 1)?, text(p, 2)?);
            rows(
                op_rows(read, "managed-connector-retry")?
                    .into_iter()
                    .filter(|(_, row)| {
                        first_text(row, "checkpointKey").is_some_and(|k| keys.contains(&k))
                            && first_text(row, "principalId").as_deref()
                                == Some(principal_id.as_str())
                            && first_text(row, "principalKind").as_deref()
                                == Some(principal_kind.as_str())
                    })
                    .map(|(_, row)| json!({ "completed_keys": row.completed_keys }))
                    .collect(),
            )
        }
        "request_by_request_source" => {
            let request_id = uuid_param(&text(p, 0)?, "request_id")?;
            let source = text(p, 1)?;
            let incarnation = uuid_param(&text(p, 2)?, "source_incarnation")?;
            rows(
                all_requests(read)?
                    .iter()
                    .filter(|r| {
                        r.request_id.eq_ignore_ascii_case(&request_id)
                            && r.source_id == source
                            && r.source_incarnation.eq_ignore_ascii_case(&incarnation)
                    })
                    .map(RequestRecord::to_row)
                    .collect(),
            )
        }
        "connector_state_row" => match op_row(read, &text(p, 0)?, &text(p, 1)?)? {
            Some(row) => rows(vec![json!({ "completed_keys": row.completed_keys })]),
            None => rows(vec![]),
        },
        "source_canonical_git" | "source_canonical_git_shared" => {
            match read_source(read, &text(p, 0)?)? {
                Some(s) => rows(vec![json!({
                    "strict": json_text(s.config.get("canonical")).as_deref() == Some("git"),
                })]),
                None => rows(vec![]),
            }
        }
        _ => return Ok(None),
    }))
}

/// One write statement of the managed connector sync (its `RETURNING` rows), or `None` for a name this module does not
/// answer.
pub(super) fn write(
    tx: &mut dyn KvWrite,
    env: &dyn Env,
    name: &str,
    p: &[Value],
) -> Result<Option<Value>> {
    Ok(Some(match name {
        "connector_state_put" => {
            let (op, fingerprint) = (text(p, 0)?, text(p, 1)?);
            let state = jsonb_param(p, 2)?;
            let allowed = match opt_text(p, 3)? {
                None => true,
                // A null token or fence matches no lock row, as `acquisition_token=NULL` matches none.
                Some(id) => match (opt_text(p, 4)?, opt_text(p, 5)?) {
                    (Some(token), Some(fence)) => lease_held(&*tx, env, &id, &token, &fence)?,
                    _ => false,
                },
            };
            if allowed {
                put_row(tx, env, &op, &fingerprint, state)?;
                rows(vec![json!({ "op": op })])
            } else {
                rows(vec![])
            }
        }
        _ => return Ok(None),
    }))
}
