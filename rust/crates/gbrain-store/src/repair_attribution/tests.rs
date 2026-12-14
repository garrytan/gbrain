//! What the attribution fill reads: one batch of version targets reads each version record once, not the whole
//! version history once per target while the write transaction is held. And what it writes: a row that already holds
//! part of an attribution keeps it.

use crate::Store;
use crate::keys;
use crate::pages::{PageInput, PutPageOptions, ReadScope, read_page_by_id};
use crate::persistence::{ClaimStamp, WriteCompletion, WriteRequestInsert};
use crate::test_support::counting_store;
use serde_json::{Value, json};

const PRINCIPAL_NAME: &str = "principal:local_cli:fill-writer";

fn counter_keys() -> Vec<String> {
    vec![PRINCIPAL_NAME.into(), "brain".into()]
}

fn scope() -> ReadScope {
    ReadScope {
        source_id: Some("default".into()),
        ..Default::default()
    }
}

fn put(store: &Store, slug: &str) {
    let input: PageInput = serde_json::from_value(
        json!({ "type": "note", "title": slug, "compiled_truth": slug, "timeline": "" }),
    )
    .unwrap();
    let options: PutPageOptions = serde_json::from_value(json!({})).unwrap();
    store.put_page(slug, &input, &options).unwrap();
}

fn revision(store: &Store, slug: &str) -> Value {
    store.read_page_snapshot(slug, &scope()).unwrap().unwrap()["page"]["knowledge_revision"].clone()
}

/// One committed `put_page` request on `slug` whose outcome names the page's current revision: the one proof of the
/// page and of each version that holds that revision.
fn prove(store: &Store, n: u32, slug: &str) {
    store.lock_persistence_counters(&counter_keys()).unwrap();
    let incarnation =
        store.read_source_membership("default").unwrap().unwrap()["incarnation"].clone();
    let input: WriteRequestInsert = serde_json::from_value(json!({
        "principalKind": "local_cli", "principalId": "fill-writer", "requestId": format!("b0000000-0000-4000-8000-{n:012}"),
        "operation": "put_page", "sourceId": "default", "sourceIncarnation": incarnation, "pageId": null, "slug": slug,
        "worktreeId": null, "topologyGeneration": null, "digest": format!("digest-{n}"), "intent": {}, "authority": {},
        "intentBytes": 10, "terminalReservation": 4096, "targetKind": "page", "protocolVersion": 1,
        "admitterVersion": "v-test", "admitterHostId": null, "counterKeys": counter_keys(), "clientRequestId": null,
        "state": "queued", "deferredRefreshId": null,
    }))
    .unwrap();
    let id = store.insert_write_request(&input).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    store
        .stamp_write_claim(&ClaimStamp {
            id: id.clone(),
            token: "c0000000-0000-4000-8000-0000000000c1".into(),
            lease_ms: 1000.0,
            phase_json: None,
        })
        .unwrap();
    let completion: WriteCompletion = serde_json::from_value(json!({
        "id": id, "state": "committed", "outcome": { "status": "created_or_updated", "revision": revision(store, slug) },
        "errorCode": null, "errorMessage": null, "consumerVersion": "v-consumer",
        "consumerHostId": "d0000000-0000-4000-8000-0000000000d1", "errorDetail": null, "resultBytes": 100,
        "counterKeys": counter_keys(), "intentBytes": 10, "retainedBytes": 0, "terminalReservation": 4096,
        "probePurges": true,
    }))
    .unwrap();
    store.complete_write_row(&completion).unwrap().unwrap();
}

/// A batch of version targets reads the version records once to find its targets and then one record per target:
/// the reads grow with the history plus the batch, not with the history times the batch.
#[test]
fn a_version_fill_batch_reads_the_version_history_once() {
    let (store, kv) = counting_store(&[keys::VERSION]);
    let pages = 8u32;
    for n in 0..pages {
        let slug = format!("notes/p{n}");
        put(&store, &slug);
        store.create_version(&slug, Some("default")).unwrap();
        prove(&store, n + 1, &slug);
    }
    let all = vec!["default".to_string()];
    let targets = store
        .list_proven_attribution_targets("page_versions", &all)
        .unwrap();
    let targets: Vec<i64> = targets
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_i64().unwrap())
        .collect();
    assert_eq!(targets.len(), pages as usize);
    let history = kv.take();
    assert!(
        history >= pages as usize,
        "the target listing reads the history: {history}"
    );
    let filled = store
        .fill_proven_attribution(
            "page_versions",
            &all,
            targets[0],
            targets[targets.len() - 1],
        )
        .unwrap();
    assert_eq!(filled, json!(targets));
    let reads = kv.take();
    assert!(
        reads <= history + targets.len(),
        "a fill of {} targets read {reads} version records; one pass over the history is {history}",
        targets.len()
    );
    assert_eq!(
        store
            .count_unfilled_attribution("page_versions", &all)
            .unwrap(),
        json!(0)
    );
}

/// A page whose revision attribution holds only a principal id (a database import can leave one) is proven and
/// returned as filled, as the statement returns it, but keeps what it held: the stamp trigger keeps the whole old
/// triple while any field of it is set. It stays unfilled, so the next batch lists it again.
#[test]
fn a_page_holding_only_a_principal_id_keeps_it_when_filled() {
    let (store, _kv) = counting_store(&[keys::VERSION]);
    put(&store, "notes/partial");
    put(&store, "notes/bare");
    let id = store
        .read_page_snapshot("notes/partial", &scope())
        .unwrap()
        .unwrap()["page"]["id"]
        .as_u64()
        .unwrap();
    store
        .write(|tx| {
            let mut page = read_page_by_id(&*tx, id)?.unwrap();
            page.revision_receipt.principal_id = Some("importer".into());
            crate::put_json(tx, &keys::page(&page.source_id, &page.slug), &page)
        })
        .unwrap();
    prove(&store, 1, "notes/partial");
    prove(&store, 2, "notes/bare");
    let all = vec!["default".to_string()];
    let count = || store.count_unfilled_attribution("pages", &all).unwrap();
    assert_eq!(count(), json!(2));
    let filled = store
        .fill_proven_attribution("pages", &all, 1, 1_000_000)
        .unwrap();
    assert_eq!(
        filled.as_array().unwrap().len(),
        2,
        "both rows are returned as filled"
    );
    assert_eq!(count(), json!(1), "only the bare page is filled");
    let kept = store
        .write(|tx| read_page_by_id(&*tx, id))
        .unwrap()
        .unwrap();
    assert_eq!(kept.revision_receipt.request_id, None);
    assert_eq!(kept.revision_receipt.principal_kind, None);
    assert_eq!(
        kept.revision_receipt.principal_id.as_deref(),
        Some("importer")
    );
}
