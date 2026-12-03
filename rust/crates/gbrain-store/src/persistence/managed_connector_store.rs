//! The managed connector sync's statements (`runSyncStatement`, `src/core/engine-sql/managed-connector-statements.ts`;
//! row 74): the source row and lease reads a connector sync starts with, the page-purge probe, the managed-connector
//! checkpoint and retry-pointer rows of the run's keys, the pending ledger's request read, the connector state row and its
//! lease-guarded upsert, and the strict-source probe of git-door.ts. Slice 2 adds the sweep's reads: the retry blocker, the
//! retained publication, the outstanding receipts by row id, the withdrawal mirror probe and the releasable held receipts
//! (in-crate tests: managed_connector_store_tests.rs). Slice 3 adds the publication's reads: the managed-connector cursor
//! held for the checkpoint save (`FOR UPDATE`, a stated guarantee as below) and the committed page receipts it depends on.
//! Slice 4 adds the connector item holds' statements (src/core/connectors/item-holds-store.ts): the host that owns the
//! source's worktree, a held item's failed receipt, and the hold retry request's upsert, key removal and empty-row drop.
//! Slice 5 adds the retry approval's shared hold on the bound worktree row (connector-sync.ts).
//!
//! Each name answers what its Postgres text answers, from the records the store keeps. `read` and `write` return `None` for
//! a name that is not one of these, and the caller falls through to managed_sync_run_store.rs and managed_sync_store.rs. The
//! row locks of the SQL (`FOR SHARE`, `FOR UPDATE`) are stated guarantees, as in managed_sync_store.rs: an explicit transaction is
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

use std::collections::{BTreeSet, HashSet};

use serde_json::{Value, json};

use super::effects::all_effects;
use super::managed_sync_store::{
    first, first_text, jsonb_param, op_row, op_rows, opt_text, put_row, rows, text, texts,
};
use super::op_checkpoint::delete_op_checkpoint_in;
use super::worktrees::{SourceBindingRecord, read_worktree_record, source_binding_key};
use super::write_claim_terms::worktree_of;
use super::{RequestRecord, all_requests, json_text, uuid_param};
use crate::cli_reads::entities::arrow_text;
use crate::cli_reads::export::jsonb_timestamptz;
use crate::env::Env;
use crate::error::Result;
use crate::get_json;
use crate::kv::{KvRead, KvWrite};
use crate::pages::{PageRecord, all_pages, read_page};
use crate::sources::read_source;

/// `jsonb_array_elements_text`: the elements of a jsonb array as text (a string as itself, any other value as its JSON
/// text); no elements for null. Postgres raises 22023 on any other value; so does this.
fn element_texts(v: &Value) -> Result<Vec<String>> {
    match v {
        Value::Null => Ok(vec![]),
        Value::Array(items) => Ok(items
            .iter()
            .map(|e| match e {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            })
            .collect()),
        _ => Err(crate::error::StoreError::invalid(
            "cannot extract elements from a scalar or an object",
        )),
    }
}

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

/// `$n::uuid` for a parameter that may be null (a null matches no row).
fn opt_uuid(p: &[Value], i: usize, what: &str) -> Result<Option<String>> {
    opt_text(p, i)?.map(|t| uuid_param(&t, what)).transpose()
}

/// `$n::uuid[]`: every element must be a UUID, as the cast requires.
fn uuids(p: &[Value], i: usize, what: &str) -> Result<Vec<String>> {
    texts(p, i)?.iter().map(|t| uuid_param(t, what)).collect()
}

fn has_uuid(list: &[String], id: &str) -> bool {
    list.iter().any(|u| u.eq_ignore_ascii_case(id))
}

/// `recovery IS NOT NULL` of a request row.
fn request_retained(r: &RequestRecord) -> bool {
    !r.extra.get("recovery").is_none_or(Value::is_null)
}

/// `data ? 'targets'`: an object key, or a string element of an array, or the string itself.
fn jsonb_has_key(data: &Value, key: &str) -> bool {
    match data {
        Value::Object(o) => o.contains_key(key),
        Value::Array(items) => items.iter().any(|v| v.as_str() == Some(key)),
        Value::String(s) => s == key,
        _ => false,
    }
}

/// `data->'targets' @> jsonb_build_array(jsonb_build_object('slug', slug))`: an array with an object element whose
/// `slug` is that text.
fn targets_slug(data: &Value, slug: &str) -> bool {
    data.get("targets")
        .and_then(Value::as_array)
        .is_some_and(|targets| {
            targets
                .iter()
                .any(|t| t.get("slug").and_then(Value::as_str) == Some(slug))
        })
}

/// Request rows ordered by `sequence`, as `ORDER BY sequence` returns them.
fn by_sequence(mut found: Vec<RequestRecord>) -> Vec<RequestRecord> {
    found.sort_by_key(|r| r.sequence);
    found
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
                "config": Value::Object((*s.config).clone()),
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
        // ---- slice 2: the sweep and its admissions
        "connector_retry_blocker" => {
            let source = text(p, 0)?;
            let worktree = opt_uuid(p, 1, "worktree_id")?;
            let ours = |s: Option<&str>, w: Option<String>| {
                s == Some(source.as_str())
                    || worktree
                        .as_ref()
                        .is_some_and(|wt| w.is_some_and(|w| w.eq_ignore_ascii_case(wt)))
            };
            let effect_requests: HashSet<String> = all_effects(read)?
                .into_iter()
                .filter(|e| {
                    e.recovery.as_ref().is_some_and(|v| !v.is_null())
                        && ours(e.source_id.as_deref(), e.worktree_id.clone())
                })
                .map(|e| e.request_id.to_lowercase())
                .collect();
            let found = by_sequence(
                all_requests(read)?
                    .into_iter()
                    .filter(|r| {
                        (ours(Some(r.source_id.as_str()), worktree_of(r))
                            && (super::OUTSTANDING_STATES.contains(&r.state.as_str())
                                || request_retained(r)))
                            || effect_requests.contains(&r.id.to_lowercase())
                    })
                    .collect(),
            );
            rows(
                found
                    .first()
                    .map(RequestRecord::to_row)
                    .into_iter()
                    .collect(),
            )
        }
        "retained_publication" => {
            let worktree = uuid_param(&text(p, 0)?, "worktree_id")?;
            let own = uuids(p, 1, "id")?;
            let found = by_sequence(
                all_requests(read)?
                    .into_iter()
                    .filter(|r| {
                        worktree_of(r).is_some_and(|w| w.eq_ignore_ascii_case(&worktree))
                            && request_retained(r)
                            && !(has_uuid(&own, &r.id) && r.state == "running")
                    })
                    .collect(),
            );
            rows(
                found
                    .first()
                    .map(RequestRecord::to_row)
                    .into_iter()
                    .collect(),
            )
        }
        "requests_by_ids" => {
            let ids = uuids(p, 0, "id")?;
            rows(
                by_sequence(
                    all_requests(read)?
                        .into_iter()
                        .filter(|r| has_uuid(&ids, &r.id))
                        .collect(),
                )
                .iter()
                .map(RequestRecord::to_row)
                .collect(),
            )
        }
        "withdrawal_mirror_pending" => {
            let worktree = uuid_param(&text(p, 0)?, "worktree_id")?;
            let slug = text(p, 1)?;
            let found = all_effects(read)?.into_iter().any(|e| {
                e.worktree_id
                    .as_deref()
                    .is_some_and(|w| w.eq_ignore_ascii_case(&worktree))
                    && e.kind == "withdrawal-mirror"
                    && (e.state == "queued" || e.state == "running")
                    && (!jsonb_has_key(&e.data, "targets") || targets_slug(&e.data, &slug))
            });
            if found {
                rows(vec![json!({ "?column?": 1 })])
            } else {
                rows(vec![])
            }
        }
        "releasable_held_requests" => {
            let ids = uuids(p, 0, "request_id")?;
            let source = text(p, 1)?;
            rows(
                all_requests(read)?
                    .into_iter()
                    .filter(|r| {
                        has_uuid(&ids, &r.request_id)
                            && r.source_id == source
                            && ["failed", "conflict", "cancelled"].contains(&r.state.as_str())
                            && !request_retained(r)
                    })
                    .map(|r| json!({ "request_id": r.request_id.to_lowercase() }))
                    .collect(),
            )
        }
        "connector_checkpoint_locked" => match op_row(read, "managed-connector", &text(p, 0)?)? {
            Some(row) => rows(vec![json!({ "completed_keys": row.completed_keys })]),
            None => rows(vec![]),
        },
        "committed_receipts" => {
            let ids = uuids(p, 0, "id")?;
            let source = text(p, 1)?;
            let incarnation = uuid_param(&text(p, 2)?, "source_incarnation")?;
            rows(
                all_requests(read)?
                    .into_iter()
                    .filter(|r| {
                        has_uuid(&ids, &r.id)
                            && r.source_id == source
                            && r.source_incarnation.eq_ignore_ascii_case(&incarnation)
                            && r.state == "committed"
                    })
                    .map(|r| json!({ "id": r.id.to_lowercase() }))
                    .collect(),
            )
        }
        // Slice 5: the retry approval holds the bound worktree row shared (worktree_lock is the exclusive form; both
        // are stated guarantees, as above).
        "worktree_shared" => {
            let id = uuid_param(&text(p, 0)?, "worktreeId")?;
            rows(
                read_worktree_record(read, &id)?
                    .map(|_| json!({ "id": id }))
                    .into_iter()
                    .collect(),
            )
        }
        "source_owner_host" => {
            let source = text(p, 0)?;
            let binding = if source.contains('\0') {
                None
            } else {
                get_json::<SourceBindingRecord>(read, &source_binding_key(&source))?
            };
            match binding {
                Some(b) => match read_worktree_record(read, &b.worktree_id)? {
                    Some(w) => rows(vec![
                        json!({ "owner": w.owner_host_id.map(|h| h.to_lowercase()) }),
                    ]),
                    None => rows(vec![]),
                },
                None => rows(vec![]),
            }
        }
        "held_failed_receipt" => {
            let request_id = uuid_param(&text(p, 0)?, "request_id")?;
            let source = text(p, 1)?;
            rows(
                all_requests(read)?
                    .into_iter()
                    .filter(|r| {
                        r.request_id.eq_ignore_ascii_case(&request_id)
                            && r.source_id == source
                            && (r.state == "failed" || r.state == "conflict")
                            && !request_retained(r)
                    })
                    .map(|r| {
                        json!({
                            "request_id": r.request_id.to_lowercase(),
                            "source_id": r.source_id,
                            "principal_id": r.principal_id,
                            "principal_kind": r.principal_kind,
                            "intent": crate::jsonb::order(r.intent),
                        })
                    })
                    .collect(),
            )
        }
        // Row 74a, the API connector kinds: the source row with its incarnation as text (`incarnation::text`; the store
        // keeps it as text already).
        "connector_source_text_row" => match read_source(read, &text(p, 0)?)? {
            Some(s) => rows(vec![json!({
                "incarnation": s.incarnation, "local_path": s.local_path, "config": Value::Object(s.config.clone().into_inner()),
            })]),
            None => rows(vec![]),
        },
        // `count(*)::int` of the live page at (source, slug): the store keeps one page per (source, slug).
        "live_page_count" => {
            let live = read_page(read, &text(p, 0)?, &text(p, 1)?)?
                .is_some_and(|pg| pg.deleted_at_us.is_none());
            rows(vec![json!({ "n": i64::from(live) })])
        }
        // The distinct `frontmatter->>'date'` of the source's live pages of a Slack channel that are not private,
        // `ORDER BY 1`. Postgres orders by the database collation; the store keeps byte order (the C collation), the
        // same for the `YYYY-MM-DD` days the caller keeps.
        "slack_public_channel_days" => {
            let (source, channel) = (text(p, 0)?, text(p, 1)?);
            let field = |pg: &PageRecord, key: &str| pg.frontmatter.get(key).and_then(arrow_text);
            let days: BTreeSet<String> = all_pages(read)?
                .into_iter()
                .filter(|pg| pg.source_id == source && pg.deleted_at_us.is_none())
                .filter(|pg| field(pg, "slack_channel_id").as_deref() == Some(channel.as_str()))
                .filter(|pg| field(pg, "visibility").as_deref() != Some("private"))
                .filter_map(|pg| field(&pg, "date"))
                .collect();
            rows(days.into_iter().map(|day| json!({ "day": day })).collect())
        }
        // The members the source is bound to (`access_member_sources`). The store keeps no member-source bindings
        // (the same answer as `read_shared.rs` `owners` and `handover_reads.rs`), so the list is empty and the
        // speaker-owner stamp falls through to the owner member.
        "source_bound_members" => {
            text(p, 0)?;
            rows(vec![])
        }
        // Row 74a, the Google kind (managed_connector_google.rs).
        _ => return super::managed_connector_google::read(read, env, name, p),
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
        "hold_retry_request" => {
            let (op, fingerprint, source) = (text(p, 0)?, text(p, 1)?, text(p, 2)?);
            let asked = jsonb_param(p, 3)?;
            let keys = match op_row(&*tx, &op, &fingerprint)? {
                // A new request keeps the keys as sent.
                None => asked,
                // A repeated one keeps the distinct union of the stored and the new keys, sorted, as `jsonb_agg(DISTINCT k)`.
                Some(row) => {
                    let stored = first(&row)
                        .and_then(|head| head.get("keys"))
                        .cloned()
                        .unwrap_or(Value::Null);
                    let mut all: Vec<String> = element_texts(&stored)?;
                    all.extend(element_texts(&asked)?);
                    all.sort();
                    all.dedup();
                    Value::Array(all.into_iter().map(Value::String).collect())
                }
            };
            let requested_at = jsonb_timestamptz(env.now_micros());
            put_row(
                tx,
                env,
                &op,
                &fingerprint,
                json!([{ "version": 1, "source_id": source, "keys": keys, "requested_at": requested_at }]),
            )?;
            rows(vec![])
        }
        "hold_retry_clear" => {
            let (op, fingerprint, attempted) = (text(p, 0)?, text(p, 1)?, texts(p, 2)?);
            if let Some(row) = op_row(&*tx, &op, &fingerprint)? {
                let mut completed = row.completed_keys.clone();
                if let Some(Value::Object(head)) =
                    completed.as_array_mut().and_then(|a| a.first_mut())
                {
                    let stored = head.get("keys").cloned().unwrap_or(Value::Null);
                    let kept: Vec<Value> = element_texts(&stored)?
                        .into_iter()
                        .filter(|k| !attempted.contains(k))
                        .map(Value::String)
                        .collect();
                    head.insert("keys".into(), Value::Array(kept));
                }
                put_row(tx, env, &op, &fingerprint, completed)?;
            }
            rows(vec![])
        }
        "hold_retry_drop_empty" => {
            let (op, fingerprint) = (text(p, 0)?, text(p, 1)?);
            if let Some(row) = op_row(&*tx, &op, &fingerprint)?
                && first(&row)
                    .and_then(|head| head.get("keys"))
                    .and_then(Value::as_array)
                    .is_some_and(Vec::is_empty)
            {
                delete_op_checkpoint_in(tx, &op, &fingerprint)?;
            }
            rows(vec![])
        }
        _ => return super::managed_connector_google::write(tx, env, name, p),
    }))
}
