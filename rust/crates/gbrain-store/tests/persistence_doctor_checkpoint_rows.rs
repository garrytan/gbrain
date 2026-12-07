//! The doctor's managed-sync, purge, atom and re-chunk checkpoint reads
//! (`persistence/doctor_checkpoint_rows.rs`): each statement's filters, its ordering and the stamps
//! it reports, over rows written the way the store holds them.

use gbrain_store::env::{Env, uuid_from_bytes};
use gbrain_store::kv::Kv;
use gbrain_store::pages::{PageInput, PutPageOptions};
use gbrain_store::redb_kv::RedbKv;
use gbrain_store::sources::SourceInput;
use gbrain_store::{OpenOptions, Store};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, AtomicU32, AtomicU64, Ordering};

static NEXT: AtomicU32 = AtomicU32::new(0);
const START: i64 = 1_800_000_000_000_000;
const PRODUCER: &str = "chunker-9";

struct Clock {
    now: AtomicI64,
    ids: AtomicU64,
}

impl Env for Clock {
    fn now_micros(&self) -> i64 {
        self.now.load(Ordering::SeqCst)
    }
    fn new_uuid(&self) -> String {
        let n = self.ids.fetch_add(1, Ordering::SeqCst);
        let mut bytes = [0u8; 16];
        bytes[8..].copy_from_slice(&n.to_be_bytes());
        uuid_from_bytes(bytes)
    }
}

fn brain(name: &str) -> (Store, Arc<Clock>) {
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!(
        "doctor-ckp-rows-{name}-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let kv: Arc<dyn Kv> = Arc::new(RedbKv::open_path(&dir.join("records.redb")).unwrap());
    let clock = Arc::new(Clock {
        now: AtomicI64::new(START),
        ids: AtomicU64::new(1),
    });
    let store = Store::open_kv(kv, clock.clone(), OpenOptions::default()).unwrap();
    (store, clock)
}

fn source(s: &Store, id: &str, config: Value) -> String {
    s.upsert_source(&SourceInput {
        id: id.into(),
        config: config.as_object().cloned(),
        ..Default::default()
    })
    .unwrap();
    s.read_source_membership(id).unwrap().unwrap()["incarnation"]
        .as_str()
        .unwrap()
        .to_owned()
}

/// A page of `source`; unsealed when `index` is false. Returns its id and knowledge revision.
fn page(s: &Store, source: &str, slug: &str, hash: &str, index: bool) -> (u64, String) {
    let input: PageInput = serde_json::from_value(json!({
        "type": "note", "title": slug, "compiled_truth": "x", "content_hash": hash,
    }))
    .unwrap();
    let opts: PutPageOptions =
        serde_json::from_value(json!({ "sourceId": source, "index": index })).unwrap();
    let row = s.put_page(slug, &input, &opts).unwrap();
    (
        row["id"].as_u64().unwrap(),
        row["knowledge_revision"].as_str().unwrap().to_owned(),
    )
}

fn put(s: &Store, op: &str, fingerprint: &str, record: Value) {
    s.write_op_checkpoint_record(op, fingerprint, Some(&json!([record])))
        .unwrap();
}

fn fingerprints(rows: &Value) -> Vec<&str> {
    rows.as_array()
        .unwrap()
        .iter()
        .map(|row| {
            row.as_str()
                .unwrap_or_else(|| row["fingerprint"].as_str().unwrap())
        })
        .collect()
}

fn ids(rows: &Value, key: &str) -> Vec<String> {
    rows.as_array()
        .unwrap()
        .iter()
        .map(|row| row[key].as_str().unwrap().to_owned())
        .collect()
}

#[test]
fn purge_parks_list_the_records_whose_tombstone_was_deleted_at_the_recorded_time() {
    let (s, clock) = brain("parks");
    source(&s, "default", json!({}));
    page(&s, "default", "p/b", "h", true);
    page(&s, "default", "p/a", "h", true);
    page(&s, "default", "p/live", "h", true);
    clock.now.store(START + 5, Ordering::SeqCst);
    s.soft_delete_page("p/a", Some("default")).unwrap();
    s.soft_delete_page("p/b", Some("default")).unwrap();
    let deleted = (START + 5).to_string();
    for (fp, slug, at) in [
        ("z", "p/a", deleted.as_str()),
        ("b", "p/b", deleted.as_str()),
        ("stale", "p/b", "1"),
        ("live", "p/live", deleted.as_str()),
        ("gone", "p/never", deleted.as_str()),
    ] {
        put(
            &s,
            "purge",
            fp,
            json!({ "source_id": "default", "slug": slug, "deleted_us": at }),
        );
    }
    let got = s.list_purge_parks("purge").unwrap();
    assert_eq!(fingerprints(&got), ["b", "z"]);
    assert_eq!(got[0]["park"]["slug"], "p/b");
    assert!(
        s.list_purge_parks("other")
            .unwrap()
            .as_array()
            .unwrap()
            .is_empty()
    );
}

#[test]
fn a_cursor_is_unfinished_unless_a_failure_stamped_before_it_names_the_same_fingerprint() {
    let (s, clock) = brain("cursors");
    source(&s, "default", json!({}));
    put(&s, "managed-sync", "done", json!({ "done": true }));
    put(&s, "managed-sync", "open-b", json!({ "done": false }));
    put(&s, "managed-sync", "open-a", json!({}));
    put(&s, "managed-sync-failure", "failed-before", json!({}));
    clock.now.store(START + 10, Ordering::SeqCst);
    put(
        &s,
        "managed-sync",
        "failed-before",
        json!({ "done": "false" }),
    );
    put(&s, "managed-sync", "failed-after", json!({}));
    clock.now.store(START + 20, Ordering::SeqCst);
    put(&s, "managed-sync-failure", "failed-after", json!({}));
    let got = s.list_unfinished_managed_sync_cursors().unwrap();
    // A failure older than its cursor stops listing it; one newer leaves the cursor unfinished.
    assert_eq!(fingerprints(&got), ["failed-after", "open-a", "open-b"]);
}

#[test]
fn pass_stops_are_the_failures_of_live_incarnations_that_have_no_cursor() {
    let (s, clock) = brain("stops");
    let incarnation = source(&s, "default", json!({}));
    source(&s, "other", json!({}));
    let failure = |id: &str, incarnation: &str| json!({ "source_id": id, "source_incarnation": incarnation, "code": "boom" });
    clock.now.store(START + 7, Ordering::SeqCst);
    put(
        &s,
        "managed-sync-failure",
        "b",
        failure("default", &incarnation),
    );
    put(
        &s,
        "managed-sync-failure",
        "a",
        failure("other", &incarnation),
    );
    put(
        &s,
        "managed-sync-failure",
        "stale",
        failure("default", "old"),
    );
    put(
        &s,
        "managed-sync-failure",
        "nosource",
        failure("missing", &incarnation),
    );
    put(
        &s,
        "managed-sync-failure",
        "cursor",
        failure("default", &incarnation),
    );
    put(&s, "managed-sync", "cursor", json!({}));
    let all = s.list_managed_sync_pass_stops(None).unwrap();
    // `other` has its own incarnation, so only `b` and the cursor-less ones of `default` remain.
    assert_eq!(fingerprints(&all), ["b"]);
    assert_eq!(all[0]["failure"]["code"], "boom");
    assert_eq!(all[0]["updated_at"], "2027-01-15T08:00:00.000007Z");
    let scoped = s
        .list_managed_sync_pass_stops(Some(&["other".to_owned()]))
        .unwrap();
    assert!(scoped.as_array().unwrap().is_empty());
}

#[test]
fn backlog_headers_and_checkpoint_blocked_sources_follow_the_unfinished_cursors_of_live_sources() {
    let (s, _) = brain("headers");
    let incarnation = source(&s, "default", json!({}));
    source(&s, "arch", json!({}));
    let zed = source(&s, "zed", json!({}));
    s.archive_source("arch", 24).unwrap();
    let cursor = |id: &str, kind: &str, incarnation: Value| json!({ "sourceId": id, "incarnation": incarnation, "pending": { "intent": { "kind": kind } } });
    put(
        &s,
        "managed-sync",
        "c1",
        cursor("zed", "managed_sync_checkpoint", json!(zed)),
    );
    put(
        &s,
        "managed-sync",
        "c2",
        cursor("default", "managed_sync_checkpoint", Value::Null),
    );
    put(
        &s,
        "managed-sync",
        "c3",
        cursor("default", "other", json!(incarnation)),
    );
    put(
        &s,
        "managed-sync",
        "c4",
        cursor("default", "managed_sync_checkpoint", json!("old")),
    );
    put(
        &s,
        "managed-sync",
        "c5",
        cursor("arch", "managed_sync_checkpoint", Value::Null),
    );
    put(
        &s,
        "managed-sync",
        "c6",
        cursor("missing", "managed_sync_checkpoint", Value::Null),
    );
    let mut done = cursor("zed", "managed_sync_checkpoint", Value::Null);
    done["done"] = json!(true);
    put(&s, "managed-sync", "c7", done);
    let headers = s.list_managed_sync_backlog_headers().unwrap();
    let sources: Vec<_> = headers
        .as_array()
        .unwrap()
        .iter()
        .map(|h| h["sourceId"].as_str().unwrap())
        .collect();
    // c4 is another incarnation, c6 names no source, c7 is done; the archived source still has a backlog.
    assert_eq!(sources, ["zed", "default", "default", "arch"]);
    let blocked = s.list_checkpoint_blocked_sources(None).unwrap();
    assert_eq!(blocked, json!(["default", "zed"]));
    let scoped = s
        .list_checkpoint_blocked_sources(Some(&["zed".to_owned()]))
        .unwrap();
    assert_eq!(scoped, json!(["zed"]));
}

#[test]
fn a_pass_row_reports_its_value_its_write_time_and_the_clock() {
    let (s, clock) = brain("pass");
    let incarnation = source(&s, "default", json!({}));
    source(&s, "arch", json!({}));
    let arch = s.read_source_membership("arch").unwrap().unwrap()["incarnation"]
        .as_str()
        .unwrap()
        .to_owned();
    s.archive_source("arch", 24).unwrap();
    clock.now.store(START + 3, Ordering::SeqCst);
    put(
        &s,
        "pass",
        &format!("default:{incarnation}"),
        json!({ "n": 1 }),
    );
    put(&s, "pass", &format!("arch:{arch}"), json!({ "n": 2 }));
    put(&s, "pass", "other:x", json!({ "n": 3 }));
    clock.now.store(START + 9, Ordering::SeqCst);
    let row = s
        .read_managed_sync_pass_row("pass", &format!("default:{incarnation}"))
        .unwrap();
    assert_eq!(row["value"], json!({ "n": 1 }));
    assert_eq!(row["updated_at"], "2027-01-15T08:00:00.000003Z");
    assert_eq!(row["read_at"], "2027-01-15T08:00:00.000009Z");
    assert_eq!(
        s.read_managed_sync_pass_row("pass", "none").unwrap(),
        Value::Null
    );
    let live = s.list_live_managed_sync_pass_rows("pass", None).unwrap();
    assert_eq!(ids(&live, "source_id"), ["arch", "default"]);
    let scoped = s
        .list_live_managed_sync_pass_rows("pass", Some(&["default".to_owned()]))
        .unwrap();
    assert_eq!(ids(&scoped, "source_id"), ["default"]);
}

fn atom(
    source: &str,
    incarnation: &str,
    request: Option<&str>,
    page_id: u64,
    hash: &str,
    extra: Value,
) -> Value {
    let mut row = json!({
        "held": "true", "sourceId": source, "incarnation": incarnation, "kind": "page",
        "pageId": page_id.to_string(), "contentHash": hash, "failure": "boom", "attempts": 2,
    });
    if let Some(request) = request {
        row["requestId"] = json!(request);
    }
    for (k, v) in extra.as_object().unwrap() {
        row[k] = v.clone();
    }
    row
}

#[test]
fn held_atoms_list_the_oldest_row_of_each_request_unless_the_page_moved_or_a_later_run_completed_it()
 {
    let (s, clock) = brain("atoms");
    let default = source(&s, "default", json!({}));
    let skip = source(&s, "skip", json!({ "role": "storage" }));
    let (a, _) = page(&s, "default", "a/one", "h1", true);
    let (b, _) = page(&s, "default", "a/two", "h2", true);
    let (c, _) = page(&s, "default", "a/three", "h3", true);
    let (d, _) = page(&s, "default", "a/four", "h4", true);
    let (e, _) = page(&s, "skip", "a/five", "h5", true);
    s.soft_delete_page("a/four", Some("default")).unwrap();
    // Oldest first within a request: `late` is rewritten after `early`.
    put(
        &s,
        "managed-atoms",
        "early",
        atom(
            "default",
            &default,
            Some("req-b"),
            a,
            "h1",
            json!({ "failure": "first" }),
        ),
    );
    clock.now.store(START + 1, Ordering::SeqCst);
    put(
        &s,
        "managed-atoms",
        "late",
        atom(
            "default",
            &default,
            Some("req-b"),
            a,
            "h1",
            json!({ "failure": "second" }),
        ),
    );
    put(
        &s,
        "managed-atoms",
        "b",
        atom("default", &default, Some("req-a"), b, "h2", json!({})),
    );
    // No request id: one group, listed last.
    put(
        &s,
        "managed-atoms",
        "n1",
        atom("default", &default, None, c, "h3", json!({})),
    );
    // The page moved on (hash), is a tombstone, or belongs to an excluded role.
    put(
        &s,
        "managed-atoms",
        "moved",
        atom("default", &default, Some("req-m"), b, "other", json!({})),
    );
    put(
        &s,
        "managed-atoms",
        "dead",
        atom("default", &default, Some("req-d"), d, "h4", json!({})),
    );
    put(
        &s,
        "managed-atoms",
        "role",
        atom("skip", &skip, Some("req-r"), e, "h5", json!({})),
    );
    put(
        &s,
        "managed-atoms",
        "old",
        atom("default", "stale", Some("req-i"), a, "h1", json!({})),
    );
    // A non-page atom needs no live page.
    put(
        &s,
        "managed-atoms",
        "doc",
        atom(
            "default",
            &default,
            Some("req-c"),
            0,
            "x",
            json!({ "kind": "doc", "locator": "l/1" }),
        ),
    );
    // A failure-free row completing the same page at the same hash clears the hold; one that failed does not.
    put(
        &s,
        "managed-atoms",
        "r-done",
        atom(
            "default",
            &default,
            Some("req-z"),
            b,
            "h2",
            json!({ "held": "false", "failure": Value::Null }),
        ),
    );
    put(
        &s,
        "managed-atoms",
        "r-fail",
        atom(
            "default",
            &default,
            Some("req-y"),
            a,
            "h1",
            json!({ "held": "false" }),
        ),
    );
    let got = s.list_held_managed_atom_rows(None, "storage").unwrap();
    let requests: Vec<_> = got
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["request_id"].as_str())
        .collect();
    assert_eq!(requests, [Some("req-b"), Some("req-c"), None]);
    assert_eq!(got[0]["failure"], "first");
    assert_eq!(got[0]["attempts"], "2");
    assert_eq!(got[0]["held_at"], "2027-01-15T08:00:00.000000Z");
    let scoped = s
        .list_held_managed_atom_rows(Some(&["skip".to_owned()]), "none")
        .unwrap();
    assert_eq!(scoped.as_array().unwrap().len(), 1);
}

#[test]
fn reseal_holds_name_the_live_unsealed_pages_at_the_held_revision_and_chunker_oldest_first() {
    let (s, _) = brain("reseal");
    source(&s, "default", json!({}));
    source(&s, "other", json!({}));
    let (a, ra) = page(&s, "default", "r/a", "h", false);
    let (b, rb) = page(&s, "default", "r/b", "h", false);
    let (o, ro) = page(&s, "other", "r/o", "h", false);
    let (sealed, rs) = page(&s, "default", "r/sealed", "h", false);
    let (gone, rg) = page(&s, "default", "r/gone", "h", false);
    s.soft_delete_page("r/gone", Some("default")).unwrap();
    s.write_text_projection_seal(
        "r/sealed",
        &gbrain_store::import_members::TextProjectionSeal {
            source_id: "default".into(),
            revision: rs.clone(),
            timeline_text: String::new(),
        },
    )
    .unwrap();
    let hold = |id: u64, revision: &str, producer: &str| json!({ "page_id": id, "revision": revision, "producer": producer });
    for (fp, row) in [
        ("3", hold(o, &ro, PRODUCER)),
        ("2", hold(b, &rb, PRODUCER)),
        ("1", hold(a, &ra, PRODUCER)),
        ("sealed", hold(sealed, &rs, PRODUCER)),
        ("gone", hold(gone, &rg, PRODUCER)),
        ("revision", hold(a, "other", PRODUCER)),
        ("producer", hold(b, &rb, "old-chunker")),
        ("none", hold(999_999, &ra, PRODUCER)),
    ] {
        put(&s, "credential-reseal-hold", fp, row);
    }
    let got = s.list_credential_reseal_hold_rows(PRODUCER, None).unwrap();
    let pages: Vec<u64> = got
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["hold"]["page_id"].as_u64().unwrap())
        .collect();
    assert_eq!(pages, [a, b, o]);
    assert_eq!(got[0]["segmented"], json!(false));
    let scoped = s
        .list_credential_reseal_hold_rows(PRODUCER, Some(&["other".to_owned()]))
        .unwrap();
    assert_eq!(scoped.as_array().unwrap().len(), 1);
}
