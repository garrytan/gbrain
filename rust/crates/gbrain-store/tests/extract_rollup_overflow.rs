//! `upsertExtractRollupDay` keeps the day's `real` cost finite: a sum that overflows is refused (PostgreSQL's
//! "value out of range: overflow"), and the stored day stays readable.

mod common;

use common::{TempDir, open};
use gbrain_store::error::INVALID_ARGUMENT;
use gbrain_store::extract_bookkeeping::RollupDelta;
use serde_json::json;

fn delta(cost: f64) -> RollupDelta {
    serde_json::from_value(json!({
        "kind": "extract", "sourceId": "default", "day": "2026-01-02", "costUsd": cost,
        "haltCount": 0, "evalFailCount": 0, "evalPassCount": 0, "roundCompletedCount": 0,
        "expectedLimitCount": 0, "rollupWriteFailures": 0,
    }))
    .unwrap()
}

#[test]
fn two_costs_whose_sum_overflows_a_real_are_refused_and_the_day_stays_readable() {
    let dir = TempDir::new("rollup-overflow");
    let store = open(&dir);
    store.upsert_extract_rollup_day(&delta(3.0e38)).unwrap();
    let err = store.upsert_extract_rollup_day(&delta(3.0e38)).unwrap_err();
    assert_eq!(err.code, INVALID_ARGUMENT);
    assert!(
        err.message.contains("value out of range: overflow"),
        "{}",
        err.message
    );
    let days = store.list_extract_rollup_days("2026-01-01").unwrap();
    assert_eq!(days.len(), 1);
    assert_eq!(
        days[0].cost_usd, 3.0e38_f32,
        "the refused add stored nothing"
    );
    store.upsert_extract_rollup_day(&delta(1.0)).unwrap();
}
