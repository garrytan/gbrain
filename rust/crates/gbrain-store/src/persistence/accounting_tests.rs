//! Accounting provenance between native journal admissions and typed completions.

use super::{ClaimStamp, LaneHeadSpec, WriteCompletion, WriteRequestInsert};
use crate::journal::{
    FinishWrite, JournalLimits, Principal, RequestRecord, WriteAdmission, write_request,
};
use crate::test_support::store;
use crate::{get_json, keys};
use serde_json::json;

const HOST: &str = "a0000000-0000-4000-8000-0000000000a1";
const WORKTREE: &str = "f0000000-0000-4000-8000-0000000000a1";
const TOKEN: &str = "c0000000-0000-4000-8000-0000000000c1";

fn typed(s: &crate::Store, request: &str) -> String {
    let incarnation = s.read_source_membership("default").unwrap().unwrap()["incarnation"].clone();
    let input: WriteRequestInsert = serde_json::from_value(json!({
        "principalKind":"local_cli", "principalId":"typed", "requestId":request,
        "operation":"put_page", "sourceId":"default", "sourceIncarnation":incarnation,
        "slug":"typed", "digest":"d", "intent":{}, "authority":{}, "intentBytes":0,
        "terminalReservation":0, "targetKind":"page", "protocolVersion":1,
        "admitterVersion":"test", "counterKeys":[], "state":"queued",
    }))
    .unwrap();
    s.insert_write_request(&input).unwrap()["id"]
        .as_str()
        .unwrap()
        .into()
}

fn complete(s: &crate::Store, id: String) {
    let completion: WriteCompletion = serde_json::from_value(json!({
        "id":id, "state":"cancelled", "consumerVersion":"test", "resultBytes":0,
        "counterKeys":[], "intentBytes":0, "retainedBytes":0, "terminalReservation":0,
    }))
    .unwrap();
    assert!(s.complete_write_row(&completion).unwrap().is_some());
}

#[test]
fn native_completion_releases_its_admission_charge() {
    let s = store();
    let request = "a0000000-0000-4000-8000-000000000001";
    let principal = Principal {
        kind: "local_cli".into(),
        id: "native".into(),
    };
    s.admit_write(
        &WriteAdmission {
            principal: principal.clone(),
            operation: "put_page".into(),
            slug: "native".into(),
            request_id: Some(request.into()),
            ..WriteAdmission::default()
        },
        Some(JournalLimits::default()),
    )
    .unwrap();
    assert!(
        s.get_write_request(&principal, request)
            .unwrap()
            .unwrap()
            .get("journal_admission_charged")
            .is_none(),
        "internal charge provenance must not leak through SQL-facing rows"
    );
    assert_eq!(s.journal_outstanding().unwrap()["brain"], 1);
    s.finish_write(
        &principal,
        request,
        &FinishWrite {
            state: "cancelled".into(),
            ..FinishWrite::default()
        },
    )
    .unwrap();
    assert_eq!(s.journal_outstanding().unwrap()["brain"], 0);
}

#[test]
fn legacy_native_completion_releases_an_unmarked_charge() {
    let s = store();
    let request = "a0000000-0000-4000-8000-000000000002";
    let principal = Principal {
        kind: "local_cli".into(),
        id: "legacy".into(),
    };
    let admitted = s
        .admit_write(
            &WriteAdmission {
                principal: principal.clone(),
                operation: "put_page".into(),
                slug: "legacy".into(),
                request_id: Some(request.into()),
                ..WriteAdmission::default()
            },
            Some(JournalLimits::default()),
        )
        .unwrap();
    s.write(|tx| {
        tx.delete(&crate::keys::meta(&format!(
            "journal_admission_charged/{}",
            admitted["id"].as_str().unwrap()
        )))
    })
    .unwrap();
    s.finish_write(
        &principal,
        request,
        &FinishWrite {
            state: "cancelled".into(),
            ..FinishWrite::default()
        },
    )
    .unwrap();
    assert_eq!(s.journal_outstanding().unwrap()["brain"], 0);
}

#[test]
fn legacy_native_completion_releases_an_unmarked_charge_after_a_claim() {
    let s = store();
    let request = "a0000000-0000-4000-8000-000000000004";
    let principal = Principal {
        kind: "local_cli".into(),
        id: "legacy-claimed".into(),
    };
    let admitted = s
        .admit_write(
            &WriteAdmission {
                principal: principal.clone(),
                operation: "put_page".into(),
                slug: "legacy-claimed".into(),
                request_id: Some(request.into()),
                ..WriteAdmission::default()
            },
            Some(JournalLimits::default()),
        )
        .unwrap();
    let id = admitted["id"].as_str().unwrap();
    s.write(|tx| tx.delete(&keys::meta(&format!("journal_admission_charged/{id}"))))
        .unwrap();
    s.stamp_write_claim(&claim(id)).unwrap().unwrap();
    assert!(
        !s.read_write_request_by_id(id).unwrap().unwrap()["execution_token"].is_null(),
        "a pre-marker request claimed before or after upgrade has typed claim columns"
    );
    s.finish_write(
        &principal,
        request,
        &FinishWrite {
            state: "cancelled".into(),
            ..FinishWrite::default()
        },
    )
    .unwrap();
    assert_eq!(s.journal_outstanding().unwrap()["brain"], 0);
}

#[test]
fn typed_completion_never_releases_an_unrelated_native_charge() {
    let s = store();
    let principal = Principal {
        kind: "local_cli".into(),
        id: "native".into(),
    };
    s.admit_write(
        &WriteAdmission {
            principal,
            operation: "put_page".into(),
            slug: "native".into(),
            request_id: Some("a0000000-0000-4000-8000-000000000002".into()),
            ..WriteAdmission::default()
        },
        Some(JournalLimits::default()),
    )
    .unwrap();
    complete(&s, typed(&s, "a0000000-0000-4000-8000-000000000003"));
    assert_eq!(s.journal_outstanding().unwrap()["brain"], 1);
}

fn claim(id: &str) -> ClaimStamp {
    serde_json::from_value(json!({
        "id": id, "token": TOKEN, "leaseMs": 30_000.0, "phaseJson": "{\"phase\":\"preparing\"}",
    }))
    .unwrap()
}

fn sync_request(s: &crate::Store, request: &str, worktree: Option<&str>) -> String {
    let incarnation = s.read_source_membership("default").unwrap().unwrap()["incarnation"].clone();
    let input: WriteRequestInsert = serde_json::from_value(json!({
        "principalKind":"local_cli", "principalId":"sequence", "requestId":request,
        "operation":"put_page", "sourceId":"default", "sourceIncarnation":incarnation,
        "slug":"sequence", "digest":"d", "intent":{"kind":"managed_sync_import", "lane":"run", "group":request}, "authority":{}, "intentBytes":0,
        "terminalReservation":0, "targetKind":"page", "protocolVersion":1,
        "admitterVersion":"test", "counterKeys":[], "state":"queued", "worktreeId":worktree,
    }))
    .unwrap();
    s.insert_write_request(&input).unwrap()["id"]
        .as_str()
        .unwrap()
        .into()
}

fn set_extant_sequence_and_floor(s: &crate::Store, id: &str) {
    s.write(|tx| {
        let mut request: RequestRecord = get_json(&*tx, &keys::request(id))?.unwrap();
        request.sequence = 9;
        write_request(tx, &request)?;
        crate::journal::raise_request_sequence(tx, 12)
    })
    .unwrap();
}

fn next_sequence(s: &crate::Store, request: &str) -> String {
    let id = typed(s, request);
    s.read_write_request_by_id(&id).unwrap().unwrap()["sequence"].to_string()
}

#[test]
fn claim_stamps_cache_the_extant_sequence_separately_from_the_allocation_floor() {
    let write = store();
    let write_id = sync_request(&write, "a0000000-0000-4000-8000-000000000005", None);
    let later_id = sync_request(&write, "a0000000-0000-4000-8000-000000000009", None);
    set_extant_sequence_and_floor(&write, &write_id);
    assert_eq!(
        write.stamp_write_claim(&claim(&write_id)).unwrap().unwrap()["seen_sequence"],
        json!("9")
    );
    assert_eq!(
        next_sequence(&write, "a0000000-0000-4000-8000-000000000006"),
        "13"
    );
    // The insertion at 13 moved the cache: a claim after it sees 13, not the 9 it held.
    assert_eq!(
        write.stamp_write_claim(&claim(&later_id)).unwrap().unwrap()["seen_sequence"],
        json!("13")
    );

    let lane = store();
    lane.write(|tx| super::worktree_rows::rows::put_worktree(tx, WORKTREE, Some(HOST), "active"))
        .unwrap();
    let lane_id = sync_request(
        &lane,
        "a0000000-0000-4000-8000-000000000007",
        Some(WORKTREE),
    );
    set_extant_sequence_and_floor(&lane, &lane_id);
    let spec: LaneHeadSpec = serde_json::from_value(json!({
        "hostId": HOST, "worktreeId": WORKTREE, "run": "run", "nonce": "nonce", "priority": false,
    }))
    .unwrap();
    assert_eq!(
        lane.select_claimable_lane_head(&spec).unwrap().unwrap()["id"],
        json!(lane_id)
    );
    assert_eq!(
        lane.stamp_lane_head_claim(&claim(&lane_id))
            .unwrap()
            .unwrap()["seen_sequence"],
        json!("9")
    );
    assert_eq!(
        next_sequence(&lane, "a0000000-0000-4000-8000-000000000008"),
        "13"
    );
}

#[test]
fn extant_sequence_claim_lookup_uses_a_lazy_cache_after_legacy_fallback() {
    let journal = include_str!("../journal.rs");
    let persistence = include_str!("../persistence.rs");
    let lane_head = include_str!("lane_head.rs");
    assert!(
        journal.contains("pub(crate) fn extant_max_sequence_key()"),
        "the cache key stays one journal-owned helper so carry deletion can invalidate it"
    );
    assert!(
        journal.contains("pub(crate) fn extant_max_sequence_cached(")
            && journal.contains("tx.get(&key)?"),
        "the cache-aware lookup reads a persisted maximum before its legacy scan"
    );
    assert!(
        persistence.contains("extant_max_sequence_cached(tx)?.to_string()")
            && lane_head.contains("extant_max_sequence_cached(tx)?.to_string()"),
        "both claim APIs must use the lazy cache rather than scan request rows each claim"
    );
}

#[test]
fn a_claim_sees_a_request_an_older_binary_wrote_without_moving_the_cache() {
    let s = store();
    let first = sync_request(&s, "a0000000-0000-4000-8000-00000000000b", None);
    let second = sync_request(&s, "a0000000-0000-4000-8000-00000000000c", None);
    assert_eq!(
        s.stamp_write_claim(&claim(&first)).unwrap().unwrap()["seen_sequence"],
        json!("2")
    );
    // An older binary allocates the next sequence and stores its request, and knows no cache.
    s.write(|tx| {
        let mut older: RequestRecord = get_json(&*tx, &keys::request(&second))?.unwrap();
        older.id = "a0000000-0000-4000-8000-00000000000d".into();
        older.request_id = "a0000000-0000-4000-8000-00000000000e".into();
        older.sequence = crate::journal::next_sequence(tx)?;
        crate::put_json(tx, &keys::request(&older.id), &older)
    })
    .unwrap();
    assert_eq!(
        s.stamp_write_claim(&claim(&second)).unwrap().unwrap()["seen_sequence"],
        json!("3"),
        "a cache below the allocation floor is rebuilt from the request rows"
    );
}
