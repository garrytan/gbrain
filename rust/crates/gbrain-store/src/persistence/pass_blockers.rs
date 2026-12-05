//! The doctor's open-pass blocker reads (`listOpenPassCheckpointBlockers` and `listWorktreeBlockerRequests`,
//! `src/core/engine-sql/doctor-terminal.ts`; rust/docs/store/cli-reads-doctor-terminal.md, "Open-pass blockers"): the
//! sources whose open managed-sync pass has its checkpoint request pending, and the requests that checkpoint's
//! validation refuses on.
//!
//! Both are evaluated over the same records the checkpoint validation reads (`checkpoint_validation.rs`): a request
//! that names a worktree keeps it in `extra`, a source's binding is its `persistence_source_bindings` row and the pass
//! is its `op_checkpoints` row. A brain with no binding, no pass row or no request on a worktree answers no row, as
//! Postgres answers a database nothing has written to.
//!
//! Order. Postgres answers the pass read in the order the planner joins; here the rows follow source id (bytewise),
//! then the checkpoint request's sequence. The worktree read is `DISTINCT ON (request_id)`, so its rows follow
//! request id (bytewise), a request that is both a recovery holder and pending coming out as the recovery row.

use super::checkpoint_validation::{has_recovery, is_open, on_worktree};
use super::effect_scans::host_uuid;
use super::op_checkpoint::op_checkpoint_completed_keys;
use super::worktree_rows::read_source_binding;
use super::{all_requests, json_text};
use crate::Store;
use crate::error::Result;
use crate::journal::RequestRecord;
use crate::kv::KvRead;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;

/// How many rows of each probe the worktree read takes.
const LIMIT: usize = 20;

/// `OpenPassBlockersSpec`: the pass row's op (`$1`) and the sources to look at (`$2`, null for all).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct OpenPassBlockersSpec {
    pub pass_op: String,
    pub source_ids: Option<Vec<String>>,
}

/// `WorktreeBlockersSpec`: the worktree (`$1::uuid`) and the checkpoint request's id (`$2`, text), which is not
/// its own blocker.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct WorktreeBlockersSpec {
    pub worktree_id: String,
    pub checkpoint: String,
}

fn is_checkpoint_kind(r: &RequestRecord) -> bool {
    json_text(r.intent.get("kind")).as_deref() == Some("managed_sync_checkpoint")
}

/// The statement's `intent->>'kind' IN (...)` of the pending probe.
fn is_sync_kind(r: &RequestRecord) -> bool {
    matches!(
        json_text(r.intent.get("kind")).as_deref(),
        Some("managed_sync_import" | "managed_sync_delete" | "managed_sync_checkpoint")
    )
}

fn row(r: &RequestRecord, recovery: bool) -> Value {
    json!({
        "request_id": r.request_id,
        "slug": r.slug,
        "state": r.state,
        "code": r.error_code,
        "recovery": recovery,
    })
}

pub(crate) fn worktree_blocker_requests_in(
    all: &[RequestRecord],
    spec: &WorktreeBlockersSpec,
) -> Result<Vec<Value>> {
    host_uuid(&spec.worktree_id)?;
    let mut sorted: Vec<&RequestRecord> = all.iter().collect();
    sorted.sort_by_key(|r| r.sequence);
    let recovering = sorted
        .iter()
        .copied()
        .filter(|r| on_worktree(r, &spec.worktree_id) && has_recovery(r))
        .take(LIMIT);
    let pending = sorted
        .iter()
        .copied()
        .filter(|r| {
            on_worktree(r, &spec.worktree_id)
                && is_open(r)
                && r.request_id != spec.checkpoint
                && is_sync_kind(r)
        })
        .take(LIMIT);
    // `DISTINCT ON (request_id) ... ORDER BY request_id, recovery DESC`: one row per request, the recovery
    // probe's when both name it.
    let mut by_id: BTreeMap<&str, Value> = BTreeMap::new();
    for r in pending {
        by_id.insert(r.request_id.as_str(), row(r, false));
    }
    for r in recovering {
        by_id.insert(r.request_id.as_str(), row(r, true));
    }
    Ok(by_id.into_values().collect())
}

/// `completed_keys->0->'telemetry'->>'pass_id'` of the pass row of `(op, fingerprint)` when its
/// `telemetry->>'outcome'` is `open`.
fn open_pass_id(read: &dyn KvRead, op: &str, fingerprint: &str) -> Result<Option<String>> {
    let Some(Value::Array(keys)) = op_checkpoint_completed_keys(read, op, fingerprint)? else {
        return Ok(None);
    };
    let Some(telemetry) = keys.first().and_then(|k| k.get("telemetry")) else {
        return Ok(None);
    };
    if json_text(telemetry.get("outcome")).as_deref() != Some("open") {
        return Ok(None);
    }
    Ok(json_text(telemetry.get("pass_id")))
}

impl Store {
    /// `listOpenPassCheckpointBlockers(passOp, sourceIds)`: `{ source_id, worktree_id, checkpoint }` for each
    /// non-archived source whose open pass has its `managed_sync_checkpoint` request pending on the worktree
    /// the source is bound to. One snapshot, so a concurrent commit cannot pair a pass or binding with requests of
    /// another moment.
    pub fn list_open_pass_checkpoint_blockers(
        &self,
        spec: &OpenPassBlockersSpec,
    ) -> Result<Vec<Value>> {
        let read = self.read()?;
        let (sources, all) = (crate::sources::all_sources(&*read)?, all_requests(&*read)?);
        let mut out = Vec::new();
        for source in sources {
            if source.archived
                || spec
                    .source_ids
                    .as_ref()
                    .is_some_and(|ids| !ids.contains(&source.id))
            {
                continue;
            }
            let binding = read_source_binding(&*read, &source.id)?;
            let Some(binding) = binding.filter(|b| {
                b.source_incarnation
                    .eq_ignore_ascii_case(&source.incarnation)
            }) else {
                continue;
            };
            let fingerprint = format!("{}:{}", source.id, source.incarnation.to_lowercase());
            let Some(pass_id) = open_pass_id(&*read, &spec.pass_op, &fingerprint)? else {
                continue;
            };
            let mut pending: Vec<&RequestRecord> = all
                .iter()
                .filter(|r| {
                    on_worktree(r, &binding.worktree_id)
                        && is_open(r)
                        && is_checkpoint_kind(r)
                        && json_text(r.intent.get("passId")).as_deref() == Some(pass_id.as_str())
                })
                .collect();
            pending.sort_by_key(|r| r.sequence);
            for r in pending {
                out.push((
                    source.id.clone(),
                    json!({
                        "source_id": source.id,
                        "worktree_id": binding.worktree_id.to_lowercase(),
                        "checkpoint": r.request_id,
                    }),
                ));
            }
        }
        out.sort_by(|a, b| a.0.as_bytes().cmp(b.0.as_bytes()));
        Ok(out.into_iter().map(|(_, row)| row).collect())
    }

    /// `listWorktreeBlockerRequests(worktreeId, checkpoint)`: up to 20 recovery rows of the worktree and up
    /// to 20 pending sync page or checkpoint requests other than `checkpoint`, one row per request.
    pub fn list_worktree_blocker_requests(
        &self,
        spec: &WorktreeBlockersSpec,
    ) -> Result<Vec<Value>> {
        worktree_blocker_requests_in(&all_requests(&*self.read()?)?, spec)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::journal::write_request;
    use crate::persistence::WriteRequestInsert;
    use crate::persistence::worktree_rows::rows::{put_source_binding, put_worktree};
    use crate::test_support::store;
    use crate::{get_json, keys};
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};

    const WT: &str = "a1000000-0000-4000-8000-000000000001";
    const OTHER_WT: &str = "a1000000-0000-4000-8000-000000000002";
    const PASS_OP: &str = "sync-pass";
    const PASS: &str = "pass-1";

    fn rid(n: u8) -> String {
        format!("b0000000-0000-4000-8000-0000000000{n:02x}")
    }

    fn incarnation(s: &Store) -> String {
        s.read_source_membership("default").unwrap().unwrap()["incarnation"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    /// Admits request `n` on `worktree` with intent `intent`, in state `state`.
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

    fn recover(s: &Store, id: &str) {
        edit(s, id, |r| {
            r.extra.insert("recovery".into(), json!({ "version": 1 }));
        });
    }

    fn bound(s: &Store) {
        s.write(|tx| {
            put_worktree(tx, WT, None, "active")?;
            put_worktree(tx, OTHER_WT, None, "active")?;
            put_source_binding(tx, "default", &incarnation(s), WT, 1)
        })
        .unwrap();
    }

    fn open_pass(s: &Store, outcome: &str) {
        let fingerprint = format!("default:{}", incarnation(s));
        s.write_op_checkpoint_record(
            PASS_OP,
            &fingerprint,
            Some(&json!([{ "telemetry": { "outcome": outcome, "pass_id": PASS } }])),
        )
        .unwrap();
    }

    fn checkpoint(s: &Store, n: u8, state: &str, pass: &str) -> String {
        admit(
            s,
            n,
            WT,
            state,
            json!({ "kind": "managed_sync_checkpoint", "passId": pass }),
        )
    }

    fn blockers(s: &Store, ids: Option<&[&str]>) -> Vec<Value> {
        s.list_open_pass_checkpoint_blockers(&OpenPassBlockersSpec {
            pass_op: PASS_OP.into(),
            source_ids: ids.map(|i| i.iter().map(|s| s.to_string()).collect()),
        })
        .unwrap()
    }

    fn requests(s: &Store, worktree: &str, checkpoint: &str) -> Vec<Value> {
        s.list_worktree_blocker_requests(&WorktreeBlockersSpec {
            worktree_id: worktree.into(),
            checkpoint: checkpoint.into(),
        })
        .unwrap()
    }

    #[test]
    fn a_brain_with_no_binding_pass_or_request_answers_nothing() {
        let s = store();
        assert!(blockers(&s, None).is_empty());
        assert!(requests(&s, WT, &rid(1)).is_empty());
    }

    #[test]
    fn an_open_pass_with_its_checkpoint_pending_names_the_source_worktree_and_checkpoint() {
        let s = store();
        bound(&s);
        open_pass(&s, "open");
        checkpoint(&s, 1, "queued", PASS);
        assert_eq!(
            blockers(&s, None),
            vec![json!({ "source_id": "default", "worktree_id": WT, "checkpoint": rid(1) })]
        );
        assert_eq!(blockers(&s, Some(&["default"])).len(), 1);
        assert!(blockers(&s, Some(&["other"])).is_empty());
    }

    /// A record file that counts the snapshots taken of it.
    struct CountingKv(
        std::sync::Arc<dyn crate::kv::Kv>,
        std::sync::Arc<AtomicUsize>,
    );

    impl crate::kv::Kv for CountingKv {
        fn snapshot(&self) -> Result<Box<dyn crate::kv::KvRead>> {
            self.1.fetch_add(1, SeqCst);
            self.0.snapshot()
        }
        fn versioned_snapshot(&self) -> Result<(Box<dyn crate::kv::KvRead + Send>, u64)> {
            self.0.versioned_snapshot()
        }
        fn begin_write(&self) -> Result<Box<dyn crate::kv::KvWrite>> {
            self.0.begin_write()
        }
        fn version(&self) -> Result<u64> {
            self.0.version()
        }
    }

    #[test]
    fn the_open_pass_blockers_are_read_from_one_snapshot() {
        let snapshots = std::sync::Arc::new(AtomicUsize::new(0));
        let kv = CountingKv(crate::test_support::mem_kv(), snapshots.clone());
        let s = Store::open_kv(
            std::sync::Arc::new(kv),
            std::sync::Arc::new(crate::SystemEnv),
            crate::OpenOptions::default(),
        )
        .unwrap();
        bound(&s);
        open_pass(&s, "open");
        checkpoint(&s, 1, "queued", PASS);
        snapshots.store(0, SeqCst);
        assert_eq!(blockers(&s, None).len(), 1);
        assert_eq!(
            snapshots.load(SeqCst),
            1,
            "a commit between two snapshots could hide a blocker or show a stale one"
        );
    }

    #[test]
    fn a_pass_that_is_not_open_or_has_no_pending_checkpoint_of_its_id_names_nothing() {
        let s = store();
        bound(&s);
        checkpoint(&s, 1, "queued", PASS);
        // No pass row.
        assert!(blockers(&s, None).is_empty());
        // A closed pass.
        open_pass(&s, "complete");
        assert!(blockers(&s, None).is_empty());
        open_pass(&s, "open");
        assert_eq!(blockers(&s, None).len(), 1);
        // Another pass's checkpoint does not count, nor one that committed, nor another worktree's.
        let s = store();
        bound(&s);
        open_pass(&s, "open");
        checkpoint(&s, 1, "queued", "pass-2");
        checkpoint(&s, 2, "committed", PASS);
        admit(
            &s,
            3,
            OTHER_WT,
            "queued",
            json!({ "kind": "managed_sync_checkpoint", "passId": PASS }),
        );
        admit(
            &s,
            4,
            WT,
            "queued",
            json!({ "kind": "managed_sync_import", "passId": PASS }),
        );
        assert!(blockers(&s, None).is_empty());
    }

    #[test]
    fn a_pass_of_another_incarnation_or_an_unbound_or_archived_source_names_nothing() {
        let s = store();
        s.write(|tx| put_worktree(tx, WT, None, "active")).unwrap();
        open_pass(&s, "open");
        checkpoint(&s, 1, "queued", PASS);
        // Unbound.
        assert!(blockers(&s, None).is_empty());
        // Bound at another incarnation.
        s.write(|tx| {
            put_worktree(tx, WT, None, "active")?;
            put_source_binding(tx, "default", "00000000-0000-4000-8000-000000000000", WT, 1)
        })
        .unwrap();
        assert!(blockers(&s, None).is_empty());
        // Bound at the incarnation written in capitals: a uuid compares without case.
        s.write(|tx| put_source_binding(tx, "default", &incarnation(&s).to_uppercase(), WT, 1))
            .unwrap();
        assert_eq!(blockers(&s, None).len(), 1);
        // Archived.
        s.set_source_archived("default", true).unwrap();
        assert!(blockers(&s, None).is_empty());
        s.set_source_archived("default", false).unwrap();
        assert_eq!(blockers(&s, None).len(), 1);
    }

    #[test]
    fn a_worktree_lists_its_recovery_rows_and_pending_sync_requests_one_row_each() {
        let s = store();
        bound(&s);
        let page =
            |n: u8, kind: &str, state: &str| admit(&s, n, WT, state, json!({ "kind": kind }));
        page(1, "managed_sync_import", "queued");
        page(2, "managed_sync_delete", "running");
        page(3, "managed_sync_checkpoint", "recovering");
        // The checkpoint itself, a settled request, another kind and another worktree are not blockers.
        page(4, "managed_sync_checkpoint", "queued");
        page(5, "managed_sync_import", "committed");
        page(6, "connector_v2_import", "queued");
        admit(
            &s,
            7,
            OTHER_WT,
            "queued",
            json!({ "kind": "managed_sync_import" }),
        );
        // A recovery row blocks whatever its state or kind, and is one row with its pending self.
        let settled = page(8, "connector_v2_import", "committed");
        recover(&s, &settled);
        let pending = page(9, "managed_sync_import", "queued");
        recover(&s, &pending);
        let rows = requests(&s, WT, &rid(4));
        let got: Vec<(String, bool)> = rows
            .iter()
            .map(|r| {
                (
                    r["request_id"].as_str().unwrap().to_owned(),
                    r["recovery"].as_bool().unwrap(),
                )
            })
            .collect();
        assert_eq!(
            got,
            vec![
                (rid(1), false),
                (rid(2), false),
                (rid(3), false),
                (rid(8), true),
                (rid(9), true),
            ]
        );
        assert_eq!(
            rows[0],
            json!({ "request_id": rid(1), "slug": "notes/1", "state": "queued", "code": null, "recovery": false })
        );
    }

    #[test]
    fn the_checkpoint_argument_compares_as_text_and_a_worktree_that_is_not_a_uuid_is_refused() {
        let s = store();
        bound(&s);
        admit(
            &s,
            1,
            WT,
            "queued",
            json!({ "kind": "managed_sync_checkpoint" }),
        );
        // `r.request_id::text <> $2`: another spelling of the id is another text.
        assert_eq!(requests(&s, WT, &rid(1).to_uppercase()).len(), 1);
        assert!(requests(&s, WT, &rid(1)).is_empty());
        let refused = s
            .list_worktree_blocker_requests(&WorktreeBlockersSpec {
                worktree_id: "nope".into(),
                checkpoint: rid(1),
            })
            .unwrap_err();
        assert!(
            refused
                .to_string()
                .contains("invalid input syntax for type uuid")
        );
    }

    #[test]
    fn each_probe_takes_at_most_twenty_requests_in_sequence_order() {
        let s = store();
        bound(&s);
        for n in 1..=25u8 {
            let id = admit(
                &s,
                n,
                WT,
                "queued",
                json!({ "kind": "managed_sync_import" }),
            );
            if n > 22 {
                recover(&s, &id);
            }
        }
        let rows = requests(&s, WT, &rid(200));
        // The twenty lowest pending requests, and the recovery rows (23..=25) of the other probe, which
        // are among them already: 20 distinct rows plus the three recovery rows past the pending limit.
        let ids: Vec<&str> = rows
            .iter()
            .map(|r| r["request_id"].as_str().unwrap())
            .collect();
        assert_eq!(ids.len(), 23);
        assert!(!ids.contains(&rid(21).as_str()));
        assert!(ids.contains(&rid(20).as_str()) && ids.contains(&rid(25).as_str()));
    }
}
