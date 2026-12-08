//! Native effect allocation must refuse the SQL-valid `bigserial` ceiling without wrapping.

use super::*;
use crate::Store;
use crate::error::CONSTRAINT_VIOLATION;
use crate::persistence::WriteRequestInsert;
use crate::test_support::store;
use serde_json::json;

const REQUEST: &str = "b0000000-0000-4000-8000-0000000000e1";
const SEEDED_REQUEST: &str = "b0000000-0000-4000-8000-0000000000e2";

fn request(s: &Store) -> String {
    let incarnation = s.read_source_membership("default").unwrap().unwrap()["incarnation"].clone();
    let input: WriteRequestInsert = serde_json::from_value(json!({
        "principalKind": "local_cli", "principalId": "effects-overflow", "requestId": REQUEST,
        "operation": "put_page", "sourceId": "default", "sourceIncarnation": incarnation,
        "slug": "notes/effects-overflow", "digest": "d", "intent": {}, "authority": {},
        "intentBytes": 1, "terminalReservation": 4096, "targetKind": "page", "protocolVersion": 1,
        "admitterVersion": "v", "counterKeys": [], "state": "queued",
    }))
    .unwrap();
    s.insert_write_request(&input).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned()
}

fn seed_effect(s: &Store, id: i64) {
    let record: EffectRecord = serde_json::from_value(json!({
        "id": id, "request_id": SEEDED_REQUEST, "kind": "seed", "revision": null, "data": {},
        "state": "queued", "execution_token": null, "updated_at_us": 0, "source_id": "default",
        "source_incarnation": null, "worktree_id": null, "claim_expires_at_us": null,
        "next_attempt_at_us": 0, "attempts": 0, "error_code": null, "outcome": null,
        "recovery": null, "recovery_bytes": 0, "claim_owner": null,
    }))
    .unwrap();
    s.write(|tx| {
        for (key, value) in effect_entries_for_test(std::slice::from_ref(&record)) {
            tx.put(&key, &value)?;
        }
        Ok(())
    })
    .unwrap();
}

fn effects(s: &Store) -> Vec<EffectRecord> {
    all_effects(&*s.read().unwrap()).unwrap()
}

fn assert_exhausted(error: crate::StoreError) {
    assert_eq!(error.code, CONSTRAINT_VIOLATION);
    assert_eq!(error.message, "persistence_effects ID sequence exhausted");
}

#[test]
fn withdrawal_effects_refuse_at_the_bigserial_ceiling_without_mutating() {
    let s = store();
    let request = request(&s);
    seed_effect(&s, i64::MAX);
    let before = effects(&s);

    assert_exhausted(
        s.insert_withdrawal_effects(&WithdrawalEffectsSpec {
            request_id: request,
            source_id: "default".into(),
            data: json!({}),
        })
        .unwrap_err(),
    );
    assert_eq!(effects(&s), before);
}

#[test]
fn publication_effect_batches_roll_back_when_the_second_id_reaches_the_ceiling() {
    let s = store();
    let request = request(&s);
    seed_effect(&s, i64::MAX - 1);
    let before = effects(&s);
    let incarnation = s.read_source_membership("default").unwrap().unwrap()["incarnation"]
        .as_str()
        .unwrap()
        .to_owned();

    assert_exhausted(
        s.insert_publication_effects(&PublicationEffectsSpec {
            request_id: request,
            revision: None,
            source_id: "default".into(),
            source_incarnation: incarnation,
            worktree_id: None,
            effects: vec![
                QueuedEffect {
                    kind: Some("first".into()),
                    data: Some(json!({})),
                    gated: None,
                },
                QueuedEffect {
                    kind: Some("second".into()),
                    data: Some(json!({})),
                    gated: None,
                },
            ],
        })
        .unwrap_err(),
    );
    assert_eq!(effects(&s), before);
}
