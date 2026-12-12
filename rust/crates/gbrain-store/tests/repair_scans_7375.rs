//! Part 7b 7.3/7.5: the failed-writes scans, the facts-absorb run, the purge tombstone scans and the attribution batch and fill.
//! The three-arm parity file (`test/engine-parity/part7b-7375-r.test.ts`) covers each member end to end; these cases pin what it
//! cannot reach: the three-valued `stale_revision`, the job under a key, key order, and the page-version and already-filled rows.

mod common;

use common::{TempDir, open};
use gbrain_store::Store;
use gbrain_store::error::INVALID_ARGUMENT;
use gbrain_store::jobs::{AdmitSpec, ClaimSpec};
use gbrain_store::pages::{PageInput, PutPageOptions, ReadScope};
use gbrain_store::persistence::{ClaimStamp, WriteCompletion, WriteRequestInsert};
use serde_json::{Value, json};

const TOKEN: &str = "c0000000-0000-4000-8000-0000000000c1";
const HOST: &str = "d0000000-0000-4000-8000-0000000000d1";
const PRINCIPAL_NAME: &str = "principal:local_cli:parity-writer";

fn keys() -> Vec<String> {
    vec![PRINCIPAL_NAME.into(), "brain".into()]
}

fn request_id(n: u32) -> String {
    format!("b0000000-0000-4000-8000-{n:012}")
}

fn incarnation(store: &Store) -> String {
    store.read_source_membership("default").unwrap().unwrap()["incarnation"]
        .as_str()
        .unwrap()
        .to_string()
}

/// A queued request of `operation` on `slug` with `intent`, then (when `done` names a state) settled as the consumer leaves one.
fn request(
    store: &Store,
    n: u32,
    operation: &str,
    slug: &str,
    intent: Value,
    done: Option<(&str, Option<&str>, Option<&str>, Value)>,
) -> String {
    store.lock_persistence_counters(&keys()).unwrap();
    let input: WriteRequestInsert = serde_json::from_value(json!({
        "principalKind": "local_cli", "principalId": "parity-writer", "requestId": request_id(n), "operation": operation,
        "sourceId": "default", "sourceIncarnation": incarnation(store), "pageId": null, "slug": slug, "worktreeId": null,
        "topologyGeneration": null, "digest": format!("digest-{n}"), "intent": intent, "authority": {}, "intentBytes": 10,
        "terminalReservation": 4096, "targetKind": "page", "protocolVersion": 1, "admitterVersion": "v-test",
        "admitterHostId": null, "counterKeys": keys(), "clientRequestId": null, "state": "queued", "deferredRefreshId": null,
    }))
    .unwrap();
    let id = store.insert_write_request(&input).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    if let Some((state, code, message, outcome)) = done {
        let stamp: ClaimStamp = ClaimStamp {
            id: id.clone(),
            token: TOKEN.into(),
            lease_ms: 1000.0,
            phase_json: None,
        };
        store.stamp_write_claim(&stamp).unwrap();
        let completion: WriteCompletion = serde_json::from_value(json!({
            "id": id, "state": state, "outcome": outcome, "errorCode": code, "errorMessage": message, "consumerVersion": "v-consumer",
            "consumerHostId": HOST, "errorDetail": null, "resultBytes": 100, "counterKeys": keys(), "intentBytes": 10,
            "retainedBytes": 0, "terminalReservation": 4096, "probePurges": true,
        }))
        .unwrap();
        store.complete_write_row(&completion).unwrap().unwrap();
    }
    id
}

fn guard() -> Option<(
    &'static str,
    Option<&'static str>,
    Option<&'static str>,
    Value,
)> {
    Some((
        "failed",
        Some("writer_coordinator_required"),
        Some("held"),
        Value::Null,
    ))
}

fn committed(
    outcome: Value,
) -> Option<(
    &'static str,
    Option<&'static str>,
    Option<&'static str>,
    Value,
)> {
    Some(("committed", None, None, outcome))
}

fn put(store: &Store, slug: &str, body: &str) {
    let input: PageInput = serde_json::from_value(
        json!({ "type": "note", "title": slug, "compiled_truth": body, "timeline": "" }),
    )
    .unwrap();
    let options: PutPageOptions = serde_json::from_value(json!({})).unwrap();
    store.put_page(slug, &input, &options).unwrap();
}

fn revision(store: &Store, slug: &str) -> Value {
    let scope = ReadScope {
        source_id: Some("default".into()),
        ..Default::default()
    };
    store.read_page_snapshot(slug, &scope).unwrap().unwrap()["page"]["knowledge_revision"].clone()
}

fn strings(values: &[&str]) -> Vec<String> {
    values.iter().map(|v| v.to_string()).collect()
}

#[test]
fn stale_revision_is_three_valued_like_the_sql_it_replaces() {
    let dir = TempDir::new("scans-stale-revision");
    let store = open(&dir);
    put(&store, "notes/live", "live");
    let live = revision(&store, "notes/live");
    // An expected revision that is not the page's is stale; the page's own is not; a key that is absent is unknown (null) for a live page.
    request(
        &store,
        1,
        "put_page",
        "notes/live",
        json!({ "expected_revision": "not-the-revision" }),
        guard(),
    );
    request(
        &store,
        2,
        "put_page",
        "notes/live",
        json!({ "expected_revision": live }),
        guard(),
    );
    request(
        &store,
        3,
        "put_page",
        "notes/live",
        json!({ "body": "x" }),
        guard(),
    );
    // A value that is not a string is not stale; a page that is gone has no revision, so any expected string is stale and an absent key is false.
    request(
        &store,
        4,
        "put_page",
        "notes/live",
        json!({ "expected_revision": 5 }),
        guard(),
    );
    request(
        &store,
        5,
        "put_page",
        "notes/absent",
        json!({ "expected_revision": "x" }),
        guard(),
    );
    request(&store, 6, "put_page", "notes/absent", json!({}), guard());
    // Only a put_page has a verdict; an owner's put_page is not listed.
    request(
        &store,
        7,
        "remember",
        "people/x",
        json!({ "expected_revision": "x", "entity_slug": "people/x" }),
        guard(),
    );
    request(
        &store,
        8,
        "put_page",
        "notes/live",
        json!({ "kind": "owner", "expected_revision": "x" }),
        guard(),
    );
    let rows = store
        .list_lost_caller_writes(&strings(&["default"]), &strings(&["put_page", "remember"]))
        .unwrap();
    let verdicts: Vec<(String, Value, Value)> = rows
        .as_array()
        .unwrap()
        .iter()
        .map(|r| {
            (
                r["request_id"].as_str().unwrap().to_string(),
                r["stale_revision"].clone(),
                r["unpinned"].clone(),
            )
        })
        .collect();
    assert_eq!(
        verdicts,
        vec![
            (request_id(1), json!(true), json!(false)),
            (request_id(2), json!(false), json!(false)),
            (request_id(3), Value::Null, json!(false)),
            (request_id(4), json!(false), json!(false)),
            (request_id(5), json!(true), json!(false)),
            (request_id(6), json!(false), json!(false)),
            (request_id(7), json!(false), json!(false)),
        ]
    );
}

#[test]
fn failed_write_scans_name_the_requests_of_the_sources_they_are_given() {
    let dir = TempDir::new("scans-failed-write");
    let store = open(&dir);
    let managed = |digest: &str| json!({ "kind": "managed_facts_entity", "inputDigest": digest, "batchKey": "b" });
    request(
        &store,
        1,
        "extract_facts",
        "people/x",
        managed("dig-1"),
        None,
    );
    request(
        &store,
        2,
        "extract_facts",
        "people/y",
        managed("dig-2"),
        None,
    );
    request(
        &store,
        3,
        "extract_facts",
        "people/z",
        json!({ "kind": "other", "inputDigest": "dig-1" }),
        None,
    );
    let listed = |sources: &[&str], digests: &[&str]| {
        store
            .list_fact_extraction_requests(&strings(sources), &strings(digests))
            .unwrap()
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["slug"].as_str().unwrap().to_string())
            .collect::<Vec<_>>()
    };
    assert_eq!(listed(&["default"], &["dig-1"]), vec!["people/x"]);
    assert_eq!(
        listed(&["default"], &["dig-1", "dig-2"]),
        vec!["people/x", "people/y"]
    );
    assert!(listed(&["other"], &["dig-1"]).is_empty());
    assert!(listed(&["default"], &[]).is_empty());
    // A committed span: the later of two writes of one slug, the removal only among the named operations.
    request(
        &store,
        4,
        "put_page",
        "notes/a",
        json!({}),
        committed(json!({ "status": "created_or_updated" })),
    );
    request(
        &store,
        5,
        "delete_page",
        "notes/a",
        json!({}),
        committed(json!({ "status": "soft_deleted" })),
    );
    request(
        &store,
        6,
        "put_page",
        "notes/a",
        json!({}),
        committed(json!({ "status": "created_or_updated" })),
    );
    let spans = store
        .list_committed_slug_spans(
            &strings(&["default"]),
            &strings(&["notes/a", "notes/none"]),
            &strings(&["delete_page"]),
        )
        .unwrap();
    let span = &spans.as_array().unwrap()[0];
    assert_eq!(spans.as_array().unwrap().len(), 1);
    let (removal, write) = (
        span["removal"].as_str().unwrap().parse::<u64>().unwrap(),
        span["write"].as_str().unwrap().parse::<u64>().unwrap(),
    );
    assert!(removal < write, "the removal is the older write: {span}");
    let none = store
        .list_committed_slug_spans(&strings(&["default"]), &strings(&["notes/a"]), &[])
        .unwrap();
    assert_eq!(none.as_array().unwrap()[0]["removal"], Value::Null);
}

fn spec(key: &str, data: Value) -> AdmitSpec {
    serde_json::from_value(json!({
        "insert": { "name": "facts-absorb", "queue": "default", "status": "waiting", "priority": 0, "data": data,
            "max_attempts": 3, "backoff_type": "exponential", "backoff_delay": 1000, "backoff_jitter": 0.2, "on_child_fail": "fail_parent",
            "remove_on_complete": false, "remove_on_fail": false, "idempotency_key": key, "submission_authority": {"version": 1, "kind": "application"} },
        "maxSpawnDepth": 5,
    }))
    .unwrap()
}

#[test]
fn the_facts_absorb_run_is_the_job_under_the_key() {
    let dir = TempDir::new("scans-absorb-run");
    let store = open(&dir);
    assert_eq!(
        store.read_facts_absorb_run("facts-absorb:k").unwrap(),
        Value::Null
    );
    let first = store
        .admit_job(&spec("facts-absorb:k", json!({ "which": "first" })))
        .unwrap();
    let first_id = first.row["id"].as_i64().unwrap();
    let claim: ClaimSpec = serde_json::from_value(json!({
        "lockToken": "tok", "lockDurationMs": 30000, "queue": "default", "names": ["facts-absorb"], "suspectMark": "watchdog_suspect",
        "handlerTimeouts": {}, "handlerLockDurations": {}, "legacySpend": { "groupId": "00000000-0000-4000-8000-000000000001", "capUsd": 5 },
    }))
    .unwrap();
    assert_eq!(
        store.claim_next_job(&claim).unwrap().unwrap()["id"].as_i64(),
        Some(first_id)
    );
    store.complete_job(first_id, "tok", None).unwrap().unwrap();
    // The idempotency key names one job: a second admission under it coalesces onto the first, finished or not, so the run stays the first.
    let second = store
        .admit_job(&spec("facts-absorb:k", json!({ "which": "second" })))
        .unwrap();
    assert_eq!(second.outcome, "coalesced");
    let run = store.read_facts_absorb_run("facts-absorb:k").unwrap();
    assert_eq!(
        run,
        json!({ "status": "completed", "data": { "which": "first" } })
    );
    // Another job name under the key, or another key, is not the run.
    store
        .admit_job(&spec("facts-absorb:other", json!({})))
        .unwrap();
    assert_eq!(
        store.read_facts_absorb_run("facts-absorb:other").unwrap()["data"],
        json!({})
    );
    assert_eq!(
        store.read_facts_absorb_run("facts-absorb:none").unwrap(),
        Value::Null
    );
}

#[test]
fn the_named_tombstone_scans_list_what_names_a_request_in_key_order() {
    let dir = TempDir::new("scans-tombstones");
    let store = open(&dir);
    let fact = |source: &str,
                subject: &str,
                hash: &str,
                request: Option<String>|
     -> gbrain_store::facts::purge_ledger::FactPurgeInsert {
        serde_json::from_value(json!({ "sourceId": source, "visibility": "world", "subject": subject, "factHash": hash, "requestId": request, "actor": null, "reason": null })).unwrap()
    };
    // Inserted out of order: the scan answers by (source, visibility, subject, hash), and leaves out the tombstone that names no request.
    assert!(
        store
            .insert_fact_purge(&fact("default", "*", "h2", Some(request_id(1))))
            .unwrap()
    );
    assert!(
        store
            .insert_fact_purge(&fact("default", "*", "h1", Some(request_id(2))))
            .unwrap()
    );
    assert!(
        store
            .insert_fact_purge(&fact("default", "*", "h0", None))
            .unwrap()
    );
    assert!(
        !store
            .insert_fact_purge(&fact("default", "*", "h1", Some(request_id(3))))
            .unwrap()
    );
    let facts = store.list_named_fact_purge_tombstones().unwrap();
    let hashes: Vec<&str> = facts
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["fact_hash"].as_str().unwrap())
        .collect();
    assert_eq!(hashes, vec!["h1", "h2"]);
    assert_eq!(
        facts[0]["request"],
        json!(request_id(2)),
        "the first tombstone of a fingerprint stays"
    );
    assert!(facts[0]["at"].as_str().unwrap().ends_with("+00"));
    let take = |subject: &str,
                hash: &str,
                request: Option<String>|
     -> gbrain_store::facts::take_purges::TakePurgeInsert {
        serde_json::from_value(json!({ "sourceId": "default", "subject": subject, "claimHash": hash, "requestId": request })).unwrap()
    };
    assert!(
        store
            .insert_take_purge(&take("b", "t1", Some(request_id(4))))
            .unwrap()
    );
    assert!(
        store
            .insert_take_purge(&take("a", "t2", Some(request_id(5))))
            .unwrap()
    );
    assert!(store.insert_take_purge(&take("a", "t3", None)).unwrap());
    let takes = store.list_named_take_purge_tombstones().unwrap();
    assert_eq!(
        takes
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["claim_hash"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["t2", "t1"]
    );
    store
        .record_page_purge(
            "default",
            &strings(&["p2", "p1"]),
            "notes/gone",
            Some(&request_id(6)),
        )
        .unwrap();
    store
        .record_page_purge("default", &strings(&["p0"]), "notes/other", None)
        .unwrap();
    let pages = store.list_named_page_purge_tombstones().unwrap();
    assert_eq!(
        pages
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["content_hash"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["p1", "p2"]
    );
    assert_eq!(pages[0]["slug"], json!("notes/gone"));
    assert!(
        store
            .has_purge_tombstone_for_request(&request_id(5))
            .unwrap()
    );
    assert!(
        store
            .has_purge_tombstone_for_request(&request_id(6))
            .unwrap()
    );
    assert!(
        !store
            .has_purge_tombstone_for_request(&request_id(9))
            .unwrap()
    );
}

#[test]
fn the_attribution_batch_and_fill_cover_pages_versions_and_facts_inside_the_range() {
    let dir = TempDir::new("scans-attribution-fill");
    let store = open(&dir);
    for slug in ["notes/a", "notes/b", "notes/c", "notes/d"] {
        put(&store, slug, slug);
    }
    let id_of = |slug: &str| -> i64 {
        let scope = ReadScope {
            source_id: Some("default".into()),
            ..Default::default()
        };
        store.read_page_snapshot(slug, &scope).unwrap().unwrap()["page"]["id"]
            .as_i64()
            .unwrap()
    };
    store.create_version("notes/a", Some("default")).unwrap();
    store.create_version("notes/c", Some("default")).unwrap();
    // a: one request proves it. b: two requests prove it, so neither does. c: proven, but outside the range asked. d: no request.
    request(
        &store,
        1,
        "put_page",
        "notes/a",
        json!({}),
        committed(
            json!({ "status": "created_or_updated", "revision": revision(&store, "notes/a") }),
        ),
    );
    for n in [2, 3] {
        request(
            &store,
            n,
            "put_page",
            "notes/b",
            json!({}),
            committed(
                json!({ "status": "created_or_updated", "revision": revision(&store, "notes/b") }),
            ),
        );
    }
    request(
        &store,
        4,
        "put_page",
        "notes/c",
        json!({}),
        committed(
            json!({ "status": "created_or_updated", "revision": revision(&store, "notes/c") }),
        ),
    );
    let scope = strings(&["default"]);
    let (a, c) = (id_of("notes/a"), id_of("notes/c"));
    let named = |v: Value| -> Vec<String> {
        v.as_array()
            .unwrap()
            .iter()
            .map(|r| r["slug"].as_str().unwrap().to_string())
            .collect()
    };
    assert_eq!(
        named(
            store
                .list_proven_attribution_batch("pages", &scope, a, a)
                .unwrap()
        ),
        vec!["notes/a"]
    );
    assert_eq!(
        named(
            store
                .list_proven_attribution_batch("pages", &scope, a, c)
                .unwrap()
        ),
        vec!["notes/a", "notes/c"]
    );
    assert!(
        named(
            store
                .list_proven_attribution_batch("pages", &scope, c + 1, c + 100)
                .unwrap()
        )
        .is_empty()
    );
    assert!(
        named(
            store
                .list_proven_attribution_batch("pages", &strings(&["other"]), a, c)
                .unwrap()
        )
        .is_empty()
    );
    assert_eq!(
        store.count_unfilled_attribution("pages", &scope).unwrap(),
        json!(4)
    );
    assert_eq!(
        store
            .fill_proven_attribution("pages", &scope, a, a)
            .unwrap(),
        json!([a])
    );
    assert_eq!(
        store
            .fill_proven_attribution("pages", &scope, a, a)
            .unwrap(),
        json!([])
    );
    assert_eq!(
        store.count_unfilled_attribution("pages", &scope).unwrap(),
        json!(3)
    );
    assert_eq!(
        store
            .fill_proven_attribution("pages", &scope, a, c + 100)
            .unwrap(),
        json!([c])
    );
    assert_eq!(
        store.count_unfilled_attribution("pages", &scope).unwrap(),
        json!(2)
    );
    // The version rows are proven by the same requests, each by the revision it holds, and fill the same way.
    assert_eq!(
        store
            .count_unfilled_attribution("page_versions", &scope)
            .unwrap(),
        json!(2)
    );
    let versions = store
        .list_proven_attribution_targets("page_versions", &scope)
        .unwrap();
    assert_eq!(versions.as_array().unwrap().len(), 2);
    let (low, high) = (versions[0].as_i64().unwrap(), versions[1].as_i64().unwrap());
    assert_eq!(
        store
            .fill_proven_attribution("page_versions", &scope, low, low)
            .unwrap(),
        json!([low])
    );
    assert_eq!(
        store
            .fill_proven_attribution("page_versions", &scope, low, high)
            .unwrap(),
        json!([high])
    );
    assert_eq!(
        store
            .count_unfilled_attribution("page_versions", &scope)
            .unwrap(),
        json!(0)
    );
    // Facts: a remember names the fact it inserted; a fact two requests name, or none, is left alone.
    let facts: gbrain_store::facts::InsertFactsArgs = serde_json::from_value(json!({
        "rows": [{ "fact": "one", "source": "parity" }, { "fact": "two", "source": "parity" }, { "fact": "three", "source": "parity" }], "sourceId": "default",
    })).unwrap();
    let ids = store.insert_facts(&facts).unwrap()["ids"].clone();
    let (one, two) = (ids[0].as_i64().unwrap(), ids[1].as_i64().unwrap());
    request(
        &store,
        11,
        "remember",
        "people/one",
        json!({}),
        committed(json!({ "status": "inserted", "id": one.to_string() })),
    );
    for n in [12, 13] {
        request(
            &store,
            n,
            "remember",
            "people/two",
            json!({}),
            committed(json!({ "status": "superseded", "id": two })),
        );
    }
    let slugs = named(
        store
            .list_proven_attribution_batch("facts", &scope, one, ids[2].as_i64().unwrap())
            .unwrap(),
    );
    assert_eq!(slugs, vec!["people/one"]);
    assert_eq!(
        store
            .fill_proven_attribution("facts", &scope, one, ids[2].as_i64().unwrap())
            .unwrap(),
        json!([one])
    );
    assert_eq!(
        store
            .fill_proven_attribution("facts", &scope, one, ids[2].as_i64().unwrap())
            .unwrap(),
        json!([])
    );
    assert_eq!(
        store.count_unfilled_attribution("facts", &scope).unwrap(),
        json!(2)
    );
    assert_eq!(
        store
            .list_proven_attribution_batch("takes", &scope, 0, 1)
            .unwrap_err()
            .code,
        INVALID_ARGUMENT
    );
    assert_eq!(
        store
            .fill_proven_attribution("takes", &scope, 0, 1)
            .unwrap_err()
            .code,
        INVALID_ARGUMENT
    );
}
