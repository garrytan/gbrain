//! The managed connector sync's slice 2 statements (`managed_connector_store.rs`): each case writes the request and
//! effect rows as the store keeps them and checks what the Postgres text of the name answers
//! (src/core/engine-sql/managed-connector-statements.ts): the retry blocker, the retained publication, the outstanding
//! receipts by id, the withdrawal mirror probe and the releasable held receipts. Slice 3: the managed-connector cursor
//! held for the checkpoint save and the committed page receipts. Slice 4: the connector item holds' owner host, failed
//! receipt and hold retry request.

use super::WriteRequestInsert;
use super::effects::{EffectRecord, all_effects, write_effect};
use super::worktree_rows::rows::put_worktree;
use crate::journal::{RequestRecord, write_request};
use crate::test_support::store;
use crate::{Store, get_json, keys};
use serde_json::{Value, json};

const WT: &str = "f0000000-0000-4000-8000-0000000000a1";
const OTHER_WT: &str = "f0000000-0000-4000-8000-0000000000a2";

fn request_id(n: u8) -> String {
    format!("b0000000-0000-4000-8000-0000000000{n:02x}")
}

fn incarnation(s: &Store) -> Value {
    s.read_source_membership("default").unwrap().unwrap()["incarnation"].clone()
}

/// Admits a queued request `n` on `default`, bound to `worktree` when one is given; returns its row id.
fn admit(s: &Store, n: u8, worktree: Option<&str>) -> String {
    if let Some(w) = worktree {
        s.write(|tx| put_worktree(tx, w, None, "active")).unwrap();
    }
    let input: WriteRequestInsert = serde_json::from_value(json!({
        "principalKind": "local_cli", "principalId": "p1", "requestId": request_id(n),
        "operation": "put_page", "sourceId": "default", "sourceIncarnation": incarnation(s), "slug": format!("notes/n{n}"),
        "digest": "d", "intent": { "kind": "connector_v2_import" }, "authority": {}, "intentBytes": 1, "terminalReservation": 4096,
        "targetKind": "page", "protocolVersion": 1, "admitterVersion": "v", "counterKeys": [], "state": "queued",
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

fn edit_effects(s: &Store, f: impl Fn(&mut EffectRecord)) {
    s.write(|tx| {
        for mut e in all_effects(&*tx)? {
            f(&mut e);
            write_effect(tx, &e)?;
        }
        Ok(())
    })
    .unwrap();
}

/// Queues one effect of `kind` with `data` for request row `id` on worktree `WT`.
fn effect(s: &Store, id: &str, kind: &str, data: Value) {
    let spec: super::PublicationEffectsSpec = serde_json::from_value(json!({
        "requestId": id, "revision": null, "sourceId": "default", "sourceIncarnation": incarnation(s),
        "worktreeId": WT, "effects": [{ "kind": kind, "data": data }],
    }))
    .unwrap();
    s.insert_publication_effects(&spec).unwrap();
}

fn rows(s: &Store, name: &str, params: Value) -> Vec<Value> {
    s.sync_store_rows(name, params.as_array().unwrap())
        .unwrap()
        .as_array()
        .unwrap()
        .clone()
}

fn ids(found: &[Value]) -> Vec<String> {
    found
        .iter()
        .map(|r| r["id"].as_str().unwrap().to_owned())
        .collect()
}

#[test]
fn the_retry_blocker_is_the_oldest_open_or_retained_request_of_the_source_or_worktree() {
    let s = store();
    let blocker = |source: &str, worktree: Value| {
        ids(&rows(
            &s,
            "connector_retry_blocker",
            json!([source, worktree]),
        ))
    };
    assert!(blocker("default", Value::Null).is_empty());
    let first = admit(&s, 1, Some(WT));
    let second = admit(&s, 2, Some(WT));
    // Open work of the source blocks, oldest first, with or without a worktree.
    assert_eq!(blocker("default", Value::Null), vec![first.clone()]);
    assert_eq!(blocker("default", json!(WT)), vec![first.clone()]);
    // Another source matches through the worktree only (compared as a UUID).
    assert_eq!(
        blocker("other", json!(WT.to_uppercase())),
        vec![first.clone()]
    );
    assert!(blocker("other", Value::Null).is_empty());
    assert!(blocker("other", json!(OTHER_WT)).is_empty());
    // A finished request no longer blocks; a deferred one does.
    edit(&s, &first, |r| r.state = "committed".into());
    assert_eq!(blocker("default", Value::Null), vec![second.clone()]);
    edit(&s, &second, |r| r.state = "deferred".into());
    assert_eq!(blocker("default", Value::Null), vec![second.clone()]);
    edit(&s, &second, |r| r.state = "failed".into());
    assert!(blocker("default", Value::Null).is_empty());
    // A finished request that still holds a recovery record blocks.
    edit(&s, &second, |r| {
        r.extra
            .insert("recovery".into(), json!({ "step": "publish" }));
    });
    assert_eq!(blocker("default", Value::Null), vec![second.clone()]);
    edit(&s, &second, |r| {
        r.extra.insert("recovery".into(), Value::Null);
    });
    assert!(blocker("default", Value::Null).is_empty());
    // An effect of the source or worktree that holds a recovery record blocks its request, from any source.
    effect(&s, &first, "git", json!({ "relative_path": "notes/n1.md" }));
    assert!(blocker("default", Value::Null).is_empty());
    edit_effects(&s, |e| e.recovery = Some(json!({ "step": "git" })));
    assert_eq!(blocker("default", Value::Null), vec![first.clone()]);
    assert_eq!(blocker("other", json!(WT)), vec![first.clone()]);
    assert!(blocker("other", json!(OTHER_WT)).is_empty());
    // The row is the request row `SELECT r.*` answers.
    let row = &rows(&s, "connector_retry_blocker", json!(["default", null]))[0];
    assert_eq!(row["request_id"], json!(request_id(1)));
    assert_eq!(row["state"], json!("committed"));
}

#[test]
fn the_retained_publication_skips_the_runs_own_running_rows_only() {
    let s = store();
    let retained =
        |worktree: &str, own: Value| ids(&rows(&s, "retained_publication", json!([worktree, own])));
    let first = admit(&s, 1, Some(WT));
    let second = admit(&s, 2, Some(WT));
    assert!(retained(WT, json!([])).is_empty());
    for id in [&first, &second] {
        edit(&s, id, |r| {
            r.state = "running".into();
            r.extra
                .insert("recovery".into(), json!({ "step": "publish" }));
        });
    }
    assert_eq!(retained(WT, json!([])), vec![first.clone()]);
    // The run's own running rows are skipped, the ids compared as UUIDs.
    assert_eq!(
        retained(WT, json!([first.to_uppercase()])),
        vec![second.clone()]
    );
    assert!(retained(WT, json!([first.clone(), second.clone()])).is_empty());
    // An own row that is no longer running is retained again.
    edit(&s, &first, |r| r.state = "committed".into());
    assert_eq!(
        retained(WT, json!([first.clone(), second.clone()])),
        vec![first.clone()]
    );
    // Another worktree retains nothing; a worktree id that is not a UUID is refused.
    assert!(retained(OTHER_WT, json!([])).is_empty());
    assert!(
        s.sync_store_rows("retained_publication", &[json!("nope"), json!([])])
            .is_err()
    );
}

#[test]
fn the_outstanding_receipts_read_by_row_id() {
    let s = store();
    let first = admit(&s, 1, None);
    let second = admit(&s, 2, None);
    let mut found = ids(&rows(
        &s,
        "requests_by_ids",
        json!([[
            first.to_uppercase(),
            second,
            "00000000-0000-4000-8000-000000000000"
        ]]),
    ));
    found.sort();
    let mut want = vec![first.clone(), second.clone()];
    want.sort();
    assert_eq!(found, want);
    assert!(rows(&s, "requests_by_ids", json!([[]])).is_empty());
    assert!(
        s.sync_store_rows("requests_by_ids", &[json!(["nope"])])
            .is_err()
    );
}

#[test]
fn the_withdrawal_mirror_probe_answers_an_unsettled_mirror_that_may_cover_the_page() {
    let s = store();
    let pending =
        |worktree: &str, slug: &str| rows(&s, "withdrawal_mirror_pending", json!([worktree, slug]));
    let id = admit(&s, 1, Some(WT));
    effect(&s, &id, "git", json!({ "relative_path": "notes/a.md" }));
    assert!(
        pending(WT, "notes/a").is_empty(),
        "only a withdrawal mirror counts"
    );
    effect(
        &s,
        &id,
        "withdrawal-mirror",
        json!({ "targets": [{ "slug": "notes/other", "page_id": 1 }] }),
    );
    assert!(
        pending(WT, "notes/a").is_empty(),
        "the mirror names other pages"
    );
    assert_eq!(pending(WT, "notes/other"), [json!({ "?column?": 1 })]);
    assert_eq!(pending(&WT.to_uppercase(), "notes/other").len(), 1);
    assert!(pending(OTHER_WT, "notes/other").is_empty());
    // A mirror without targets may rewrite any page.
    edit_effects(&s, |e| {
        if e.kind == "withdrawal-mirror" {
            e.data = json!({ "version": 2 });
        }
    });
    assert_eq!(pending(WT, "notes/a").len(), 1);
    // Running still counts; a settled mirror does not.
    edit_effects(&s, |e| e.state = "running".into());
    assert_eq!(pending(WT, "notes/a").len(), 1);
    edit_effects(&s, |e| e.state = "committed".into());
    assert!(pending(WT, "notes/a").is_empty());
}

#[test]
fn the_releasable_held_receipts_ended_without_committing_and_hold_no_recovery() {
    let s = store();
    let release = |request_ids: Value, source: &str| {
        rows(&s, "releasable_held_requests", json!([request_ids, source]))
    };
    let ids_of = |found: Vec<Value>| -> Vec<String> {
        let mut out: Vec<String> = found
            .iter()
            .map(|r| r["request_id"].as_str().unwrap().to_owned())
            .collect();
        out.sort();
        out
    };
    let rows_of: Vec<String> = (1..=4).map(|n| admit(&s, n, None)).collect();
    let all = json!(
        (1..=4)
            .map(|n| request_id(n).to_uppercase())
            .collect::<Vec<_>>()
    );
    assert!(
        release(all.clone(), "default").is_empty(),
        "queued receipts stay held"
    );
    edit(&s, &rows_of[0], |r| r.state = "failed".into());
    edit(&s, &rows_of[1], |r| r.state = "conflict".into());
    edit(&s, &rows_of[2], |r| r.state = "cancelled".into());
    edit(&s, &rows_of[3], |r| r.state = "committed".into());
    // The request ids answer as `request_id::text`: lower case, whatever the caller sent.
    assert_eq!(
        ids_of(release(all.clone(), "default")),
        [request_id(1), request_id(2), request_id(3)]
    );
    edit(&s, &rows_of[1], |r| {
        r.extra
            .insert("recovery".into(), json!({ "step": "publish" }));
    });
    assert_eq!(
        ids_of(release(all.clone(), "default")),
        [request_id(1), request_id(3)]
    );
    assert!(release(all, "other").is_empty());
    assert_eq!(
        ids_of(release(json!([request_id(3)]), "default")),
        [request_id(3)]
    );
}

#[test]
fn the_locked_connector_cursor_reads_only_the_managed_connector_row() {
    let s = store();
    assert!(rows(&s, "connector_checkpoint_locked", json!(["k1"])).is_empty());
    s.sync_store_write(
        "slice_put",
        &[
            json!("managed-connector"),
            json!("k1"),
            json!("[\"a\",\"b\"]"),
        ],
    )
    .unwrap();
    s.sync_store_write(
        "slice_put",
        &[
            json!("managed-connector-retry"),
            json!("k2"),
            json!("[\"r\"]"),
        ],
    )
    .unwrap();
    assert_eq!(
        rows(&s, "connector_checkpoint_locked", json!(["k1"])),
        vec![json!({ "completed_keys": ["a", "b"] })]
    );
    // The retry pointer row has another op; the locked read does not see it.
    assert!(rows(&s, "connector_checkpoint_locked", json!(["k2"])).is_empty());
}

#[test]
fn the_committed_receipts_are_the_committed_requests_of_the_source_incarnation() {
    let s = store();
    let committed = admit(&s, 1, None);
    let queued = admit(&s, 2, None);
    let other_incarnation = admit(&s, 3, None);
    edit(&s, &committed, |r| r.state = "committed".into());
    edit(&s, &other_incarnation, |r| {
        r.state = "committed".into();
        r.source_incarnation = "00000000-0000-4000-8000-0000000000ff".into();
    });
    let inc = incarnation(&s);
    let all = json!([committed.to_uppercase(), queued, other_incarnation]);
    assert_eq!(
        ids(&rows(
            &s,
            "committed_receipts",
            json!([all, "default", inc])
        )),
        vec![committed.clone()]
    );
    // Another source or an empty list finds nothing; an id or incarnation that is not a UUID is refused.
    assert!(
        rows(
            &s,
            "committed_receipts",
            json!([[committed.clone()], "other", inc])
        )
        .is_empty()
    );
    assert!(rows(&s, "committed_receipts", json!([[], "default", inc])).is_empty());
    assert!(
        s.sync_store_rows(
            "committed_receipts",
            &[json!(["nope"]), json!("default"), inc.clone()]
        )
        .is_err()
    );
    assert!(
        s.sync_store_rows(
            "committed_receipts",
            &[json!([committed]), json!("default"), json!("nope")]
        )
        .is_err()
    );
}

const HOST: &str = "a0000000-0000-4000-8000-0000000000c1";

#[test]
fn the_source_owner_host_is_the_owner_of_the_bound_worktree() {
    let s = store();
    let owner = || rows(&s, "source_owner_host", json!(["default"]));
    // An unbound source has no row.
    assert!(owner().is_empty());
    s.write(|tx| put_worktree(tx, WT, Some(&HOST.to_uppercase()), "active"))
        .unwrap();
    let inc = incarnation(&s).as_str().unwrap().to_owned();
    s.write(|tx| {
        super::worktrees::insert_source_binding_in(
            tx,
            &super::SourceBindingInsert {
                source_id: "default".into(),
                incarnation: inc.clone(),
                worktree_id: WT.into(),
                relative_path: None,
                topology_generation: None,
            },
        )
    })
    .unwrap();
    assert_eq!(owner(), vec![json!({ "owner": HOST })]);
    // A worktree with no owner answers a null owner.
    s.write(|tx| put_worktree(tx, WT, None, "active")).unwrap();
    assert_eq!(owner(), vec![json!({ "owner": null })]);
    assert!(rows(&s, "source_owner_host", json!(["other"])).is_empty());
}

#[test]
fn the_held_failed_receipt_is_a_failed_or_conflicted_request_with_no_recovery() {
    let s = store();
    let id = admit(&s, 1, None);
    let receipt = || {
        rows(
            &s,
            "held_failed_receipt",
            json!([request_id(1).to_uppercase(), "default"]),
        )
    };
    // A queued request is no held receipt.
    assert!(receipt().is_empty());
    edit(&s, &id, |r| r.state = "failed".into());
    assert_eq!(
        receipt(),
        vec![
            json!({ "request_id": request_id(1), "source_id": "default", "principal_id": "p1",
            "principal_kind": "local_cli", "intent": { "kind": "connector_v2_import" } })
        ]
    );
    edit(&s, &id, |r| r.state = "conflict".into());
    assert_eq!(receipt().len(), 1);
    assert!(rows(&s, "held_failed_receipt", json!([request_id(1), "other"])).is_empty());
    // A recovery record keeps the receipt out; a request id that is not a UUID is refused.
    edit(&s, &id, |r| {
        r.extra.insert("recovery".into(), json!({ "version": 3 }));
    });
    assert!(receipt().is_empty());
    assert!(
        s.sync_store_rows("held_failed_receipt", &[json!("nope"), json!("default")])
            .is_err()
    );
}

#[test]
fn the_hold_retry_request_merges_keys_and_a_cleared_request_is_dropped() {
    let s = store();
    let stored = || rows(&s, "checkpoint_keys", json!(["connector-hold-retry", "fp"]));
    let keys = || stored()[0]["completed_keys"][0]["keys"].clone();
    let request = |k: Value| {
        s.sync_store_write(
            "hold_retry_request",
            &[
                json!("connector-hold-retry"),
                json!("fp"),
                json!("work"),
                json!(k.to_string()),
            ],
        )
        .unwrap()
    };
    // A new request keeps the keys as sent; a repeated one keeps the sorted distinct union.
    request(json!(["k2", "k1"]));
    let head = stored()[0]["completed_keys"][0].clone();
    assert_eq!(head["version"], json!(1));
    assert_eq!(head["source_id"], json!("work"));
    assert_eq!(head["keys"], json!(["k2", "k1"]));
    assert!(head["requested_at"].as_str().unwrap().ends_with("+00:00"));
    request(json!(["k3", "k1"]));
    assert_eq!(keys(), json!(["k1", "k2", "k3"]));
    // Clearing removes the attempted keys in order; the row stays while a key is left.
    let clear = |attempted: Value| {
        s.sync_store_write(
            "hold_retry_clear",
            &[json!("connector-hold-retry"), json!("fp"), attempted],
        )
        .unwrap();
        s.sync_store_write(
            "hold_retry_drop_empty",
            &[json!("connector-hold-retry"), json!("fp")],
        )
        .unwrap();
    };
    clear(json!(["k2", "k9"]));
    assert_eq!(keys(), json!(["k1", "k3"]));
    clear(json!(["k1", "k3"]));
    assert!(stored().is_empty());
    // Clearing a request that does not exist writes nothing.
    clear(json!(["k1"]));
    assert!(stored().is_empty());
}

#[test]
fn the_shared_worktree_hold_answers_an_existing_worktree_only() {
    let s = store();
    let held = |id: &str| rows(&s, "worktree_shared", json!([id]));
    assert!(held(WT).is_empty());
    s.write(|tx| put_worktree(tx, WT, Some(HOST), "active"))
        .unwrap();
    assert_eq!(held(&WT.to_uppercase()), vec![json!({ "id": WT })]);
    assert!(held("a0000000-0000-4000-8000-0000000000ff").is_empty());
}

/// Row 74a: puts a live page on `default` with the frontmatter `fm`.
fn put_fm_page(s: &Store, slug: &str, fm: Value) {
    use crate::pages::{PageInput, PutPageOptions};
    let input = PageInput {
        page_type: "note".into(),
        title: slug.into(),
        compiled_truth: "body".into(),
        frontmatter: fm.as_object().cloned(),
        ..PageInput::default()
    };
    let options = PutPageOptions {
        index: Some(false),
        ..PutPageOptions::default()
    };
    s.put_page(slug, &input, &options).unwrap();
}

#[test]
fn the_source_text_row_answers_the_incarnation_as_text() {
    let s = store();
    let found = rows(&s, "connector_source_text_row", json!(["default"]));
    assert_eq!(found.len(), 1);
    assert_eq!(found[0]["incarnation"], incarnation(&s));
    assert!(found[0]["incarnation"].is_string());
    assert!(found[0]["config"].is_object());
    assert!(found[0].get("local_path").is_some());
    assert!(found[0].get("archived").is_none());
    assert!(rows(&s, "connector_source_text_row", json!(["missing"])).is_empty());
}

#[test]
fn the_live_page_count_counts_only_a_live_page_at_the_slug() {
    let s = store();
    let count = |slug: &str| rows(&s, "live_page_count", json!(["default", slug]));
    assert_eq!(count("slack/c1/2026-06-14"), vec![json!({ "n": 0 })]);
    put_fm_page(&s, "slack/c1/2026-06-14", json!({}));
    assert_eq!(count("slack/c1/2026-06-14"), vec![json!({ "n": 1 })]);
    assert_eq!(
        rows(
            &s,
            "live_page_count",
            json!(["other", "slack/c1/2026-06-14"])
        ),
        vec![json!({ "n": 0 })]
    );
    s.soft_delete_page("slack/c1/2026-06-14", Some("default"))
        .unwrap();
    assert_eq!(count("slack/c1/2026-06-14"), vec![json!({ "n": 0 })]);
}

#[test]
fn the_public_channel_days_are_the_distinct_dates_of_live_pages_not_private_yet() {
    let s = store();
    let page = |slug: &str, fm: Value| put_fm_page(&s, slug, fm);
    page(
        "a/1",
        json!({ "slack_channel_id": "C1", "date": "2026-06-14" }),
    );
    page(
        "a/2",
        json!({ "slack_channel_id": "C1", "date": "2026-06-13", "visibility": "public" }),
    );
    page(
        "a/3",
        json!({ "slack_channel_id": "C1", "date": "2026-06-13" }),
    );
    // Excluded: private, another channel, no date, a JSON null date, deleted.
    page(
        "a/4",
        json!({ "slack_channel_id": "C1", "date": "2026-06-12", "visibility": "private" }),
    );
    page(
        "a/5",
        json!({ "slack_channel_id": "C2", "date": "2026-06-11" }),
    );
    page("a/6", json!({ "slack_channel_id": "C1" }));
    page("a/7", json!({ "slack_channel_id": "C1", "date": null }));
    page(
        "a/8",
        json!({ "slack_channel_id": "C1", "date": "2026-06-10" }),
    );
    s.soft_delete_page("a/8", Some("default")).unwrap();
    // `->>` reads a non-string value as its JSON text; the caller drops what is not a day. Byte order puts it last.
    page("a/9", json!({ "slack_channel_id": "C1", "date": 20260609 }));
    assert_eq!(
        rows(&s, "slack_public_channel_days", json!(["default", "C1"])),
        vec![
            json!({ "day": "2026-06-13" }),
            json!({ "day": "2026-06-14" }),
            json!({ "day": "20260609" }),
        ]
    );
    assert!(rows(&s, "slack_public_channel_days", json!(["other", "C1"])).is_empty());
}

#[test]
fn a_source_is_bound_to_no_member_because_the_store_keeps_no_member_source_bindings() {
    let s = store();
    put_fm_page(&s, "imessage/k1/2026-06-14", json!({}));
    assert!(rows(&s, "source_bound_members", json!(["default"])).is_empty());
    assert!(rows(&s, "source_bound_members", json!(["other"])).is_empty());
    assert!(s.sync_store_rows("source_bound_members", &[]).is_err());
}
