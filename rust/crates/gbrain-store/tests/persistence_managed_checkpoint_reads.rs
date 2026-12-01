//! The managed-sync and checkpoint reads of the persistence doctor
//! (`persistence/managed_checkpoint_reads.rs`): each statement's filters and its order, over the
//! checkpoint, source and page records.

mod memory_env;

use gbrain_store::pages::{PageInput, PutPageOptions};
use gbrain_store::sources::SourceInput;
use memory_env::{Brain, brain};
use serde_json::{Value, json};

fn source(b: &Brain, id: &str, config: Value) -> String {
    let input: SourceInput =
        serde_json::from_value(json!({ "id": id, "name": id, "config": config })).unwrap();
    b.upsert_source(&input).unwrap().incarnation
}

fn page(b: &Brain, source_id: &str, slug: &str, path: Option<&str>) -> i64 {
    let input: PageInput = serde_json::from_value(json!({
        "type": "note", "title": slug, "compiled_truth": "body", "source_path": path,
        "content_hash": format!("hash-{slug}"),
    }))
    .unwrap();
    let options: PutPageOptions = serde_json::from_value(json!({ "sourceId": source_id })).unwrap();
    b.put_page(slug, &input, &options).unwrap()["id"]
        .as_i64()
        .unwrap()
}

fn put(b: &Brain, op: &str, fingerprint: &str, record: Value) {
    b.write_op_checkpoint_record(op, fingerprint, Some(&json!([record])))
        .unwrap();
    b.clock.advance(1_000);
}

fn names(v: &Value, key: &str) -> Vec<String> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|r| r[key].as_str().unwrap().to_owned())
        .collect()
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|r| r.as_str().unwrap().to_owned())
        .collect()
}

#[test]
fn purge_parks_list_the_records_whose_tombstone_stands_as_recorded_by_fingerprint() {
    let b = brain("purge-parks");
    page(&b, "default", "p/b", None);
    page(&b, "default", "p/a", None);
    page(&b, "default", "p/live", None);
    b.soft_delete_page("p/b", Some("default")).unwrap();
    b.soft_delete_page("p/a", Some("default")).unwrap();
    // The tombstone's microsecond epoch is what the record must name.
    let us = b.clock.now().to_string();
    put(
        &b,
        "park",
        "k2",
        json!({ "source_id": "default", "slug": "p/b", "deleted_us": us }),
    );
    put(
        &b,
        "park",
        "k1",
        json!({ "source_id": "default", "slug": "p/a", "deleted_us": us }),
    );
    put(
        &b,
        "park",
        "k3",
        json!({ "source_id": "default", "slug": "p/live", "deleted_us": us }),
    );
    put(
        &b,
        "park",
        "k4",
        json!({ "source_id": "default", "slug": "p/a", "deleted_us": "1" }),
    );
    put(
        &b,
        "park",
        "k5",
        json!({ "source_id": "default", "slug": "p/ghost", "deleted_us": us }),
    );
    put(
        &b,
        "other",
        "k0",
        json!({ "source_id": "default", "slug": "p/a", "deleted_us": us }),
    );
    let rows = b.list_purge_parks("park").unwrap();
    assert_eq!(names(&rows, "fingerprint"), ["k1", "k2"]);
    assert_eq!(rows[0]["park"]["slug"], json!("p/a"));
}

#[test]
fn unfinished_cursors_drop_the_finished_and_those_behind_an_older_failure_row() {
    let b = brain("cursors");
    put(
        &b,
        "managed-sync",
        "c-done",
        json!({ "sourceId": "a", "done": true }),
    );
    put(
        &b,
        "managed-sync",
        "c-open",
        json!({ "sourceId": "a", "done": false }),
    );
    put(
        &b,
        "managed-sync-failure",
        "c-behind",
        json!({ "source_id": "a" }),
    );
    put(&b, "managed-sync", "c-behind", json!({ "sourceId": "a" }));
    put(&b, "managed-sync", "c-ahead", json!({ "sourceId": "a" }));
    put(
        &b,
        "managed-sync-failure",
        "c-ahead",
        json!({ "source_id": "a" }),
    );
    put(
        &b,
        "managed-sync",
        "c-a",
        json!({ "sourceId": "a", "done": "no" }),
    );
    let got = b.list_unfinished_managed_sync_cursors().unwrap();
    assert_eq!(strings(&got), ["c-a", "c-ahead", "c-open"]);
}

#[test]
fn pass_stops_keep_failure_rows_of_live_incarnations_that_have_no_cursor() {
    let b = brain("stops");
    let inc_a = source(&b, "alpha", json!({}));
    let inc_b = source(&b, "bravo", json!({}));
    let stop = |fp: &str, id: &str, inc: &str| {
        put(
            &b,
            "managed-sync-failure",
            fp,
            json!({ "source_id": id, "source_incarnation": inc, "code": "x" }),
        );
    };
    stop("s-a", "alpha", &inc_a);
    stop("s-b", "bravo", &inc_b);
    stop("s-old", "alpha", "00000000-0000-4000-8000-000000000001");
    stop("s-ghost", "ghost", &inc_a);
    stop("s-cursor", "alpha", &inc_a);
    put(
        &b,
        "managed-sync",
        "s-cursor",
        json!({ "sourceId": "alpha" }),
    );
    let all = b.list_managed_sync_pass_stops(None).unwrap();
    assert_eq!(names(&all, "fingerprint"), ["s-a", "s-b"]);
    assert_eq!(all[0]["failure"]["code"], json!("x"));
    assert!(all[0]["updated_at"].as_str().unwrap().ends_with('Z'));
    let scoped = b
        .list_managed_sync_pass_stops(Some(&["bravo".to_owned()]))
        .unwrap();
    assert_eq!(names(&scoped, "fingerprint"), ["s-b"]);
    assert!(
        b.list_managed_sync_pass_stops(Some(&[]))
            .unwrap()
            .as_array()
            .unwrap()
            .is_empty()
    );
}

#[test]
fn backlog_headers_and_checkpoint_blockers_follow_the_source_and_its_incarnation() {
    let b = brain("headers");
    let inc = source(&b, "alpha", json!({}));
    source(&b, "bravo", json!({}));
    source(&b, "gone", json!({}));
    b.archive_source("gone", 24).unwrap();
    let at_checkpoint = json!({ "intent": { "kind": "managed_sync_checkpoint" } });
    put(
        &b,
        "managed-sync",
        "1",
        json!({ "sourceId": "alpha", "incarnation": inc, "pending": { "intent": at_checkpoint["intent"] } }),
    );
    put(&b, "managed-sync", "2", json!({ "sourceId": "bravo" }));
    put(
        &b,
        "managed-sync",
        "3",
        json!({ "sourceId": "bravo", "incarnation": "stale" }),
    );
    put(
        &b,
        "managed-sync",
        "4",
        json!({ "sourceId": "unregistered" }),
    );
    put(
        &b,
        "managed-sync",
        "5",
        json!({ "sourceId": "alpha", "incarnation": inc, "done": true }),
    );
    put(
        &b,
        "managed-sync",
        "6",
        json!({ "sourceId": "gone", "pending": { "intent": at_checkpoint["intent"] } }),
    );
    put(
        &b,
        "managed-sync",
        "7",
        json!({ "sourceId": "bravo", "pending": { "intent": { "kind": "other" } } }),
    );
    let headers = b.list_managed_sync_backlog_headers().unwrap();
    assert_eq!(
        names(&headers, "sourceId"),
        ["alpha", "bravo", "gone", "bravo"]
    );
    assert_eq!(
        strings(&b.list_checkpoint_blocked_sources(None).unwrap()),
        ["alpha"]
    );
    assert_eq!(
        strings(
            &b.list_checkpoint_blocked_sources(Some(&["alpha".to_owned()]))
                .unwrap()
        ),
        ["alpha"]
    );
    assert!(
        b.list_checkpoint_blocked_sources(Some(&["bravo".to_owned()]))
            .unwrap()
            .as_array()
            .unwrap()
            .is_empty()
    );
}

#[test]
fn pass_rows_are_read_singly_and_by_live_incarnation() {
    let b = brain("pass-rows");
    let inc_a = source(&b, "alpha", json!({}));
    let inc_b = source(&b, "bravo", json!({}));
    put(&b, "pass", &format!("bravo:{inc_b}"), json!({ "n": 2 }));
    put(&b, "pass", &format!("alpha:{inc_a}"), json!({ "n": 1 }));
    put(&b, "pass", "alpha:stale", json!({ "n": 0 }));
    let one = b
        .read_managed_sync_pass_row("pass", &format!("alpha:{inc_a}"))
        .unwrap();
    assert_eq!(one["value"], json!({ "n": 1 }));
    assert!(one["updated_at"].as_str().unwrap().ends_with('Z'));
    assert!(one["read_at"].as_str().unwrap().ends_with('Z'));
    assert!(
        b.read_managed_sync_pass_row("pass", "alpha:none")
            .unwrap()
            .is_null()
    );
    let live = b.list_live_managed_sync_pass_rows("pass", None).unwrap();
    assert_eq!(names(&live, "source_id"), ["alpha", "bravo"]);
    assert_eq!(live[1]["value"], json!({ "n": 2 }));
    let scoped = b
        .list_live_managed_sync_pass_rows("pass", Some(&["bravo".to_owned()]))
        .unwrap();
    assert_eq!(names(&scoped, "source_id"), ["bravo"]);
}

#[test]
fn held_atoms_keep_the_earliest_row_of_each_request_unless_the_content_completed() {
    let b = brain("held-atoms");
    let inc = source(&b, "atoms", json!({}));
    let vault_inc = source(&b, "vault", json!({ "role": "storage_manifest" }));
    let live = page(&b, "atoms", "a/live", None);
    let gone = page(&b, "atoms", "a/gone", None);
    b.soft_delete_page("a/gone", Some("atoms")).unwrap();
    let held = |request: &str, kind: &str, key: Value, hash: &str, over: Value| {
        let mut r = json!({
            "sourceId": "atoms", "incarnation": inc, "requestId": request, "kind": kind,
            "locator": format!("loc-{request}"), "pageId": Value::Null, "contentHash": hash,
            "failure": "extractor_unavailable", "attempts": 3, "held": true,
        });
        if kind == "page" {
            r["pageId"] = key;
        } else {
            r["locator"] = key;
        }
        for (k, v) in over.as_object().unwrap() {
            r[k] = v.clone();
        }
        r
    };
    let live_hash = "hash-a/live".to_owned();
    put(
        &b,
        "managed-atoms",
        "r-live",
        held(
            "req-live",
            "page",
            json!(live.to_string()),
            &live_hash,
            json!({}),
        ),
    );
    put(
        &b,
        "managed-atoms",
        "r-t",
        held("req-t", "transcript", json!("s/a"), "h-a", json!({})),
    );
    put(
        &b,
        "managed-atoms",
        "r-twice-1",
        held(
            "req-twice",
            "transcript",
            json!("s/t"),
            "h-t",
            json!({ "attempts": 3 }),
        ),
    );
    put(
        &b,
        "managed-atoms",
        "r-twice-2",
        held(
            "req-twice",
            "transcript",
            json!("s/t"),
            "h-t",
            json!({ "attempts": 4 }),
        ),
    );
    put(
        &b,
        "managed-atoms",
        "r-moved",
        held(
            "req-moved",
            "page",
            json!(live.to_string()),
            "older",
            json!({}),
        ),
    );
    put(
        &b,
        "managed-atoms",
        "r-gone",
        held("req-gone", "page", json!(gone.to_string()), "h", json!({})),
    );
    put(
        &b,
        "managed-atoms",
        "r-done-h",
        held("req-done", "transcript", json!("s/b"), "h-b", json!({})),
    );
    put(
        &b,
        "managed-atoms",
        "r-done-c",
        held(
            "req-done-c",
            "transcript",
            json!("s/b"),
            "h-b",
            json!({ "failure": Value::Null, "held": false }),
        ),
    );
    put(
        &b,
        "managed-atoms",
        "r-old-inc",
        held(
            "req-old",
            "transcript",
            json!("s/o"),
            "h-o",
            json!({ "incarnation": "stale" }),
        ),
    );
    put(
        &b,
        "managed-atoms",
        "r-vault",
        held(
            "req-vault",
            "transcript",
            json!("s/v"),
            "h-v",
            json!({ "sourceId": "vault", "incarnation": vault_inc }),
        ),
    );
    let rows = b
        .list_held_managed_atom_rows(None, "storage_manifest")
        .unwrap();
    assert_eq!(
        names(&rows, "request_id"),
        ["req-live", "req-t", "req-twice"]
    );
    assert_eq!(rows[2]["attempts"], json!("3"));
    assert_eq!(rows[0]["locator"], json!("loc-req-live"));
    assert_eq!(rows[0]["failure"], json!("extractor_unavailable"));
    assert!(rows[0]["held_at"].as_str().unwrap().ends_with('Z'));
    let vault = b
        .list_held_managed_atom_rows(Some(&["vault".to_owned()]), "none")
        .unwrap();
    assert_eq!(names(&vault, "request_id"), ["req-vault"]);
    assert!(
        b.list_held_managed_atom_rows(Some(&["vault".to_owned()]), "storage_manifest")
            .unwrap()
            .as_array()
            .unwrap()
            .is_empty()
    );
}
