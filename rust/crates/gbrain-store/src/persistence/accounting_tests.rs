//! Accounting provenance between native journal admissions and typed completions.

use super::{WriteCompletion, WriteRequestInsert};
use crate::journal::{FinishWrite, JournalLimits, Principal, WriteAdmission};
use crate::test_support::store;
use serde_json::json;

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
    s.write(|tx| tx.delete(&crate::keys::meta(&format!(
        "journal_admission_charged/{}",
        admitted["id"].as_str().unwrap()
    ))))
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
