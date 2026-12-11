//! `readReplacementTarget` and `readWithdrawalAnchor` read the fact and the withdrawal ledger in one snapshot, as
//! master's single SQL statement does: a withdrawal that commits while the read runs never pairs with the fact row as
//! it was before that commit.

use super::forget::WithdrawalAnchorArgs;
use super::{ExpireFactArgs, InsertFactsArgs};
use crate::Store;
use crate::facts::remember_reads::ReplacementTargetArgs;
use serde_json::{Value, json};
use std::cell::Cell;
use std::rc::Rc;

const CLAIM: &str = "Alpha example ships on Fridays.";

fn args<T: serde::de::DeserializeOwned>(value: Value) -> T {
    serde_json::from_value(value).unwrap()
}

/// Runs `read` over a live fact while one transaction, committed before the read's second snapshot if it takes one,
/// withdraws the claim and expires the fact: a whole state is either (live, not withdrawn) or (expired, withdrawn).
/// Returns the read's answer and the snapshots it opened.
fn read_under_withdrawal(read: impl FnOnce(&Store, u64) -> Value) -> (Value, usize) {
    let store = Rc::new(crate::test_support::store());
    let id = store
        .insert_facts(&args::<InsertFactsArgs>(json!({
            "sourceId": "default",
            "rows": [{ "fact": CLAIM, "visibility": "private", "source": "mcp:put_page" }],
        })))
        .unwrap()["ids"][0]
        .as_u64()
        .unwrap();
    let writer = Rc::clone(&store);
    let opened = Rc::new(Cell::new(0usize));
    let seen = Rc::clone(&opened);
    crate::BEFORE_SNAPSHOT.with(|h| {
        *h.borrow_mut() = Some((
            0,
            Box::new(move |n| {
                seen.set(n);
                if n == 2 {
                    let tx = writer.begin_transaction(false).unwrap();
                    assert!(
                        tx.insert_fact_withdrawal("default", "private", CLAIM, "*", None)
                            .unwrap()
                    );
                    assert!(
                        tx.expire_fact(&args::<ExpireFactArgs>(json!({ "id": id })))
                            .unwrap()
                    );
                    tx.commit_transaction().unwrap();
                }
            }),
        ))
    });
    let out = read(&store, id);
    crate::BEFORE_SNAPSHOT.with(|h| *h.borrow_mut() = None);
    (out, opened.get())
}

#[test]
fn replacement_target_reads_fact_and_withdrawals_in_one_snapshot() {
    let (row, opened) = read_under_withdrawal(|store, id| {
        store
            .read_replacement_target(&args::<ReplacementTargetArgs>(json!({
                "targetId": id, "sourceId": "default"
            })))
            .unwrap()
            .unwrap()
    });
    let expired = !row["expired_at"].is_null();
    assert_eq!(
        row["withdrawn"],
        json!(expired),
        "the fact row and its withdrawal flag come from different states: {row}"
    );
    assert_eq!(
        opened, 1,
        "readReplacementTarget opened more than one snapshot"
    );
}

#[test]
fn withdrawal_anchor_reads_fact_and_withdrawals_in_one_snapshot() {
    let (anchor, opened) = read_under_withdrawal(|store, id| {
        store
            .read_withdrawal_anchor(&args::<WithdrawalAnchorArgs>(json!({
                "factId": id, "sourceId": "default"
            })))
            .unwrap()
            .unwrap()
    });
    assert_eq!(anchor, json!({ "withdrawn": false }));
    assert_eq!(
        opened, 1,
        "readWithdrawalAnchor opened more than one snapshot"
    );
}
