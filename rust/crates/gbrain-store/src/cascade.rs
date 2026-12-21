//! What a delete removes beyond core's own records. Each list below names, once, every family that
//! keeps records under the deleted thing, and does not change when one is built. A family edits
//! only its own hook.
//!
//! - `remove_page_rows`: a hard page delete. `pages::remove_page` deletes the page's versions,
//!   chunks, links and timeline entries itself, then calls it.
//! - `remove_chunk_rows`: chunks that are gone (`ON DELETE CASCADE` of a `content_chunks` id).
//!   `chunks::clear_chunks` calls it with every chunk of the page; `chunks::replace_chunks` with
//!   the chunks whose index the new set does not keep (a kept index keeps its id). A hard page
//!   delete calls it before `remove_page_rows`.
//! - `remove_source_rows`: a source delete (`ON DELETE CASCADE` of `sources.id`), for records keyed
//!   by source rather than by page. The source delete (`Store::delete_source_record`,
//!   `sources/archive.rs`) removes each page of the source with `pages::remove_page` first (the
//!   page and chunk hooks fire for those), then calls this list, then deletes the source record,
//!   all in one write transaction.
//! - `rename_slug_rows`: a page rename (`updateSlug`), for records keyed by `(source, slug)` rather
//!   than by page id (PGLite `moveSlugBindings`, `page-state/rename-alias.ts`). The rename caller
//!   calls it in the rename transaction after `pages::rename_page`, only when the slug changed;
//!   core does not call it itself.

use crate::Result;
use crate::kv::KvWrite;
use crate::pages::PageRecord;
use crate::trust::WriteTrust;

pub(crate) fn remove_page_rows(tx: &mut dyn KvWrite, page: &PageRecord) -> Result<()> {
    crate::extraction::remove_page_rows(tx, page)?;
    crate::aliases::remove_page_rows(tx, page)?;
    crate::page_body::remove_page_rows(tx, page)?;
    crate::takes::remove_page_rows(tx, page)?;
    crate::code_edges::remove_page_rows(tx, page)?;
    crate::salience::remove_page_rows(tx, page)?;
    crate::raw_files::remove_page_rows(tx, page)?;
    crate::vectors::remove_page_rows(tx, page)?;
    crate::embeddings::remove_page_rows(tx, page)?;
    crate::page_extraction_state::remove_page_rows(tx, page)?;
    crate::guest_marks::remove_page_rows(tx, page)?;
    crate::guest_promotions::remove_page_rows(tx, page)?;
    crate::wanted_links::remove_page_rows(tx, page)?;
    crate::link_queries::link_temporal::remove_page_rows(tx, page)?;
    crate::edge_proposals::remove_page_rows(tx, page)?;
    crate::facts::reconcile::remove_page_rows(tx, page)?;
    crate::page_ops::remove_page_rows(tx, page)?;
    crate::entity_identities::remove_page_rows(tx, page)?;
    crate::chronicle_state::remove_page_rows(tx, page)?;
    crate::mention_state::remove_page_rows(tx, page)?;
    crate::trust::label_guards::remove_page_rows(tx, page)?;
    crate::secret_store::remove_page_rows(tx, page)?;
    Ok(())
}

/// `chunk_ids` are sorted and belong to `page_id`; their chunk records are already gone.
pub(crate) fn remove_chunk_rows(
    tx: &mut dyn KvWrite,
    page_id: u64,
    chunk_ids: &[u64],
) -> Result<()> {
    #[cfg(test)]
    tests::FIRED.with(|fired| fired.borrow_mut().push((page_id, chunk_ids.to_vec())));
    crate::code_edges::remove_chunk_rows(tx, page_id, chunk_ids)?;
    crate::vectors::remove_chunk_rows(tx, page_id, chunk_ids)?;
    crate::embeddings::remove_chunk_rows(tx, page_id, chunk_ids)?;
    Ok(())
}

pub(crate) fn remove_source_rows(tx: &mut dyn KvWrite, source_id: &str) -> Result<()> {
    crate::facts::remove_source_rows(tx, source_id)?;
    crate::chronicle_state::remove_source_rows(tx, source_id)?;
    crate::aliases::remove_source_rows(tx, source_id)?;
    crate::code_edges::remove_source_rows(tx, source_id)?;
    crate::link_queries::remove_source_rows(tx, source_id)?;
    crate::raw_files::remove_source_rows(tx, source_id)?;
    crate::page_body::remove_source_rows(tx, source_id)?;
    crate::takes::remove_source_rows(tx, source_id)?;
    crate::takes::proposals::remove_source_rows(tx, source_id)?;
    crate::takes::nudges::remove_source_rows(tx, source_id)?;
    crate::extraction::remove_source_rows(tx, source_id)?;
    crate::trust::remove_source_rows(tx, source_id)?;
    crate::facts::loops::remove_source_rows(tx, source_id)?;
    crate::persistence::remove_notifier_source_rows(tx, source_id)?;
    crate::reason_tombstones::remove_source_rows(tx, source_id)?;
    crate::generations::remove_source_rows(tx, source_id)?;
    crate::eval_capture::calibration_profiles::remove_source_rows(tx, source_id)?;
    crate::mention_state::remove_source_rows(tx, source_id)?;
    crate::secret_store::remove_source_rows(tx, source_id)?;
    crate::guest_sources::remove_source_rows(tx, source_id)?;
    crate::retrieval_feedback::remove_source_rows(tx, source_id)?;
    crate::volunteer_events::remove_source_rows(tx, source_id)?;
    Ok(())
}

// The aliases family's `updateSlug` is the first caller.
pub(crate) fn rename_slug_rows(
    tx: &mut dyn KvWrite,
    trust: &WriteTrust,
    source_id: &str,
    old_slug: &str,
    new_slug: &str,
) -> Result<()> {
    crate::facts::rename_slug_rows(tx, trust, source_id, old_slug, new_slug)?;
    crate::secret_store::rename_slug_rows(tx, source_id, old_slug, new_slug)?;
    crate::chronicle_ledger::rename_slug_rows(tx, source_id, old_slug, new_slug)?;
    crate::generations::rename_slug_rows(tx, source_id, old_slug, new_slug)?;
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use crate::chunks::ChunkInput;
    use crate::pages::{PageInput, PutPageOptions};
    use std::cell::RefCell;

    thread_local! {
        /// Every `remove_chunk_rows` call on this test thread: `(page_id, chunk_ids)`.
        pub(crate) static FIRED: RefCell<Vec<(u64, Vec<u64>)>> = const { RefCell::new(Vec::new()) };
    }

    fn fired() -> Vec<(u64, Vec<u64>)> {
        FIRED.with(|fired| fired.borrow_mut().drain(..).collect())
    }

    fn chunk(index: u32, text: &str) -> ChunkInput {
        ChunkInput {
            chunk_index: index,
            chunk_text: text.into(),
            chunk_source: None,
            modality: None,
            rest: Default::default(),
        }
    }

    fn ids(store: &crate::Store, page_id: u64) -> Vec<u64> {
        crate::chunks::read_chunks(&*store.read().unwrap(), page_id)
            .unwrap()
            .iter()
            .map(|c| c.id)
            .collect()
    }

    #[test]
    fn the_chunk_hook_gets_exactly_the_chunks_that_are_gone() {
        use crate::chunks::UpsertChunksOptions;
        let store = crate::test_support::store();
        let input = PageInput {
            page_type: "note".into(),
            title: "A".into(),
            compiled_truth: "body".into(),
            ..PageInput::default()
        };
        store
            .put_page("a", &input, &PutPageOptions::default())
            .unwrap();
        let page = crate::pages::read_page(&*store.read().unwrap(), "default", "a")
            .unwrap()
            .unwrap();
        let options = UpsertChunksOptions::default();
        store
            .upsert_chunks(
                "a",
                &[chunk(0, "x"), chunk(1, "y"), chunk(2, "z")],
                &options,
            )
            .unwrap();
        fired();
        let three = ids(&store, page.id);
        assert_eq!(three.len(), 3);

        // Index 1 goes; 0 and 2 keep their ids, so only index 1's id is reported.
        store
            .upsert_chunks("a", &[chunk(0, "new"), chunk(2, "z")], &options)
            .unwrap();
        assert_eq!(fired(), vec![(page.id, vec![three[1]])]);
        assert_eq!(ids(&store, page.id), vec![three[0], three[2]]);

        // The same indexes again: nothing is gone, so the hook is not called.
        store
            .upsert_chunks("a", &[chunk(0, "x"), chunk(2, "z")], &options)
            .unwrap();
        assert_eq!(fired(), vec![]);

        // deleteChunks reports every chunk.
        store.delete_chunks("a", None).unwrap();
        assert_eq!(fired(), vec![(page.id, vec![three[0], three[2]])]);

        // A hard page delete reports its chunks too.
        store
            .upsert_chunks("a", &[chunk(0, "x")], &options)
            .unwrap();
        let last = ids(&store, page.id);
        fired();
        store.delete_page("a", None).unwrap();
        assert_eq!(fired(), vec![(page.id, last)]);
    }

    #[test]
    fn the_source_list_runs_and_removes_nothing_while_every_hook_is_empty() {
        let store = crate::test_support::store();
        let input = PageInput {
            page_type: "note".into(),
            title: "A".into(),
            compiled_truth: "body".into(),
            ..PageInput::default()
        };
        store
            .put_page("a", &input, &PutPageOptions::default())
            .unwrap();
        store
            .write(|tx| super::remove_source_rows(tx, "default"))
            .unwrap();
        assert_eq!(store.count_pages(None).unwrap(), 1);
    }

    #[test]
    fn the_rename_list_runs_and_moves_nothing_while_every_hook_is_empty() {
        let store = crate::test_support::store();
        let input = PageInput {
            page_type: "note".into(),
            title: "A".into(),
            compiled_truth: "body".into(),
            ..PageInput::default()
        };
        store
            .put_page("a", &input, &PutPageOptions::default())
            .unwrap();
        store
            .write(|tx| {
                super::rename_slug_rows(
                    tx,
                    &crate::trust::WriteTrust::default(),
                    "default",
                    "a",
                    "b",
                )
            })
            .unwrap();
        let read = store.read().unwrap();
        assert!(
            crate::pages::read_page(&*read, "default", "a")
                .unwrap()
                .is_some()
        );
        assert!(
            crate::pages::read_page(&*read, "default", "b")
                .unwrap()
                .is_none()
        );
    }

    // The registered hooks of the source delete, the page delete and the rename.

    fn source(store: &crate::Store, id: &str) {
        store
            .upsert_source(&crate::sources::SourceInput {
                id: id.into(),
                ..Default::default()
            })
            .unwrap();
    }

    fn note(store: &crate::Store, source_id: &str, slug: &str) -> crate::pages::PageRecord {
        let input = PageInput {
            page_type: "note".into(),
            title: slug.into(),
            compiled_truth: "body".into(),
            ..PageInput::default()
        };
        let options = PutPageOptions {
            source_id: Some(source_id.into()),
            ..PutPageOptions::default()
        };
        store.put_page(slug, &input, &options).unwrap();
        crate::pages::read_page(&*store.read().unwrap(), source_id, slug)
            .unwrap()
            .unwrap()
    }

    fn secret(
        store: &crate::Store,
        source_id: &str,
        entry: &str,
        mac: char,
        page: Option<(&crate::pages::PageRecord, &str)>,
    ) {
        use crate::secret_store::{SecretEntryInsert, SecretOccurrenceInsert};
        store
            .insert_secret_entry(
                &SecretEntryInsert {
                    id: format!("ss_{entry}"),
                    source_id: source_id.into(),
                    rule: "token".into(),
                    ciphertext: "c".into(),
                    nonce: "n".into(),
                    tag: "t".into(),
                    key_id: "0123456789abcdef".into(),
                    key_host: String::new(),
                    value_mac: mac.to_string().repeat(64),
                },
                "any",
            )
            .unwrap();
        store
            .insert_secret_occurrence(&SecretOccurrenceInsert {
                entry_id: format!("ss_{entry}"),
                source_id: source_id.into(),
                page_id: page.map(|(p, _)| p.id as i64),
                slug: page.map(|(_, slug)| slug.into()),
                field: "compiled_truth".into(),
                origin: "capture".into(),
                commit: None,
                path: None,
                line: None,
                pre_field_sha256: None,
                created_by: String::new(),
            })
            .unwrap();
    }

    fn secret_keys(store: &crate::Store) -> usize {
        let mut n = 0;
        crate::kv::scan_prefix(
            &*store.read().unwrap(),
            &[crate::keys::SECRET_STORE],
            false,
            &mut |_, _| {
                n += 1;
                true
            },
        )
        .unwrap();
        n
    }

    #[test]
    fn a_source_delete_removes_the_sources_secret_entries_and_occurrences() {
        let store = crate::test_support::store();
        source(&store, "side");
        let page = note(&store, "side", "a");
        secret(&store, "side", "0123456789ab", 'a', Some((&page, "a")));
        source(&store, "keep");
        let kept = note(&store, "keep", "k");
        secret(&store, "keep", "ba9876543210", 'b', Some((&kept, "k")));
        let before = secret_keys(&store);

        assert!(store.delete_source_record("side", false).unwrap());

        assert_eq!(store.read_secret_entry("ss_0123456789ab").unwrap(), None);
        assert!(
            store
                .list_secret_occurrences("ss_0123456789ab")
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            store
                .find_secret_entry_by_mac("side", &"a".repeat(64))
                .unwrap(),
            None
        );
        assert!(store.secret_entry_exists("ss_ba9876543210").unwrap());
        assert_eq!(
            store
                .list_secret_occurrences("ss_ba9876543210")
                .unwrap()
                .len(),
            1
        );
        // Each source holds an entry, its MAC index, and an occurrence with its three indexes.
        assert_eq!(secret_keys(&store), before / 2);
    }

    #[test]
    fn a_page_delete_clears_the_page_id_of_its_secret_occurrences() {
        let store = crate::test_support::store();
        let page = note(&store, "default", "a");
        secret(&store, "default", "0123456789ab", 'a', Some((&page, "a")));
        store.delete_page("a", None).unwrap();

        let places = store.list_secret_occurrences("ss_0123456789ab").unwrap();
        assert_eq!(places.len(), 1);
        assert!(places[0]["page_id"].is_null(), "{places:?}");
        let mut by_page = 0;
        let mut prefix = vec![crate::keys::SECRET_STORE, 0x06];
        prefix.extend_from_slice(&page.id.to_be_bytes());
        crate::kv::scan_prefix(&*store.read().unwrap(), &prefix, false, &mut |_, _| {
            by_page += 1;
            true
        })
        .unwrap();
        assert_eq!(by_page, 0);
    }

    #[test]
    fn a_page_rename_moves_the_slug_of_its_secret_occurrences() {
        let store = crate::test_support::store();
        let page = note(&store, "default", "a");
        secret(&store, "default", "0123456789ab", 'a', Some((&page, "a")));
        store.update_slug("a", "b", None).unwrap();

        let places = store.list_secret_occurrences("ss_0123456789ab").unwrap();
        assert_eq!(places.len(), 1);
        assert_eq!(places[0]["slug"], "b");
    }

    #[test]
    fn a_source_delete_removes_the_guest_row_so_a_new_source_of_the_id_is_no_guest() {
        let store = crate::test_support::store();
        source(&store, "guests");
        store
            .upsert_guest_source("guests", &["w".into()], "unknown")
            .unwrap();
        assert!(store.delete_source_record("guests", false).unwrap());
        source(&store, "guests");
        let read = store.read().unwrap();
        assert!(
            crate::guest_sources::read_guest_row(&*read, "guests")
                .unwrap()
                .is_none()
        );
        assert!(!crate::guest_sources::source_is_guest(&*read, "guests").unwrap());
    }

    #[test]
    fn a_source_delete_removes_its_feedback_volunteer_and_nudge_rows() {
        use crate::retrieval_feedback::{
            EventPageInput, RatingBatchInput, RatingTargetInput, RetrievalEventInput,
        };
        use crate::takes::nudges::TakeNudgeFilter;
        use crate::volunteer_events::VolunteerEventInput;
        let store = crate::test_support::store();
        for id in ["side", "keep"] {
            source(&store, id);
            note(&store, id, "p");
        }
        let page = |source: &str| EventPageInput {
            source_id: source.into(),
            slug: "p".into(),
            content_hash: None,
            rank: 1,
            cited: false,
        };
        store
            .insert_retrieval_events(&[RetrievalEventInput {
                id: "e1".into(),
                client_id: "c".into(),
                op: "query".into(),
                pages: vec![page("side"), page("keep")],
                links: vec![],
            }])
            .unwrap();
        store
            .apply_retrieval_ratings(&RatingBatchInput {
                event_id: "e1".into(),
                client_id: "c".into(),
                signal: "explicit".into(),
                alpha: 0.5,
                targets: ["side", "keep"]
                    .iter()
                    .map(|s| RatingTargetInput {
                        kind: "page".into(),
                        source_id: (*s).into(),
                        key: "p".into(),
                        rating: 5,
                        content_hash: None,
                    })
                    .collect(),
            })
            .unwrap();
        let volunteered = |source: &str| VolunteerEventInput {
            source_id: source.into(),
            slug: "p".into(),
            confidence: 0.5,
            match_arm: "arm".into(),
            rationale: String::new(),
            channel: "op".into(),
            session_id: None,
            turn: None,
        };
        store
            .insert_volunteer_events(&[volunteered("side"), volunteered("keep")])
            .unwrap();
        let nudge = |source: &str| crate::takes::nudges::TakeNudgeInput {
            source_id: source.into(),
            take_id: Some(1),
            proposal_id: None,
            nudge_pattern: "p".into(),
            channel: None,
            wave_version: None,
            fired_at: None,
        };
        store.insert_take_nudge(&nudge("side")).unwrap();
        store.insert_take_nudge(&nudge("keep")).unwrap();

        assert!(store.delete_source_record("side", false).unwrap());

        let event = store.read_retrieval_event("e1").unwrap().unwrap();
        let sources: Vec<&str> = event["pages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["source_id"].as_str().unwrap())
            .collect();
        assert_eq!(sources, vec!["keep"], "event pages");
        let status = store.read_feedback_status().unwrap();
        assert_eq!(status["counts"]["ratings_explicit"], 1, "ratings: {status}");
        assert_eq!(status["counts"]["weights_total"], 1, "weights: {status}");
        assert_eq!(
            store.count_volunteer_events_for_slug("side", "p").unwrap(),
            0,
            "volunteer rows"
        );
        assert_eq!(
            store.count_volunteer_events_for_slug("keep", "p").unwrap(),
            1
        );
        let filter = |source: &str| TakeNudgeFilter {
            source_id: source.into(),
            take_id: None,
            proposal_id: None,
            nudge_pattern: None,
            wave_version: None,
        };
        assert!(
            store.list_take_nudges(&filter("side")).unwrap().is_empty(),
            "nudge rows"
        );
        assert_eq!(store.list_take_nudges(&filter("keep")).unwrap().len(), 1);
    }
}
