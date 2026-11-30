//! The managed writer guard (`write_scope.rs`): each refusal the SQL trigger raises, the
//! coordinator's own writes, the exemptions, the lease fence and the re-check on every run.

use super::*;
use crate::error::MANAGED_WRITER_GUARD;
use crate::jobs::{LockAcquire, LockHolder};
use crate::pages::{PageInput, PutPageOptions};
use crate::sources::SourceInput;
use crate::test_support::{occ_store, store};
use crate::timeline::{AddTimelineOptions, TimelineInput};
use crate::{Store, get_json};

const HOLDER_A: &str = "7c1e2a9e-5b3f-4d0a-9e61-0000000000a1";
const HOLDER_B: &str = "7c1e2a9e-5b3f-4d0a-9e61-0000000000b2";
const LOCK: &str = "gbrain-sync:default";

fn set(s: &Store, pairs: &[(&str, &str)]) {
    let names: Vec<String> = pairs.iter().map(|(n, _)| (*n).to_string()).collect();
    let values: Vec<String> = pairs.iter().map(|(_, v)| (*v).to_string()).collect();
    s.apply_write_trust(&names, &values).unwrap();
}

/// A managed brain with the `default` source and the git-canonical source `gitsrc`.
fn managed(s: Store) -> Store {
    let mut config = serde_json::Map::new();
    config.insert("canonical".into(), json!("git"));
    s.upsert_source(&SourceInput {
        id: "gitsrc".into(),
        config: Some(config),
        ..SourceInput::default()
    })
    .unwrap();
    s.set_brain_enabled(true).unwrap();
    s
}

fn page(title: &str) -> PageInput {
    PageInput {
        page_type: "note".into(),
        title: title.into(),
        compiled_truth: format!("{title} body"),
        ..PageInput::default()
    }
}

fn put(s: &Store, slug: &str, source: &str, title: &str) -> Result<serde_json::Value> {
    let options = PutPageOptions {
        source_id: Some(source.into()),
        ..PutPageOptions::default()
    };
    s.put_page(slug, &page(title), &options)
}

/// The refusal's JSON message, parsed.
fn refused(err: StoreError) -> Value {
    assert_eq!(err.code, MANAGED_WRITER_GUARD, "{err:?}");
    serde_json::from_str(&err.message).unwrap()
}

fn page_record(s: &Store, source: &str, slug: &str) -> Option<Value> {
    get_json::<Value>(
        &*s.read().unwrap(),
        &keys::text(keys::PAGE, &[source, slug]),
    )
    .unwrap()
}

fn acquire(s: &Store) {
    let taken = s
        .acquire_cycle_lock(
            LOCK,
            &LockAcquire {
                holder_pid: 1,
                holder_host: None,
                acquisition_token: HOLDER_A.into(),
                ttl_minutes: 5.0,
                steal_grace_seconds: 0.0,
            },
        )
        .unwrap();
    assert!(taken.is_some());
}

fn release(s: &Store) {
    assert!(
        s.release_cycle_lock(
            LOCK,
            &LockHolder {
                holder_pid: 1,
                acquisition_token: HOLDER_A.into(),
                ttl_minutes: None,
                max_age_seconds: None,
            },
        )
        .unwrap()
    );
}

#[test]
fn a_page_rewrite_is_refused_as_the_upserts_insert() {
    let s = managed(store());
    set(&s, &[(WRITE_SOURCES, r#"["default"]"#)]);
    put(&s, "a", "default", "A").unwrap();
    s.clear_write_trust();
    // Postgres runs the BEFORE INSERT trigger of `INSERT ... ON CONFLICT DO UPDATE` first.
    let body = refused(put(&s, "a", "default", "Changed").unwrap_err());
    assert_eq!(
        body["detail"],
        json!(
            r#"{"op": "INSERT", "allowed": [], "old_source": null, "relationship": "different_source", "target_source": "default"}"#
        )
    );
}

#[test]
fn a_classic_brain_writes_with_no_scope() {
    let s = store();
    put(&s, "a", "default", "A").unwrap();
    assert!(page_record(&s, "default", "a").is_some());
}

#[test]
fn an_unmanaged_writer_is_refused_with_the_triggers_text_and_nothing_is_written() {
    let s = managed(store());
    let body = refused(put(&s, "a", "default", "A").unwrap_err());
    assert_eq!(
        body,
        json!({
            "message": "writer_coordinator_required: canonical writer must use the persistence coordinator",
            "table": "pages",
            "constraint": "managed_writer_guard:allowlist",
            "detail": r#"{"op": "INSERT", "allowed": [], "old_source": null, "relationship": "different_source", "target_source": "default"}"#,
        })
    );
    assert!(page_record(&s, "default", "a").is_none());
}

#[test]
fn the_coordinators_own_writes_pass() {
    let s = managed(store());
    set(&s, &[(WRITE_SOURCES, r#"["default"]"#)]);
    put(&s, "a", "default", "A").unwrap();
    put(&s, "a", "default", "A2").unwrap();
    s.add_tag("a", "t", Some("default")).unwrap();
    s.add_timeline_entry(
        "a",
        &TimelineInput {
            date: Some("2026-01-02".into()),
            summary: Some("met".into()),
            ..TimelineInput::default()
        },
        &AddTimelineOptions::default(),
    )
    .unwrap();
    assert_eq!(
        page_record(&s, "default", "a").unwrap()["title"],
        json!("A2")
    );
}

#[test]
fn a_scope_of_another_source_names_the_allowed_list() {
    let s = managed(store());
    set(&s, &[(WRITE_SOURCES, r#"["wiki"]"#)]);
    let body = refused(put(&s, "a", "default", "A").unwrap_err());
    assert_eq!(
        body["detail"],
        json!(
            r#"{"op": "INSERT", "allowed": ["wiki"], "old_source": null, "relationship": "different_source", "target_source": "default"}"#
        )
    );
}

#[test]
fn a_tag_or_timeline_change_is_refused_as_its_own_table() {
    let s = managed(store());
    set(&s, &[(WRITE_SOURCES, r#"["default"]"#)]);
    put(&s, "a", "default", "A").unwrap();
    set(&s, &[(WRITE_SOURCES, "")]);
    let tag = refused(s.add_tag("a", "t", Some("default")).unwrap_err());
    assert_eq!(tag["table"], json!("tags"));
    assert!(
        tag["detail"]
            .as_str()
            .unwrap()
            .contains(r#""op": "INSERT""#)
    );
    let entry = refused(
        s.add_timeline_entry(
            "a",
            &TimelineInput {
                date: Some("2026-01-02".into()),
                summary: Some("met".into()),
                ..TimelineInput::default()
            },
            &AddTimelineOptions::default(),
        )
        .unwrap_err(),
    );
    assert_eq!(entry["table"], json!("timeline_entries"));
}

#[test]
fn a_git_canonical_source_needs_the_git_protocol() {
    let s = managed(store());
    set(&s, &[(WRITE_SOURCES, r#"["gitsrc"]"#)]);
    let body = refused(put(&s, "a", "gitsrc", "A").unwrap_err());
    assert_eq!(
        body["message"],
        json!(
            "git_protocol_required: this source is git-canonical and the writer does not declare the git protocol"
        )
    );
    assert_eq!(body["constraint"], json!("git_canonical_fence:mutation"));
    assert_eq!(
        body["detail"],
        json!(r#"{"op": "INSERT", "old_source": null, "target_source": "gitsrc"}"#)
    );
    set(&s, &[(GIT_PROTOCOL, "1")]);
    put(&s, "a", "gitsrc", "A").unwrap();
}

#[test]
fn a_source_topology_change_needs_the_flag_or_a_grant() {
    let s = managed(store());
    set(&s, &[(WRITE_SOURCES, r#"["wiki"]"#)]);
    let add = || {
        s.upsert_source(&SourceInput {
            id: "wiki".into(),
            ..SourceInput::default()
        })
    };
    let body = refused(add().unwrap_err());
    assert_eq!(body["table"], json!("sources"));
    assert_eq!(body["constraint"], json!("managed_writer_guard:topology"));
    assert_eq!(
        body["message"],
        json!(
            "writer_coordinator_required: source topology must be drained and changed through writer administration"
        )
    );
    assert_eq!(
        body["detail"],
        json!(
            r#"{"op": "INSERT", "old_source": null, "relationship": "topology_outside_administration", "target_source": "wiki"}"#
        )
    );
    {
        let _granted = grant::topology_change();
        add().unwrap();
    }
    assert!(!grant::topology());
    s.upsert_source(&SourceInput {
        id: "wiki2".into(),
        ..SourceInput::default()
    })
    .unwrap_err();
    set(&s, &[(TOPOLOGY_CHANGE, "on")]);
    s.upsert_source(&SourceInput {
        id: "wiki2".into(),
        ..SourceInput::default()
    })
    .unwrap();
}

/// Rewrites the stored record at `key` with `f` in one store write.
fn rewrite(s: &Store, key: &[u8], f: impl Fn(&mut Value)) -> Result<()> {
    s.write(|tx| {
        let mut row = get_json::<Value>(&*tx, key)?.unwrap();
        f(&mut row);
        crate::put_json(tx, key, &row)
    })
}

#[test]
fn a_source_checkpoint_needs_its_source_in_scope() {
    let s = managed(store());
    let key = keys::text(keys::SOURCE, &["default"]);
    let body = refused(rewrite(&s, &key, |row| row["last_commit"] = json!("abc")).unwrap_err());
    assert_eq!(body["constraint"], json!("managed_writer_guard:checkpoint"));
    assert_eq!(
        body["detail"],
        json!(
            r#"{"op": "UPDATE", "allowed": [], "old_source": "default", "relationship": "checkpoint_outside_owner", "target_source": "default"}"#
        )
    );
    set(&s, &[(WRITE_SOURCES, r#"["default"]"#)]);
    rewrite(&s, &key, |row| row["last_commit"] = json!("abc")).unwrap();
    // An unguarded field passes with no scope at all.
    set(&s, &[(WRITE_SOURCES, "")]);
    rewrite(&s, &key, |row| row["name"] = json!("renamed")).unwrap();
}

#[test]
fn a_projection_only_fact_or_take_update_passes_and_a_content_change_is_refused() {
    let s = managed(store());
    set(&s, &[(WRITE_SOURCES, r#"["default"]"#)]);
    let pid = put(&s, "a", "default", "A").unwrap()["id"]
        .as_u64()
        .unwrap();
    let fact = crate::facts::fact_key(1);
    let take = [vec![keys::TAKE, 0x01], 1u64.to_be_bytes().to_vec()].concat();
    s.write(|tx| {
        crate::put_json(tx, &fact, &json!({"source_id": "default", "fact": "x", "embedding": null}))?;
        crate::put_json(
            tx,
            &take,
            &json!({"page_id": pid, "claim": "y", "updated_at_us": 1, "trust": {"trust_tier": "user", "write_origin": null}}),
        )
    })
    .unwrap();
    set(&s, &[(WRITE_SOURCES, "")]);
    rewrite(&s, &fact, |row| row["embedding"] = json!([0.5])).unwrap();
    rewrite(&s, &take, |row| {
        row["updated_at_us"] = json!(2);
        row["trust"]["write_origin"] = json!({"kind": "tool"});
    })
    .unwrap();
    let f = refused(rewrite(&s, &fact, |row| row["fact"] = json!("z")).unwrap_err());
    assert_eq!(f["table"], json!("facts"));
    let t = refused(rewrite(&s, &take, |row| row["claim"] = json!("w")).unwrap_err());
    assert_eq!(t["table"], json!("takes"));
    assert!(
        t["detail"]
            .as_str()
            .unwrap()
            .contains(r#""target_source": "default""#)
    );
}

#[test]
fn an_alias_or_segment_row_takes_its_source_from_the_key() {
    let s = managed(store());
    let alias = [vec![keys::ALIAS, 0x01], b"default\0old".to_vec()].concat();
    let body = refused(s.write(|tx| tx.put(&alias, b"x")).unwrap_err());
    assert_eq!(body["table"], json!("slug_aliases"));
    assert!(
        body["detail"]
            .as_str()
            .unwrap()
            .contains(r#""target_source": "default""#)
    );
    let segment = [vec![keys::PAGE_BODY, 0x01], b"default\0hash".to_vec()].concat();
    let body = refused(s.write(|tx| tx.put(&segment, b"text")).unwrap_err());
    assert_eq!(body["table"], json!("page_segment_texts"));
    set(&s, &[(WRITE_SOURCES, r#"["default"]"#)]);
    s.write(|tx| {
        tx.put(&alias, b"x")?;
        tx.put(&segment, b"text")
    })
    .unwrap();
}

#[test]
fn an_identical_put_and_an_unguarded_key_pass() {
    let s = managed(store());
    set(&s, &[(WRITE_SOURCES, r#"["default"]"#)]);
    put(&s, "a", "default", "A").unwrap();
    set(&s, &[(WRITE_SOURCES, "")]);
    let key = keys::text(keys::PAGE, &["default", "a"]);
    s.write(|tx| {
        let same = tx.get(&key)?.unwrap();
        tx.put(&key, &same)?;
        tx.put(&keys::text(keys::CONFIG, &["unguarded"]), b"1")
    })
    .unwrap();
}

#[test]
fn write_sources_that_is_not_json_is_kept_and_a_guarded_write_reads_no_source() {
    // `set_config` keeps any text; the trigger raises `22P02` at its `::jsonb` cast, and the
    // store refuses the same write with `allowed: []`. An unmanaged brain never reads it.
    let plain = store();
    set(&plain, &[(WRITE_SOURCES, "default,notes")]);
    put(&plain, "a", "default", "A").unwrap();
    let s = managed(store());
    set(&s, &[(WRITE_SOURCES, "default,notes")]);
    assert_eq!(
        s.read_write_trust(&[WRITE_SOURCES.into()]).unwrap(),
        vec![Some("default,notes".to_string())]
    );
    let body = refused(put(&s, "a", "default", "A").unwrap_err());
    assert_eq!(body["constraint"], json!("managed_writer_guard:allowlist"));
    assert!(
        body["detail"]
            .as_str()
            .unwrap()
            .contains(r#""allowed": [], "old_source": null, "relationship": "different_source""#)
    );
    assert_eq!(page_record(&s, "default", "a"), None);
}

#[test]
fn an_object_or_string_scope_reads_as_jsonb_containment() {
    let scope = |text: &str| WriteScope::new([Some(text), None, None], vec![], 0);
    assert!(scope(r#"{"default": 1}"#).allows("default"));
    assert!(scope(r#""default""#).allows("default"));
    assert!(!scope(r#"[1, "wiki"]"#).allows("default"));
    assert!(!scope("").allows("default"));
}

#[test]
fn a_fence_the_transaction_passed_holds_while_the_lock_is_live() {
    let s = managed(store());
    acquire(&s);
    let tx = s.begin_transaction(false).unwrap();
    let rows = tx
        .sync_store_rows("lease_fence", &[json!(LOCK), json!(HOLDER_A)])
        .unwrap();
    assert_eq!(rows, json!([{ "?column?": 1 }]));
    assert_eq!(tx.write_context.scope(|| 0).fences.len(), 1);
    set(&tx, &[(WRITE_SOURCES, r#"["default"]"#)]);
    put(&tx, "a", "default", "A").unwrap();
    tx.clear_write_trust();
    assert!(tx.write_context.scope(|| 0).fences.is_empty());
    tx.commit_transaction().unwrap();
    assert!(page_record(&s, "default", "a").is_some());
}

#[test]
fn a_fence_that_does_not_match_records_nothing() {
    let s = managed(store());
    acquire(&s);
    let tx = s.begin_transaction(false).unwrap();
    let rows = tx
        .sync_store_rows(
            "lease_fence",
            &[json!(LOCK), json!("7c1e2a9e-5b3f-4d0a-9e61-0000000000ff")],
        )
        .unwrap();
    assert_eq!(rows, json!([]));
    assert!(tx.write_context.scope(|| 0).fences.is_empty());
    tx.commit_transaction().unwrap();
}

#[test]
fn a_stale_fence_is_refused_lease_lost_and_nothing_is_written() {
    let s = managed(store());
    set(&s, &[(WRITE_SOURCES, r#"["default"]"#)]);
    acquire(&s);
    s.write_context
        .record_fence(LOCK, &HOLDER_A.to_uppercase(), 0);
    put(&s, "a", "default", "A").unwrap();
    release(&s);
    let err = put(&s, "b", "default", "B").unwrap_err();
    assert_eq!(err.code, LEASE_LOST);
    assert_eq!(err.message, LOCK);
    assert!(page_record(&s, "default", "b").is_none());
    // Another holder's lock is a lost lease too.
    s.acquire_cycle_lock(
        LOCK,
        &LockAcquire {
            holder_pid: 2,
            holder_host: None,
            acquisition_token: HOLDER_B.into(),
            ttl_minutes: 5.0,
            steal_grace_seconds: 0.0,
        },
    )
    .unwrap()
    .unwrap();
    assert_eq!(put(&s, "b", "default", "B").unwrap_err().code, LEASE_LOST);
}

#[test]
fn a_classic_brain_still_checks_the_lease() {
    let s = store();
    acquire(&s);
    s.write_context.record_fence(LOCK, HOLDER_A, 0);
    release(&s);
    assert_eq!(put(&s, "a", "default", "A").unwrap_err().code, LEASE_LOST);
}

/// Runs a write on `s` whose first attempt changes the world through `between` and then loses a
/// conflict on `contended`, so the store runs it again.
fn retried_put(s: &Store, contended: &[u8], between: impl Fn()) -> (Result<()>, u32) {
    let mut attempts = 0;
    let out = s.write(|tx| {
        attempts += 1;
        tx.get(contended)?;
        crate::pages::put_page_in(tx, &*s.env, "r", &page("R"), &PutPageOptions::default())?;
        // The first attempt passed both checks; the world changes before it commits.
        if attempts == 1 {
            between();
        }
        Ok(())
    });
    (out, attempts)
}

#[test]
fn a_retried_run_reads_the_lease_again() {
    let s = managed(occ_store());
    set(&s, &[(WRITE_SOURCES, r#"["default"]"#)]);
    acquire(&s);
    s.write_context.record_fence(LOCK, HOLDER_A, 0);
    let (out, attempts) = retried_put(&s, &crate::jobs::lock_key(LOCK), || release(&s));
    assert_eq!(attempts, 2);
    assert_eq!(out.unwrap_err().code, LEASE_LOST);
    assert!(page_record(&s, "default", "r").is_none());
}

#[test]
fn a_retried_run_reads_the_scope_again() {
    let s = managed(occ_store());
    set(&s, &[(WRITE_SOURCES, r#"["default"]"#)]);
    let contended = keys::text(keys::CONFIG, &["contended"]);
    let (out, attempts) = retried_put(&s, &contended, || {
        set(&s, &[(WRITE_SOURCES, "")]);
        s.write(|tx| tx.put(&contended, b"1")).unwrap();
    });
    assert_eq!(attempts, 2);
    let body = refused(out.unwrap_err());
    assert_eq!(body["table"], json!("pages"));
    assert!(page_record(&s, "default", "r").is_none());
}

#[test]
fn keys_classify_as_their_tables() {
    let id = 7u64.to_be_bytes();
    let cases: Vec<(Vec<u8>, Option<Row>)> = vec![
        (keys::text(keys::PAGE, &["default", "a"]), Some(Row::Page)),
        (keys::text(keys::SOURCE, &["default"]), Some(Row::Source)),
        (
            [&[keys::TIMELINE][..], &id, b"x"].concat(),
            Some(Row::Timeline),
        ),
        ([&[keys::FACT, 0x01][..], &id].concat(), Some(Row::Fact)),
        ([&[keys::FACT, 0x02][..], &id].concat(), None),
        ([&[keys::TAKE, 0x01][..], &id].concat(), Some(Row::Take)),
        (
            [&[keys::ALIAS, 0x01][..], b"default\0a"].concat(),
            Some(Row::SlugAlias),
        ),
        (
            [&[keys::ALIAS, 0x02][..], b"default\0a"].concat(),
            Some(Row::PageAlias),
        ),
        (
            [&[keys::PAGE_BODY, 0x01][..], b"default\0h"].concat(),
            Some(Row::SegmentText),
        ),
        (
            [&[keys::PAGE_BODY, 0x02][..], &id, b"m"].concat(),
            Some(Row::BodyManifest),
        ),
        (
            [&[keys::PAGE_BODY, crate::page_body::BODY][..], &id].concat(),
            Some(Row::BodyState),
        ),
        (keys::text(keys::CONFIG, &["x"]), None),
    ];
    for (key, row) in cases {
        assert_eq!(classify(&key), row, "{key:?}");
    }
}

#[test]
fn a_same_content_upsert_is_refused_as_the_upserts_insert_and_keeps_the_origin() {
    let s = managed(store());
    set(&s, &[(WRITE_SOURCES, r#"["default"]"#)]);
    put(&s, "a", "default", "A").unwrap();
    let before = page_record(&s, "default", "a").unwrap();
    s.clear_write_trust();
    // Only the origin changes: no field the UPDATE exemption compares.
    let moved = PageInput {
        source_path: Some("moved.md".into()),
        ..page("A")
    };
    let body = refused(
        s.put_page("a", &moved, &PutPageOptions::default())
            .unwrap_err(),
    );
    assert_eq!(body["table"], json!("pages"));
    assert!(
        body["detail"]
            .as_str()
            .unwrap()
            .contains(r#""op": "INSERT""#)
    );
    // The same input again is refused too: Postgres checks the INSERT attempt first.
    assert_eq!(
        put(&s, "a", "default", "A").unwrap_err().code,
        MANAGED_WRITER_GUARD
    );
    assert_eq!(page_record(&s, "default", "a").unwrap(), before);
    set(&s, &[(WRITE_SOURCES, r#"["default"]"#)]);
    s.put_page("a", &moved, &PutPageOptions::default()).unwrap();
}

#[test]
fn a_fence_sees_its_transactions_own_acquisition() {
    let s = managed(store());
    let tx = s.begin_transaction(false).unwrap();
    acquire(&tx);
    let rows = tx
        .sync_store_rows("lease_fence", &[json!(LOCK), json!(HOLDER_A)])
        .unwrap();
    assert_eq!(rows, json!([{ "?column?": 1 }]));
    set(&tx, &[(WRITE_SOURCES, r#"["default"]"#)]);
    put(&tx, "a", "default", "A").unwrap();
    tx.clear_write_trust();
    tx.commit_transaction().unwrap();
    assert!(page_record(&s, "default", "a").is_some());
}

#[test]
fn a_lock_released_while_the_run_is_open_fails_its_commit_and_the_retry_refuses() {
    let s = managed(occ_store());
    set(&s, &[(WRITE_SOURCES, r#"["default"]"#)]);
    acquire(&s);
    s.write_context.record_fence(LOCK, HOLDER_A, 0);
    // The run reads no key the release writes, except the fence's own read of the lock.
    let untouched = keys::text(keys::CONFIG, &["untouched"]);
    let (out, attempts) = retried_put(&s, &untouched, || release(&s));
    assert_eq!(attempts, 2);
    assert_eq!(out.unwrap_err().code, LEASE_LOST);
    assert!(page_record(&s, "default", "r").is_none());
}

#[test]
fn a_manifest_is_checked_by_its_own_source() {
    let s = store();
    s.upsert_source(&SourceInput {
        id: "other".into(),
        ..SourceInput::default()
    })
    .unwrap();
    let s = managed(s);
    set(&s, &[(WRITE_SOURCES, r#"["default"]"#)]);
    let id = put(&s, "a", "default", "A").unwrap()["id"]
        .as_u64()
        .unwrap();
    let key = [&[keys::PAGE_BODY, 0x02][..], &id.to_be_bytes(), b"m"].concat();
    let row = |source: &str| json!({ "pageId": id, "sourceId": source }).to_string();
    // The page is in scope; the manifest row's source is not.
    let body = refused(
        s.write(|tx| tx.put(&key, row("other").as_bytes()))
            .unwrap_err(),
    );
    assert_eq!(body["table"], json!("page_body_manifest"));
    assert!(
        body["detail"]
            .as_str()
            .unwrap()
            .contains(r#""target_source": "other""#)
    );
    let body = refused(
        s.write(|tx| tx.put(&key, row("gitsrc").as_bytes()))
            .unwrap_err(),
    );
    assert_eq!(body["table"], json!("page_body_manifest"));
    set(&s, &[(WRITE_SOURCES, r#"["default", "gitsrc"]"#)]);
    let body = refused(
        s.write(|tx| tx.put(&key, row("gitsrc").as_bytes()))
            .unwrap_err(),
    );
    assert_eq!(body["constraint"], json!("git_canonical_fence:mutation"));
    // An update that moves a row out of a source outside the scope is refused by the old source.
    set(&s, &[(WRITE_SOURCES, r#"["default", "other"]"#)]);
    s.write(|tx| tx.put(&key, row("other").as_bytes())).unwrap();
    set(&s, &[(WRITE_SOURCES, r#"["default"]"#)]);
    let body = refused(
        s.write(|tx| tx.put(&key, row("default").as_bytes()))
            .unwrap_err(),
    );
    assert!(
        body["detail"]
            .as_str()
            .unwrap()
            .contains(r#""relationship": "old_source_outside""#)
    );
    set(&s, &[(WRITE_SOURCES, r#"["default", "other"]"#)]);
    s.write(|tx| tx.put(&key, row("default").as_bytes()))
        .unwrap();
}

#[test]
fn a_projection_update_of_a_fact_stored_before_a_field_existed_passes() {
    let s = managed(store());
    let fact = crate::facts::fact_key(1);
    // A record from before `trust_tier`: the store writes it back with the field's default.
    set(&s, &[(WRITE_SOURCES, r#"["default"]"#)]);
    s.write(|tx| {
        crate::put_json(
            tx,
            &fact,
            &json!({"source_id": "default", "fact": "x", "embedding": null}),
        )
    })
    .unwrap();
    set(&s, &[(WRITE_SOURCES, "")]);
    let rewritten = |f: fn(&mut Value)| {
        rewrite(&s, &fact, |row| {
            let record: crate::facts::FactRecord = serde_json::from_value(row.clone()).unwrap();
            *row = serde_json::to_value(record).unwrap();
            f(row);
        })
    };
    rewritten(|row| row["embedded_at_us"] = json!(5)).unwrap();
    let f = refused(rewritten(|row| row["trust_tier"] = json!("user")).unwrap_err());
    assert_eq!(f["table"], json!("facts"));
}

#[test]
fn an_owner_decision_that_keeps_the_tier_of_a_fact_stored_before_tiers_passes() {
    let s = managed(store());
    let key = crate::facts::fact_key(1);
    // A record from before `trust_tier`: it reads as `unknown`, the Postgres column default.
    set(&s, &[(WRITE_SOURCES, r#"["default"]"#)]);
    s.write(|tx| {
        crate::put_json(
            tx,
            &key,
            &json!({"id": 1, "source_id": "default", "fact": "x"}),
        )
    })
    .unwrap();
    s.clear_write_trust();
    // An owner decision that keeps the tier changes only the origin: no scope needed.
    assert_eq!(
        s.set_row_trust_tier("facts", 1.0, "unknown", "{}").unwrap(),
        vec![1]
    );
    let fact = crate::facts::read_fact(&*s.read().unwrap(), 1)
        .unwrap()
        .unwrap();
    assert_eq!(fact.write_origin, Some(json!({"owner_decision": {}})));
    assert_eq!(fact.tier(), crate::trust::TrustTier::Unknown);
    // A tier change is still refused, and nothing is written.
    let f = refused(
        s.set_row_trust_tier("facts", 1.0, "external_untrusted", "{}")
            .unwrap_err(),
    );
    assert_eq!(f["table"], json!("facts"));
    let fact = crate::facts::read_fact(&*s.read().unwrap(), 1)
        .unwrap()
        .unwrap();
    assert_eq!(fact.tier(), crate::trust::TrustTier::Unknown);
}

/// A legacy fact (no `trust_tier`, as stored before tiers) of source `default` at `id`, with
/// `extra` fields merged in, written while the session may write `default`.
fn legacy_fact(s: &Store, id: u64, extra: Value) {
    set(s, &[(WRITE_SOURCES, r#"["default"]"#)]);
    let mut row = json!({"id": id, "source_id": "default", "fact": "x"});
    for (k, v) in extra.as_object().unwrap() {
        row[k] = v.clone();
    }
    s.write(|tx| crate::put_json(tx, &crate::facts::fact_key(id), &row))
        .unwrap();
    s.clear_write_trust();
}

fn stored_fact(s: &Store, id: u64) -> Value {
    get_json::<Value>(&*s.read().unwrap(), &crate::facts::fact_key(id))
        .unwrap()
        .unwrap()
}

#[test]
fn a_no_op_update_of_a_fact_stored_before_tiers_passes_and_a_content_change_is_refused() {
    let s = managed(store());
    legacy_fact(&s, 1, json!({"expired_at_us": 5}));
    legacy_fact(&s, 2, json!({}));
    let at = |id| crate::facts::cycle_fence::FactInSource {
        source_id: "default".into(),
        id,
    };
    // Expiring an expired row changes no column the guard watches (`COALESCE(expired_at, now())`).
    s.expire_fact_in_place(&at(1.0)).unwrap();
    assert_eq!(stored_fact(&s, 1)["expired_at_us"], json!(5));
    // Expiring a live row is a content change, refused outside the writer's scope.
    let f = refused(s.expire_fact_in_place(&at(2.0)).unwrap_err());
    assert_eq!(f["table"], json!("facts"));
    assert_eq!(stored_fact(&s, 2).get("expired_at_us"), None);
}

#[test]
fn a_stored_tier_text_that_names_no_tier_cannot_hide_a_tier_change() {
    let s = managed(store());
    // No writer stores such text (`stamp_fact` writes a tier name, Postgres has
    // `facts_trust_tier_check`); a raw write puts it there. It reads as `unknown`.
    legacy_fact(&s, 1, json!({"trust_tier": "bogus"}));
    let tier = |s: &Store| stored_fact(s, 1)["trust_tier"].clone();
    // A real tier change through the owner path is refused, and nothing is written.
    let f = refused(
        s.set_row_trust_tier("facts", 1.0, "external_untrusted", "{}")
            .unwrap_err(),
    );
    assert_eq!(f["table"], json!("facts"));
    assert_eq!(tier(&s), json!("bogus"));
    // So is a raw update that changes only the tier text, to every real tier, `unknown` too:
    // only the empty text of a record from before tiers compares as `unknown`.
    for to in crate::trust::TrustTier::ALL {
        let to = to.as_str();
        let f = refused(
            rewrite(&s, &crate::facts::fact_key(1), |row| {
                row["trust_tier"] = json!(to)
            })
            .unwrap_err(),
        );
        assert_eq!(f["table"], json!("facts"), "to {to}");
        assert_eq!(tier(&s), json!("bogus"), "to {to}");
    }
}

#[test]
fn a_fence_passed_in_a_rolled_back_savepoint_is_dropped_and_a_released_one_holds() {
    let s = managed(store());
    let tx = s.begin_transaction(false).unwrap();
    set(&tx, &[(WRITE_SOURCES, r#"["default"]"#)]);
    let fence = |tx: &Store| {
        let rows = tx
            .sync_store_rows("lease_fence", &[json!(LOCK), json!(HOLDER_A)])
            .unwrap();
        assert_eq!(rows, json!([{ "?column?": 1 }]));
    };
    let depth = tx.savepoint().unwrap();
    acquire(&tx);
    fence(&tx);
    tx.rollback_savepoint(depth).unwrap();
    // The lock and its fence went with the savepoint, as on Postgres.
    put(&tx, "a", "default", "A").unwrap();
    let depth = tx.savepoint().unwrap();
    acquire(&tx);
    fence(&tx);
    tx.release_savepoint(depth).unwrap();
    release(&tx);
    assert_eq!(put(&tx, "b", "default", "B").unwrap_err().code, LEASE_LOST);
    tx.clear_write_trust();
    tx.commit_transaction().unwrap();
    assert!(page_record(&s, "default", "a").is_some());
}

#[test]
fn an_origin_only_update_of_an_unknown_tier_take_passes_and_a_tier_change_is_refused() {
    let s = managed(store());
    set(&s, &[(WRITE_SOURCES, r#"["default"]"#)]);
    let pid = put(&s, "a", "default", "A").unwrap()["id"]
        .as_u64()
        .unwrap();
    let input = serde_json::from_value(json!({"page_id": pid, "row_num": 1, "claim": "x",
        "kind": "take", "holder": "alice", "weight": 0.5, "active": true}))
    .unwrap();
    s.add_takes_batch(&[input]).unwrap();
    let id = crate::takes::take_at(&*s.read().unwrap(), pid, 1)
        .unwrap()
        .unwrap()
        .id;
    s.clear_write_trust();
    // The stored take has no trust field: its tier is the default and it has no origin.
    assert_eq!(
        s.set_row_trust_tier("takes", id as f64, "unknown", "{}")
            .unwrap(),
        vec![id]
    );
    let take = crate::takes::read_take(&*s.read().unwrap(), id)
        .unwrap()
        .unwrap();
    assert_eq!(take.trust.write_origin, Some(json!({"owner_decision": {}})));
    assert_eq!(take.trust.trust_tier, None);
    let t = refused(
        s.set_row_trust_tier("takes", id as f64, "external_untrusted", "{}")
            .unwrap_err(),
    );
    assert_eq!(t["table"], json!("takes"));
}
