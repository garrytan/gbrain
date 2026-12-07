//! `queueCampaignRow` writes a ledger row whose `source_id` is a foreign key to `sources`: a source that is not stored is
//! refused (`source_not_found`, checked before the page as the checked upsert does), and nothing is written.

mod common;

use common::{TempDir, open};
use gbrain_store::chronicle_ledger::ChronicleCampaignQueue;
use gbrain_store::chronicle_state::ChronicleRowKey;
use gbrain_store::error::SOURCE_NOT_FOUND;
use gbrain_store::pages::PageInput;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

fn de<T: DeserializeOwned>(v: Value) -> T {
    serde_json::from_value(v).unwrap()
}

fn queue(source: &str, page: i64) -> ChronicleCampaignQueue {
    de(json!({
        "sourceId": source, "pageId": page, "contentHash": "h", "extractorVersion": 2, "slug": "p",
        "campaignId": "c1", "attemptCapUsd": 5.0, "maxAttempts": 3, "pricingPolicy": "p", "maxUsd": 50.0,
        "defaultMaxAttempts": 3,
    }))
}

#[test]
fn queueing_a_campaign_row_for_a_source_that_is_not_stored_is_refused_and_writes_nothing() {
    let dir = TempDir::new("chronicle-campaign-queue");
    let store = open(&dir);
    let input: PageInput = de(
        json!({ "type": "meeting", "title": "p", "compiled_truth": "body", "content_hash": "h" }),
    );
    let page = store.put_page("p", &input, &Default::default()).unwrap()["id"]
        .as_i64()
        .unwrap();

    let refused = store
        .chronicle_queue_campaign_row(&queue("ghost", page))
        .unwrap_err();
    assert_eq!(refused.code, SOURCE_NOT_FOUND, "{refused:?}");
    let key: ChronicleRowKey = de(
        json!({ "sourceId": "ghost", "pageId": page, "contentHash": "h", "extractorVersion": 2 }),
    );
    assert!(
        store.read_chronicle_row(&key).unwrap().is_none(),
        "no row was stored"
    );

    // A stored source still queues, and a page that does not exist is still refused.
    assert!(
        store
            .chronicle_queue_campaign_row(&queue("default", page))
            .unwrap()
    );
    let gone = store
        .chronicle_queue_campaign_row(&queue("default", page + 99))
        .unwrap_err();
    assert_eq!(gone.code, gbrain_store::error::PAGE_NOT_FOUND);
}
