//! The managed writer guard and a fact stored before `trust_tier` existed: every public entry
//! point that can rewrite a fact with the values it already holds must pass for a writer with no
//! write scope. `stamp_fact` rewrites the record with the tier name (`unknown`), where the stored
//! text is absent (`""`); that is no content change, so the guard lets it through.

use super::*;
use crate::facts::cycle_fence::{FactInSource, FenceCellsArgs, SupersededByArgs};
use crate::facts::ontology_repair::{IdsArgs, RepointArgs, RestoreArgs};
use crate::facts::phantom::MoveFactArgs;
use crate::facts::purge_tx::PurgeSourceIdsArgs;
use crate::facts::remember_reads::{LinkArgs, RestoreSupersededFactArgs};
use crate::facts::repair_applies::{ClaimDateArgs, ClaimDateRow, DuplicateArgs};
use crate::facts::text_repair::{FactTextRestore, FactTextRestoreArgs};
use crate::facts::{FactRecord, FactRestore};
use crate::test_support::store;
use crate::{Store, get_json};

const CONVERSATION: &str = "cli:extract-conversation-facts:test";

fn set(s: &Store, scope: &str) {
    s.apply_write_trust(&[WRITE_SOURCES.to_string()], &[scope.to_string()])
        .unwrap();
}

/// A managed brain whose writer has no write scope.
fn managed() -> Store {
    let s = store();
    s.set_brain_enabled(true).unwrap();
    s
}

fn day() -> i64 {
    crate::env::parse_iso("2026-01-05T00:00:00Z").unwrap()
}

/// A fact of source `default` stored before tiers: written through the store's own insert (so its
/// index entries exist) while the session may write `default`, then rewritten without
/// `trust_tier`, as a record from before the column is. The session keeps no scope afterwards.
fn legacy(s: &Store, id: u64, edit: impl FnOnce(&mut FactRecord)) {
    let mut row = FactRecord {
        id,
        source_id: "default".into(),
        fact: "x".into(),
        kind: "fact".into(),
        visibility: "world".into(),
        notability: "medium".into(),
        source: "test".into(),
        confidence: 1.0,
        valid_from_us: day(),
        created_at_us: day(),
        ..FactRecord::default()
    };
    edit(&mut row);
    set(s, r#"["default"]"#);
    let trust = s.write_trust().unwrap();
    let key = crate::facts::fact_key(id);
    s.write(|tx| {
        crate::facts::write_fact(tx, &trust, None, &row)?;
        let mut stored = get_json::<Value>(&*tx, &key)?.unwrap();
        stored.as_object_mut().unwrap().remove("trust_tier");
        crate::put_json(tx, &key, &stored)
    })
    .unwrap();
    s.clear_write_trust();
    assert_eq!(stored_fact(s, id).get("trust_tier"), None);
}

fn stored_fact(s: &Store, id: u64) -> Value {
    get_json::<Value>(&*s.read().unwrap(), &crate::facts::fact_key(id))
        .unwrap()
        .unwrap()
}

/// The stored fact without the columns the guard treats as a projection or the stamp rewrites.
fn content(s: &Store, id: u64) -> Value {
    let mut fact = stored_fact(s, id);
    let map = fact.as_object_mut().unwrap();
    for column in ["trust_tier", "write_origin", "receipt"] {
        map.remove(column);
    }
    fact
}

/// Runs `call` against a writer with no scope and asserts it left fact `id`'s content as it was.
fn leaves_alone(s: &Store, id: u64, call: impl FnOnce(&Store)) {
    let before = content(s, id);
    call(s);
    assert_eq!(content(s, id), before);
}

fn at(id: f64) -> FactInSource {
    FactInSource {
        source_id: "default".into(),
        id,
    }
}

#[test]
fn a_no_op_move_fact_to_page_of_a_fact_stored_before_tiers_passes() {
    let s = managed();
    legacy(&s, 1, |f| {
        f.entity_slug = Some("S".into());
        f.source_markdown_slug = Some("S".into());
        f.row_num = Some(3);
    });
    leaves_alone(&s, 1, |s| {
        s.move_fact_to_page(&MoveFactArgs {
            source_id: "default".into(),
            id: 1.0,
            slug: "S".into(),
            row_num: Some(3.0),
        })
        .unwrap();
    });
}

#[test]
fn a_no_op_detach_fence_fact_rows_of_a_fact_stored_before_tiers_passes() {
    let s = managed();
    legacy(&s, 1, |_| {});
    leaves_alone(&s, 1, |s| s.detach_fence_fact_rows(&[1.0]).unwrap());
}

#[test]
fn a_no_op_move_guarded_fence_rows_of_a_fact_stored_before_tiers_passes() {
    let s = managed();
    legacy(&s, 1, |f| {
        f.entity_slug = Some("S".into());
        f.source_markdown_slug = Some("S".into());
        f.row_num = Some(3);
        f.visibility = "private".into();
    });
    leaves_alone(&s, 1, |s| {
        s.move_guarded_fence_rows(r#"[{"id":1,"row_num":3,"visibility":"private"}]"#)
            .unwrap();
    });
}

#[test]
fn a_no_op_move_fact_claim_dates_of_a_fact_stored_before_tiers_passes() {
    let s = managed();
    legacy(&s, 1, |_| {});
    leaves_alone(&s, 1, |s| {
        let moved = s
            .move_fact_claim_dates(&ClaimDateArgs {
                source_id: "default".into(),
                rows: vec![ClaimDateRow {
                    id: 1.0,
                    valid_from: "2026-01-05T00:00:00Z".into(),
                    date: "2026-01-05".into(),
                }],
            })
            .unwrap();
        assert_eq!(moved, vec![1]);
    });
}

#[test]
fn a_no_op_set_redacted_row_text_of_a_fact_stored_before_tiers_passes() {
    let s = managed();
    legacy(&s, 1, |_| {});
    leaves_alone(&s, 1, |s| {
        s.set_redacted_row_text(1, "facts", 1, "fact", "x").unwrap()
    });
}

#[test]
fn a_no_op_clear_ontology_slots_of_a_fact_stored_before_tiers_passes() {
    let s = managed();
    legacy(&s, 1, |f| f.source = CONVERSATION.into());
    leaves_alone(&s, 1, |s| {
        s.clear_ontology_slots(&IdsArgs { ids: vec![1.0] }).unwrap()
    });
}

#[test]
fn a_no_op_expire_derived_facts_of_a_fact_stored_before_tiers_passes() {
    let s = managed();
    legacy(&s, 1, |f| f.expired_at_us = Some(5));
    leaves_alone(&s, 1, |s| {
        let touched = s
            .expire_derived_facts(&PurgeSourceIdsArgs {
                source_id: "default".into(),
                ids: vec![1.0],
            })
            .unwrap();
        assert_eq!(touched, 1);
    });
}

#[test]
fn a_no_op_stamp_conversation_source_windows_of_a_fact_stored_before_tiers_passes() {
    let s = managed();
    legacy(&s, 1, |_| {});
    leaves_alone(&s, 1, |s| {
        let args = serde_json::from_value(json!({"pairs": [{"id": 1, "w": null}]})).unwrap();
        s.stamp_conversation_source_windows(&args).unwrap();
    });
}

#[test]
fn a_no_op_restore_fact_preimage_of_a_fact_stored_before_tiers_passes() {
    let s = managed();
    legacy(&s, 1, |_| {});
    leaves_alone(&s, 1, |s| {
        let restored = s
            .restore_fact_preimage(
                "default",
                &FactRestore {
                    id: Some(1.0),
                    fact: Some("x".into()),
                    visibility: Some("world".into()),
                    ..FactRestore::default()
                },
            )
            .unwrap();
        assert!(restored);
    });
}

#[test]
fn a_no_op_set_fact_superseded_by_of_a_fact_stored_before_tiers_passes() {
    let s = managed();
    legacy(&s, 1, |_| {});
    leaves_alone(&s, 1, |s| {
        s.set_fact_superseded_by(&SupersededByArgs {
            source_id: "default".into(),
            id: 1.0,
            superseded_by: None,
        })
        .unwrap()
    });
}

#[test]
fn a_no_op_expire_and_detach_fact_of_a_fact_stored_before_tiers_passes() {
    let s = managed();
    legacy(&s, 1, |f| f.expired_at_us = Some(5));
    leaves_alone(&s, 1, |s| s.expire_and_detach_fact(&at(1.0)).unwrap());
}

#[test]
fn a_no_op_update_fence_fact_cells_of_a_fact_stored_before_tiers_passes() {
    let s = managed();
    legacy(&s, 1, |_| {});
    leaves_alone(&s, 1, |s| {
        s.update_fence_fact_cells(&FenceCellsArgs {
            source_id: "default".into(),
            id: 1.0,
            kind: "fact".into(),
            visibility: "world".into(),
            notability: "medium".into(),
            source: "test".into(),
            confidence: 1.0,
            ..FenceCellsArgs::default()
        })
        .unwrap()
    });
}

#[test]
fn a_no_op_link_superseded_fact_of_a_fact_stored_before_tiers_passes() {
    let s = managed();
    legacy(&s, 2, |_| {});
    legacy(&s, 1, |f| f.superseded_by = Some(2));
    leaves_alone(&s, 1, |s| {
        s.link_superseded_fact(&LinkArgs {
            old_id: 1.0,
            new_id: 2.0,
        })
        .unwrap()
    });
}

#[test]
fn a_no_op_restore_superseded_fact_of_a_fact_stored_before_tiers_passes() {
    let s = managed();
    legacy(&s, 1, |_| {});
    leaves_alone(&s, 1, |s| {
        let restored = s
            .restore_superseded_fact(&RestoreSupersededFactArgs {
                old_id: 1.0,
                source_id: "default".into(),
                expired_at: None,
                valid_until: None,
                superseded_by: None,
                expected_superseded_by: None,
            })
            .unwrap();
        assert_eq!(restored, 1);
    });
}

#[test]
fn a_no_op_move_twin_facts_of_a_fact_stored_before_tiers_passes() {
    let s = managed();
    legacy(&s, 1, |f| f.entity_slug = Some("S".into()));
    leaves_alone(&s, 1, |s| {
        assert_eq!(s.move_twin_facts("default", "S", "S").unwrap(), vec![1]);
    });
}

#[test]
fn a_no_op_link_struck_duplicate_facts_of_a_fact_stored_before_tiers_passes() {
    let s = managed();
    legacy(&s, 1, |f| f.expired_at_us = Some(5));
    leaves_alone(&s, 1, |s| {
        let linked = s
            .link_struck_duplicate_facts(&DuplicateArgs {
                source_id: "default".into(),
                ids: vec![1.0],
                kept_id: Some(-1.0),
                visibility: None,
                fingerprint: None,
            })
            .unwrap();
        assert_eq!(linked, vec![1]);
    });
}

#[test]
fn a_no_op_repoint_superseded_to_kept_of_a_fact_stored_before_tiers_passes() {
    let s = managed();
    legacy(&s, 1, |_| {});
    legacy(&s, 2, |f| f.superseded_by = Some(1));
    leaves_alone(&s, 2, |s| {
        s.repoint_superseded_to_kept(&RepointArgs {
            ids: vec![1.0],
            keeps: vec![1.0],
        })
        .unwrap()
    });
}

#[test]
fn a_no_op_restore_ontology_fact_of_a_fact_stored_before_tiers_passes() {
    let s = managed();
    legacy(&s, 1, |f| {
        f.source = "S".into();
        f.source_markdown_slug = Some("S".into());
        f.dimension = Some("role".into());
        f.value = Some("v".into());
    });
    leaves_alone(&s, 1, |s| {
        let restored = s
            .restore_ontology_fact(&RestoreArgs {
                id: 1.0,
                source_id: "default".into(),
                row_num: None,
                page: Some("S".into()),
                expired_at: None,
            })
            .unwrap();
        assert_eq!(restored.len(), 1);
    });
}

#[test]
fn a_no_op_migrate_facts_to_canonical_of_a_fact_stored_before_tiers_passes() {
    let s = managed();
    legacy(&s, 1, |f| {
        f.entity_slug = Some("X".into());
        f.source_markdown_slug = Some("X".into());
    });
    leaves_alone(&s, 1, |s| {
        assert_eq!(
            s.migrate_facts_to_canonical("X", "X", "default").unwrap(),
            1
        );
    });
}

#[test]
fn a_no_op_rehome_entity_facts_of_a_fact_stored_before_tiers_passes() {
    let s = managed();
    legacy(&s, 1, |f| f.entity_slug = Some("X".into()));
    leaves_alone(&s, 1, |s| {
        let args =
            serde_json::from_value(json!({"sourceId": "default", "from": "X", "to": "X"})).unwrap();
        s.rehome_entity_facts(&args).unwrap();
    });
}

#[test]
fn a_no_op_restore_redacted_fact_texts_of_a_fact_stored_before_tiers_passes() {
    let s = managed();
    legacy(&s, 1, |f| f.context = Some(String::new()));
    leaves_alone(&s, 1, |s| {
        let done = s
            .restore_redacted_fact_texts(&FactTextRestoreArgs {
                source_id: "default".into(),
                marker: String::new(),
                restores: vec![FactTextRestore {
                    id: 1,
                    from_text: "x".into(),
                    to_text: "x".into(),
                    visibility: "world".into(),
                    ..FactTextRestore::default()
                }],
            })
            .unwrap();
        assert_eq!(done, vec![1]);
    });
}

#[test]
fn a_no_op_move_conversation_source_windows_of_a_fact_stored_before_tiers_passes() {
    let s = managed();
    let window = json!({"occurrence_id": "o1", "window_ordinal": 1, "window_text_sha": "abc"});
    legacy(&s, 1, |f| {
        f.source = CONVERSATION.into();
        f.entity_slug = Some("S".into());
        f.source_markdown_slug = Some("S".into());
        f.source_window = Some(window.clone());
    });
    leaves_alone(&s, 1, |s| {
        let args = serde_json::from_value(json!({"sourceId": "default", "slug": "S",
            "moves": [{"from": "o1:1:abc", "to": window}]}))
        .unwrap();
        s.move_conversation_source_windows(&args).unwrap();
    });
}

#[test]
fn a_no_op_append_fact_forget_reason_of_a_fact_stored_before_tiers_passes() {
    let s = managed();
    legacy(&s, 1, |f| f.context = Some(String::new()));
    leaves_alone(&s, 1, |s| {
        s.append_fact_forget_reason(1, "default", "").unwrap()
    });
}
