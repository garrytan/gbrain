//! Each read below answers from one snapshot: the test counts the snapshots a call opens (`BEFORE_SNAPSHOT`), so a
//! read that checks its arguments, lists its rows or looks up what it joins under a second snapshot fails here.

use crate::error::INVALID_BYTE_SEQUENCE;
use crate::facts::generations::UnwithdrawnArgs;
use crate::facts::held_moves::HeldAgeArgs;
use crate::facts::repair_previews::{DuplicateRowsArgs, SourcesArgs};
use crate::facts::{ExpireFactArgs, InsertFactsArgs};
use crate::generations::{ActivationInput, GenerationKey, LedgerItemInput, RepairFilter};
use crate::pages::{PageInput, PutPageOptions};
use crate::timeline_queries::{ConnectorFenceInput, TimelineHistoryInput};
use crate::{BEFORE_SNAPSHOT, Store};
use serde_json::{Value, json};
use std::cell::Cell;
use std::rc::Rc;

/// What `call` returns and how many snapshots it opened.
fn snapshots<T>(call: impl FnOnce() -> T) -> (usize, T) {
    let opened = Rc::new(Cell::new(0usize));
    let seen = Rc::clone(&opened);
    BEFORE_SNAPSHOT.with(|h| *h.borrow_mut() = Some((0, Box::new(move |n| seen.set(n)))));
    let out = call();
    BEFORE_SNAPSHOT.with(|h| *h.borrow_mut() = None);
    (opened.get(), out)
}

fn one_snapshot<T>(what: &str, call: impl FnOnce() -> T) -> T {
    let (opened, out) = snapshots(call);
    assert_eq!(opened, 1, "{what} opened {opened} snapshots, not one");
    out
}

fn strings(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| (*s).to_owned()).collect()
}

fn put(store: &Store, slug: &str) {
    let input: PageInput = serde_json::from_value(json!({
        "type": "note", "title": slug, "compiled_truth": "fixture", "frontmatter": {},
    }))
    .unwrap();
    let options: PutPageOptions = serde_json::from_value(json!({})).unwrap();
    store.put_page(slug, &input, &options).unwrap();
}

fn key(kind: &str, owner: &str) -> GenerationKey {
    GenerationKey {
        source_id: "default".into(),
        kind: kind.into(),
        owner_key: owner.into(),
    }
}

fn activation(operation: &str) -> ActivationInput {
    ActivationInput {
        generation: 1.0,
        run_id: None,
        operation_id: operation.into(),
        input_pin: None,
        input_size: None,
        completeness: r#"{"complete":true}"#.into(),
        set_hash: "set".into(),
        restore_of: None,
        activation_id: None,
        locator: None,
    }
}

fn retired(fact_id: u64) -> LedgerItemInput {
    LedgerItemInput {
        item_key: "fact:1".into(),
        identity_hash: "i".into(),
        action: "retired".into(),
        preimage: Some(json!({ "id": fact_id, "fact": "a retired claim",
            "visibility": "world", "row_num": 1, "expired_at": null })),
        preimage_bytes: None,
        pending: false,
    }
}

/// What Postgres answers for a text with a NUL byte: the server's own error, not a store-specific argument error.
const NUL: (&str, &str) = (
    INVALID_BYTE_SEQUENCE,
    "invalid byte sequence for encoding \"UTF8\": 0x00",
);

#[test]
fn the_held_fact_list_refuses_a_nul_byte_in_its_source_or_days_as_the_server_does() {
    let store = crate::test_support::store();
    for (source, days) in [("bad\0src", "30"), ("default", "3\0")] {
        let err = store
            .list_held_fact_rows(&HeldAgeArgs {
                source_id: source.into(),
                days: days.into(),
            })
            .unwrap_err();
        assert_eq!((err.code, err.message.as_str()), NUL, "{source:?} {days:?}");
    }
}

#[test]
fn the_orphaned_hold_list_refuses_a_bad_argument_before_it_reads_even_with_no_kinds() {
    let store = crate::test_support::store();
    let filter = RepairFilter::default();
    let bad = strings(&["bad\0src"]);
    for kinds in [vec![], strings(&["fact_fence"])] {
        let err = store
            .list_orphaned_fence_hold_rows(&bad, &kinds, &filter)
            .unwrap_err();
        assert_eq!((err.code, err.message.as_str()), NUL, "{err:?}");
    }
    let err = store
        .list_orphaned_fence_hold_rows(&strings(&["default"]), &strings(&["bad\0kind"]), &filter)
        .unwrap_err();
    assert_eq!((err.code, err.message.as_str()), NUL, "{err:?}");
    let ok = one_snapshot("listOrphanedFenceHoldRows", || {
        store.list_orphaned_fence_hold_rows(
            &strings(&["default", "other"]),
            &strings(&["fact_fence", "page_fence"]),
            &filter,
        )
    });
    assert_eq!(ok.unwrap(), Vec::<Value>::new());
}

#[test]
fn the_restorable_list_reads_the_live_rows_and_their_predecessors_in_one_snapshot() {
    let store = crate::test_support::store();
    let owner = key("fact_fence", "page:notes/a");
    let first = store
        .activate_generation_rows(&owner, None, &activation("a1"), &[retired(1)])
        .unwrap();
    let live = store
        .activate_generation_rows(&owner, Some(first as f64), &activation("a2"), &[retired(1)])
        .unwrap();
    let rows = one_snapshot("listRestorableGenerationRows", || {
        store.list_restorable_generation_rows(
            &strings(&["default"]),
            "fact_fence",
            &RepairFilter::default(),
        )
    })
    .unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(
        (rows[0]["id"].as_u64(), rows[0]["prev_id"].as_u64()),
        (Some(live), Some(first))
    );
}

#[test]
fn the_fact_repair_previews_check_and_read_in_one_snapshot() {
    let store = crate::test_support::store();
    let sources = SourcesArgs {
        source_ids: strings(&["default", "other"]),
    };
    one_snapshot("listPagelessEntityFacts", || {
        store.list_pageless_entity_facts(&sources)
    })
    .unwrap();
    one_snapshot("listOntologyFactCandidates", || {
        store.list_ontology_fact_candidates(&sources)
    })
    .unwrap();
    let duplicates = DuplicateRowsArgs {
        source_ids: strings(&["default", "other"]),
        excluded_sources: vec![],
    };
    one_snapshot("listDuplicateFactRows", || {
        store.list_duplicate_fact_rows(&duplicates)
    })
    .unwrap();
    let bad = SourcesArgs {
        source_ids: strings(&["bad\0src"]),
    };
    assert!(store.list_pageless_entity_facts(&bad).is_err());
    assert!(store.list_ontology_fact_candidates(&bad).is_err());
}

#[test]
fn the_unwithdrawn_fact_list_reads_the_withdrawal_keys_in_its_own_snapshot() {
    let store = crate::test_support::store();
    let insert: InsertFactsArgs = serde_json::from_value(json!({ "sourceId": "default",
        "rows": [{ "fact": "a retired claim", "visibility": "world", "source": "mcp:put_page",
            "valid_from": "2026-01-01T00:00:00.000Z" }] }))
    .unwrap();
    store.insert_facts(&insert).unwrap();
    let owner = key("fact_fence", "page:notes/a");
    store
        .activate_generation_rows(&owner, None, &activation("a1"), &[retired(1)])
        .unwrap();
    let expire = ExpireFactArgs {
        id: 1.0,
        superseded_by: None,
        at: None,
        successor_from: None,
    };
    assert!(store.expire_fact(&expire).unwrap());
    let args = UnwithdrawnArgs {
        source_ids: strings(&["default"]),
        slug: None,
        fence_kind: "fact_fence".into(),
    };
    let rows = one_snapshot("listUnwithdrawnFacts", || {
        store.list_unwithdrawn_facts(&args)
    })
    .unwrap();
    assert_eq!(
        rows.len(),
        1,
        "the retired fact lists, so the withdrawal keys were read"
    );
}

#[test]
fn the_timeline_page_lists_take_their_pages_and_checks_in_one_snapshot() {
    let store = crate::test_support::store();
    put(&store, "notes/a");
    let after = TimelineHistoryInput {
        source_ids: strings(&["default"]),
        after_id: Some(0),
        limit: Some(5),
        ids: None,
    };
    one_snapshot("listTimelineHistoryPages after", || {
        store.list_timeline_history_pages(&after)
    })
    .unwrap();
    let by_ids = TimelineHistoryInput {
        source_ids: strings(&["default"]),
        after_id: None,
        limit: None,
        ids: Some(vec![1]),
    };
    one_snapshot("listTimelineHistoryPages ids", || {
        store.list_timeline_history_pages(&by_ids)
    })
    .unwrap();
    for segmented in [false, true] {
        let fence = ConnectorFenceInput {
            source_ids: strings(&["default"]),
            kinds: strings(&["connector"]),
            segmented,
        };
        one_snapshot("listConnectorFencePages", || {
            store.list_connector_fence_pages(&fence)
        })
        .unwrap();
    }
}

#[test]
fn the_segmented_pair_list_and_the_live_revision_read_open_one_snapshot_each() {
    let store = crate::test_support::store();
    put(&store, "notes/a");
    put(&store, "notes/b");
    let pairs = vec![
        ("default".to_owned(), "notes/a".to_owned()),
        ("other".to_owned(), "notes/a".to_owned()),
    ];
    let rows = one_snapshot("listSegmentedPagePairs", || {
        store.list_segmented_page_pairs(&pairs)
    })
    .unwrap();
    assert!(rows.is_empty(), "an inline page is not segmented");
    let revision = one_snapshot("readLivePageRevisionText", || {
        store.read_live_page_revision_text("notes/a", "default")
    })
    .unwrap()
    .expect("the live page has a revision");
    let other = store
        .read_live_page_revision_text("notes/b", "default")
        .unwrap()
        .unwrap();
    assert_ne!(revision, other, "each page has its own revision");
    assert_eq!(
        store
            .read_live_page_revision_text("notes/missing", "default")
            .unwrap(),
        None
    );
    store.soft_delete_page("notes/a", Some("default")).unwrap();
    assert_eq!(
        store
            .read_live_page_revision_text("notes/a", "default")
            .unwrap(),
        None
    );
}

#[test]
fn the_content_receipt_binding_joins_what_the_store_keeps_in_one_snapshot() {
    const WORKTREE: &str = "f0000000-0000-4000-8000-0000000000c1";
    const HOST: &str = "f0000000-0000-4000-8000-0000000000c2";
    let store = crate::test_support::store();
    assert_eq!(
        one_snapshot("readContentReceiptBinding", || store
            .read_content_receipt_binding("nope"))
        .unwrap(),
        None
    );
    let worktree = serde_json::from_value(json!({ "id": WORKTREE, "ownerHostId": HOST })).unwrap();
    store.insert_worktree(&worktree).unwrap();
    let host = serde_json::from_value(json!({
        "worktreeId": WORKTREE, "hostId": HOST, "localPath": "/srv/brain", "coordinationPath": "/srv/coord",
    }))
    .unwrap();
    store.insert_host_binding(&host).unwrap();
    let incarnation = store.read_source_membership("default").unwrap().unwrap()["incarnation"]
        .as_str()
        .unwrap()
        .to_owned();
    let binding = serde_json::from_value(json!({
        "sourceId": "default", "incarnation": incarnation.to_uppercase(), "worktreeId": WORKTREE, "relativePath": "notes",
    }))
    .unwrap();
    store.insert_source_binding(&binding).unwrap();
    // No receipt row yet: no join row.
    assert_eq!(store.read_content_receipt_binding("default").unwrap(), None);
    let config_key = format!(
        "shared_skills.content.v1.default.{}",
        incarnation.to_lowercase()
    );
    store.set_config(&config_key, "receipt").unwrap();
    let row = one_snapshot("readContentReceiptBinding", || {
        store.read_content_receipt_binding("default")
    })
    .unwrap()
    .expect("every piece of the join is stored");
    assert_eq!(row["incarnation"], json!(incarnation.to_lowercase()));
    assert_eq!(row["key"], json!(config_key));
    assert_eq!(row["value"], json!("receipt"));
    assert_eq!(row["owner_host_id"], json!(HOST));
    assert_eq!(row["worktree_root"], json!("/srv/brain"));
    assert_eq!(row["relative_path"], json!("notes"));
    assert_eq!(row["manifest"], Value::Null);
    assert!(row["brain_id"].as_str().is_some_and(|id| !id.is_empty()));
}

#[test]
fn the_fence_hold_file_list_looks_every_page_up_in_one_snapshot() {
    let store = crate::test_support::store();
    put(&store, "notes/a");
    put(&store, "notes/b");
    let rows = one_snapshot("readFenceHoldFiles", || {
        store.read_fence_hold_files(
            &strings(&["default", "other"]),
            &strings(&["notes/a", "notes/b", "notes/missing"]),
        )
    })
    .unwrap();
    let slugs: Vec<&str> = rows
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["slug"].as_str().unwrap())
        .collect();
    assert_eq!(slugs, ["notes/a", "notes/b"]);
    one_snapshot("readFenceHoldFiles with no keys", || {
        store.read_fence_hold_files(&[], &[])
    })
    .unwrap();
}

#[test]
fn the_forecast_prediction_read_checks_its_texts_and_lists_in_one_snapshot() {
    let store = crate::test_support::store();
    put(&store, "notes/a");
    let filtered = json!({
        "sourceIds": ["default"], "holders": ["alice"], "about": "notes/",
        "since": "2026-01-01", "until": "2026-12-31",
    });
    for (what, query) in [("no filter", json!({})), ("every filter", filtered)] {
        let rows = one_snapshot(&format!("readForecastPredictions with {what}"), || {
            store.read_forecast_predictions(&serde_json::from_value(query.clone()).unwrap())
        })
        .unwrap();
        assert!(rows.is_empty(), "{what}: the page holds no take");
    }
}

/// What a restore's identity rotation leaves between its commit and the handle's own id update: the committed format
/// record names `id` while the open handle still reports the id it had.
fn rotate_committed_brain_id(store: &Store, id: &str) {
    store
        .write(|tx| {
            let mut format: crate::StoredFormat =
                crate::get_json(&*tx, &crate::keys::meta("format"))?
                    .expect("the store has a format record");
            format.rotated_from = Some(std::mem::replace(&mut format.brain_id, id.to_owned()));
            crate::put_json(tx, &crate::keys::meta("format"), &format)
        })
        .unwrap();
}

#[test]
fn the_receipt_and_topology_reads_name_the_brain_id_their_own_snapshot_holds() {
    const WORKTREE: &str = "f0000000-0000-4000-8000-0000000000d1";
    const HOST: &str = "f0000000-0000-4000-8000-0000000000d2";
    let store = crate::test_support::store();
    let worktree = serde_json::from_value(json!({ "id": WORKTREE, "ownerHostId": HOST })).unwrap();
    store.insert_worktree(&worktree).unwrap();
    let host = serde_json::from_value(json!({
        "worktreeId": WORKTREE, "hostId": HOST, "localPath": "/srv/brain", "coordinationPath": "/srv/coord",
    }))
    .unwrap();
    store.insert_host_binding(&host).unwrap();
    let incarnation = store.read_source_membership("default").unwrap().unwrap()["incarnation"]
        .as_str()
        .unwrap()
        .to_owned();
    let binding = serde_json::from_value(json!({
        "sourceId": "default", "incarnation": incarnation, "worktreeId": WORKTREE, "relativePath": "notes",
    }))
    .unwrap();
    store.insert_source_binding(&binding).unwrap();
    store
        .set_config(
            &format!("shared_skills.content.v1.default.{incarnation}"),
            "receipt",
        )
        .unwrap();
    let before = store.brain_id();
    let rotated = "f0000000-0000-4000-8000-0000000000d3";
    assert_ne!(before, rotated);
    rotate_committed_brain_id(&store, rotated);
    assert_eq!(
        store.brain_id(),
        before,
        "the handle has not yet taken the committed id"
    );
    let receipt = store
        .read_content_receipt_binding("default")
        .unwrap()
        .unwrap();
    assert_eq!(
        receipt["brain_id"],
        json!(rotated),
        "readContentReceiptBinding joined an old brain id to the new snapshot"
    );
    let rows = store
        .content_receipt_rows(&[WORKTREE.to_owned()], HOST, None)
        .unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(
        rows[0]["brain_id"],
        json!(rotated),
        "the receipt rows joined an old brain id to the new snapshot"
    );
    let topology = store
        .topology_rows(&crate::persistence::topology_store::TopologyRead::BrainId {})
        .unwrap();
    assert_eq!(
        topology,
        json!(rotated),
        "the topology read named an old brain id"
    );
    assert!(
        store.writer_admin_state_text().unwrap().contains(rotated),
        "the writer state named an old brain id"
    );
}
