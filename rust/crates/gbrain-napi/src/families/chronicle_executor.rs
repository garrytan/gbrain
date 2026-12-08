//! The chronicle executor statements (`chronicleStore()`, `engine-sql/chronicle-executor.ts`): one binding that takes
//! the statement's name and its arguments as a JSON array, in the order of the TypeScript method
//! (rust/docs/store/chronicle-ledger.md, "Executor").

use gbrain_store::Store;
use gbrain_store::chronicle_ledger::{
    ChronicleCampaignQueue, ChronicleCandidates, ChronicleDiscovery, ChronicleFinish,
    ChronicleKeyTuple,
};
use gbrain_store::error::StoreError;
use napi::Env;
use napi::bindgen_prelude::Object;
use napi_derive::napi;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::store_binding::{Brain, required};

fn arg<T: DeserializeOwned>(args: &[Value], at: usize, what: &str) -> Result<T, StoreError> {
    required(args.get(at).cloned().unwrap_or(Value::Null), what)
}

#[napi]
impl Brain {
    /// `chronicleStore().<op>(...args)`: resolves what the statement answers.
    #[napi]
    pub fn chronicle_executor<'env>(
        &self,
        env: &'env Env,
        op: String,
        args: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            let a: Vec<Value> = required(args, "chronicleStore arguments")?;
            statement(s, &op, &a)
        })
    }
}

/// One statement of `chronicleStore()`: its name and its arguments, in the order of the TypeScript method.
fn statement(s: &Store, op: &str, a: &[Value]) -> Result<Value, StoreError> {
    let key = |at: usize| arg::<ChronicleKeyTuple>(a, at, "chronicle row key");
    let text = |at: usize| arg::<String>(a, at, "chronicleStore text argument");
    let texts = |at: usize| arg::<Vec<String>>(a, at, "chronicleStore text list");
    let int = |at: usize| arg::<i64>(a, at, "chronicleStore integer argument");
    // A `$n::integer` parameter: a value past 32 bits is refused, never wrapped onto another number.
    let int32 = |at: usize| {
        int(at).and_then(|v| {
            i32::try_from(v).map_err(|_| {
                StoreError::invalid(format!("value \"{v}\" is out of range for type integer"))
            })
        })
    };
    Ok(match op {
        "queueCampaignRow" => json!(s.chronicle_queue_campaign_row(&arg::<
            ChronicleCampaignQueue,
        >(
            a, 0, "campaign queue"
        )?)?),
        "campaignSpentUsd" => s.chronicle_campaign_spent_usd(&text(0)?)?,
        "failExhaustedCampaignRows" => {
            s.chronicle_fail_exhausted_campaign_rows(int32(0)?)?;
            Value::Null
        }
        "discoveryPages" => {
            json!(s.chronicle_discovery_pages(&arg::<ChronicleDiscovery>(a, 0, "discovery")?)?)
        }
        "candidates" => {
            json!(s.chronicle_candidates(&arg::<ChronicleCandidates>(a, 0, "candidates")?)?)
        }
        "supersedeStaleRows" => {
            s.chronicle_supersede_stale_rows()?;
            Value::Null
        }
        "claim" => {
            json!(s.chronicle_claim(&key(0)?, int(1)?, &text(2)?, int32(3)?)?)
        }
        "setNextAttempt" => {
            s.chronicle_set_next_attempt(&key(0)?, arg::<Option<String>>(a, 1, "next attempt")?)?;
            Value::Null
        }
        "addAttemptCost" => {
            s.chronicle_add_attempt_cost(&key(0)?, arg::<f64>(a, 1, "cost")?, int32(2)?)?;
            Value::Null
        }
        "finish" => {
            s.chronicle_finish(&key(0)?, &arg::<ChronicleFinish>(a, 1, "outcome")?)?;
            Value::Null
        }
        "latestJudged" => s.chronicle_latest_judged(
            &text(0)?,
            int(1)?,
            int32(2)?,
            &text(3)?,
            &texts(4)?,
            &text(5)?,
        )?,
        "inputFailures" => s.chronicle_input_failures(&text(0)?, int(1)?, int32(2)?, &text(3)?)?,
        "liveEventSlugs" => json!(s.chronicle_live_event_slugs(&text(0)?, &text(1)?)?),
        "eventProducers" => {
            json!(s.chronicle_event_producers(&text(0)?, int(1)?, &texts(2)?)?)
        }
        "addAttempt" => json!(s.chronicle_add_attempt(&key(0)?)?),
        "liveEventHashes" => json!(s.chronicle_live_event_hashes(&text(0)?, &texts(1)?)?),
        "livePageId" => s.chronicle_live_page_id(&text(0)?, &text(1)?)?,
        "deleteEventTimeline" => {
            s.chronicle_delete_event_timeline(&text(0)?, &text(1)?)?;
            Value::Null
        }
        "eventTimelineEntry" => s.chronicle_event_timeline_entry(int(0)?, &text(1)?)?,
        "eventDiscriminators" => {
            json!(s.chronicle_event_discriminators(&text(0)?, &texts(1)?)?)
        }
        other => {
            return Err(StoreError::invalid(format!(
                "chronicleStore: unknown statement {other:?}"
            )));
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use gbrain_store::OpenOptions;
    use gbrain_store::pages::{PageInput, PutPageOptions};
    use std::path::PathBuf;

    struct Dir(PathBuf);

    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// A brain with one page and one campaign row for it (`default`, page 1, hash `h`, extractor version 1).
    fn campaign(name: &str) -> (Dir, Store, Value) {
        let dir = Dir(std::env::temp_dir().join(format!("{name}-{}", std::process::id())));
        let _ = std::fs::remove_dir_all(&dir.0);
        std::fs::create_dir_all(&dir.0).unwrap();
        let store = Store::open_dir(&dir.0.join("brain"), OpenOptions::default()).unwrap();
        let page: PageInput =
            serde_json::from_value(json!({ "type": "note", "title": "t", "compiled_truth": "b" }))
                .unwrap();
        let options: PutPageOptions =
            serde_json::from_value(json!({ "sourceId": "default", "index": false })).unwrap();
        let id = store.put_page("notes/a", &page, &options).unwrap()["id"]
            .as_i64()
            .unwrap();
        let queued = statement(
            &store,
            "queueCampaignRow",
            &[json!({
                "sourceId": "default", "pageId": id, "contentHash": "h", "extractorVersion": 1, "slug": "notes/a",
                "campaignId": "c1", "attemptCapUsd": 5.0, "maxAttempts": 3, "pricingPolicy": "p", "maxUsd": 50.0,
                "defaultMaxAttempts": 3,
            })],
        )
        .unwrap();
        assert_eq!(queued, json!(true));
        (dir, store, json!(["default", id, "h", 1]))
    }

    fn spent(store: &Store) -> Value {
        statement(store, "campaignSpentUsd", &[json!("c1")]).unwrap()["usd"].clone()
    }

    #[test]
    fn an_attempt_number_past_a_32_bit_integer_is_refused_and_never_aliases_attempt_one() {
        let (_dir, store, key) = campaign("chronicle-attempt-range");
        statement(
            &store,
            "addAttemptCost",
            &[key.clone(), json!(0.5), json!(1)],
        )
        .unwrap();
        assert_eq!(spent(&store).as_f64(), Some(0.5));
        for attempt in [4_294_967_297_i64, -4_294_967_295, 2_147_483_648] {
            let refused = statement(
                &store,
                "addAttemptCost",
                &[key.clone(), json!(0.75), json!(attempt)],
            )
            .unwrap_err();
            assert!(
                refused.message.contains("out of range"),
                "{attempt}: {refused:?}"
            );
            assert_eq!(
                spent(&store).as_f64(),
                Some(0.5),
                "{attempt} charged nothing"
            );
        }
        // An attempt that is in range is charged, once.
        statement(
            &store,
            "addAttemptCost",
            &[key.clone(), json!(0.75), json!(2)],
        )
        .unwrap();
        assert_eq!(spent(&store).as_f64(), Some(1.25));
    }

    #[test]
    fn every_other_integer_argument_narrowed_to_32_bits_refuses_an_out_of_range_value() {
        let (_dir, store, key) = campaign("chronicle-int-range");
        let big = json!(4_294_967_297_i64);
        let calls = [
            (
                "claim",
                vec![key.clone(), json!(1000), json!("pending"), big.clone()],
            ),
            ("failExhaustedCampaignRows", vec![big.clone()]),
            (
                "latestJudged",
                vec![
                    json!("default"),
                    json!(1),
                    big.clone(),
                    json!("h"),
                    json!([]),
                    json!("x"),
                ],
            ),
            (
                "inputFailures",
                vec![json!("default"), json!(1), big.clone(), json!("h")],
            ),
        ];
        for (op, args) in calls {
            let refused = statement(&store, op, &args).unwrap_err();
            assert!(
                refused.message.contains("out of range"),
                "{op}: {refused:?}"
            );
        }
        // The same calls with an in-range integer still run.
        statement(&store, "failExhaustedCampaignRows", &[json!(3)]).unwrap();
        statement(
            &store,
            "claim",
            &[key, json!(1000), json!("pending"), json!(3)],
        )
        .unwrap();
    }
}
