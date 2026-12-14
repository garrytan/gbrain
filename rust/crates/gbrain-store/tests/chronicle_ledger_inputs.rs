//! What the chronicle ledger's writers accept (`chronicle_ledger.rs`, `chronicle_ledger/executor.rs`): a decision's retry time
//! is read as the timestamp `setNextAttempt` reads (a refusal leaves the rows and the candidate reads as they were), a cost
//! sum stays a finite amount, and `finish` moves a row only to a state the ledger has.

mod memory_env;

use gbrain_store::chronicle_ledger::{
    ChronicleCandidates, ChronicleFinish, ChronicleKeyTuple, ChronicleRowInput,
};
use gbrain_store::chronicle_state::ChronicleRowKey;
use memory_env::{Brain, brain};
use serde_json::json;

fn de<T: serde::de::DeserializeOwned>(v: serde_json::Value) -> T {
    serde_json::from_value(v).unwrap()
}

fn row(page: i64, next: Option<&str>) -> ChronicleRowInput {
    de(json!({
        "sourceId": "default", "pageId": page, "contentHash": "h", "extractorVersion": 2, "slug": format!("p{page}"),
        "state": "pending", "reason": null, "trigger": "auto", "nextAttemptAt": next,
    }))
}

fn pages(b: &Brain, n: i64) {
    for i in 1..=n {
        let input: gbrain_store::pages::PageInput = de(json!({
            "type": "meeting", "title": format!("p{i}"), "compiled_truth": "body", "content_hash": "h",
        }));
        b.put_page(&format!("p{i}"), &input, &Default::default())
            .unwrap();
    }
}

fn tuple(page: i64) -> ChronicleKeyTuple {
    de(json!(["default", page, "h", 2]))
}

fn read(b: &Brain, page: i64) -> gbrain_store::chronicle_state::ChronicleLedgerRow {
    let key: ChronicleRowKey = de(
        json!({ "sourceId": "default", "pageId": page, "contentHash": "h", "extractorVersion": 2 }),
    );
    b.read_chronicle_row(&key).unwrap().unwrap()
}

fn finish(state: &str) -> ChronicleFinish {
    de(
        json!({ "state": state, "reason": null, "nextAttemptAt": null, "unpriced": false, "eventSlugs": null,
        "eventHashes": null, "attempt": 0, "judgeInputHash": null, "judgeWindowChars": null,
        "judgeWindowHash": null, "keepJudged": false, "failures": 0 }),
    )
}

#[test]
fn a_decision_with_a_retry_time_that_is_no_timestamp_is_refused_and_keeps_the_row_and_the_reads() {
    let b = brain("chronicle-inputs-next");
    pages(&b, 2);
    assert!(b.upsert_chronicle_row(&row(1, None)).unwrap());
    let err = b
        .upsert_chronicle_row(&row(1, Some("not a time")))
        .unwrap_err();
    assert_eq!(err.code, "invalid_datetime_format", "{err}");
    assert_eq!(read(&b, 1).next_attempt_at, None);
    let candidates: ChronicleCandidates = de(
        json!({ "sourceId": "default", "extractorVersion": 2, "enabled": true,
        "defaultMaxAttempts": 3, "retireReasons": [], "limit": 10 }),
    );
    assert_eq!(b.chronicle_candidates(&candidates).unwrap().len(), 1);

    // A timestamp is stored as `setNextAttempt` stores it, whatever way it was written.
    let text = "2020-01-01 00:00:00+00";
    assert!(b.upsert_chronicle_row(&row(2, Some(text))).unwrap());
    // The insert branch stored row 2; the update branch (row 1 exists) stores the same instant, as `setNextAttempt` does.
    assert!(b.upsert_chronicle_row(&row(1, Some(text))).unwrap());
    let updated = read(&b, 1).next_attempt_at;
    assert_eq!(read(&b, 2).next_attempt_at, updated);
    b.upsert_chronicle_row(&row(1, None)).unwrap();
    b.chronicle_set_next_attempt(&tuple(1), Some(text.into()))
        .unwrap();
    assert_eq!(read(&b, 1).next_attempt_at, updated);
    assert_eq!(b.chronicle_candidates(&candidates).unwrap().len(), 2);
}

#[test]
fn two_costs_whose_sum_is_not_finite_are_refused_and_the_row_keeps_its_amount() {
    let b = brain("chronicle-inputs-cost");
    pages(&b, 1);
    assert!(b.upsert_chronicle_row(&row(1, None)).unwrap());
    b.chronicle_add_attempt_cost(&tuple(1), 1e308, 1).unwrap();
    let err = b
        .chronicle_add_attempt_cost(&tuple(1), 1e308, 2)
        .unwrap_err();
    assert!(err.to_string().contains("out of range"), "{err}");
    let kept = read(&b, 1);
    assert_eq!((kept.cost_usd, kept.cost_attempts), (Some(1e308), vec![1]));
    // The refused attempt number is still free.
    b.chronicle_add_attempt_cost(&tuple(1), 0.0, 2).unwrap();
    assert_eq!(read(&b, 1).cost_attempts, vec![1, 2]);
}

#[test]
fn finish_refuses_a_state_the_ledger_does_not_have_and_changes_no_column() {
    let b = brain("chronicle-inputs-state");
    pages(&b, 1);
    assert!(b.upsert_chronicle_row(&row(1, None)).unwrap());
    for bad in ["running", "", "EXTRACTED"] {
        let err = b.chronicle_finish(&tuple(1), &finish(bad)).unwrap_err();
        assert_eq!(err.code, "invalid_argument", "{bad}: {err}");
        assert_eq!(read(&b, 1).state, "pending", "{bad}");
    }
    for ok in ["pending", "skipped", "extracted", "failed"] {
        b.chronicle_finish(&tuple(1), &finish(ok)).unwrap();
        assert_eq!(read(&b, 1).state, ok);
    }
}
