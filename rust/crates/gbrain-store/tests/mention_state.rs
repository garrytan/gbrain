//! The mention pass's records (mention_state.rs): status rows, page state, saved entries, the due tests the reads use,
//! the plain-mention link deletes, and the cascades of a page and a source delete.

mod common;

use common::{TempDir, open};
use gbrain_store::Store;
use gbrain_store::cli_reads::entities::MentionDueQuery;
use gbrain_store::error::StoreError;
use gbrain_store::links::AddLinkOptions;
use gbrain_store::mention_state::{EntryKeyRow, MentionStatusPatch, PageRevisionInput};
use gbrain_store::pages::{PageInput, PutPageOptions};
use serde_json::{Value, json};

fn put(store: &Store, slug: &str, page_type: &str, body: &str) -> (i64, String) {
    let input: PageInput = serde_json::from_value(
        json!({"type": page_type, "title": slug, "compiled_truth": body, "frontmatter": {}}),
    )
    .unwrap();
    store
        .put_page(slug, &input, &PutPageOptions::default())
        .unwrap();
    let rows = store
        .read_page_stamp_times(&[slug.to_owned()], &["default".to_owned()])
        .unwrap();
    assert_eq!(rows.len(), 1);
    let rev = store.read_page_revision_for_share("default", slug).unwrap();
    let revision = rev[0]["revision"].as_str().unwrap().to_owned();
    let due = store.list_mention_due_pages("default", 7, 0, 100).unwrap();
    let id = due
        .iter()
        .find(|p| p.slug == slug)
        .map(|p| p.id as i64)
        .unwrap();
    (id, revision)
}

fn patch(
    state: &str,
    pending: Option<i64>,
    bump: bool,
    fingerprint: Option<&str>,
    set: bool,
) -> MentionStatusPatch {
    serde_json::from_value(json!({
        "state": state, "pending": pending, "bumpGeneration": bump, "fingerprint": fingerprint, "setFingerprint": set,
    }))
    .unwrap()
}

fn due(store: &Store) -> u64 {
    let q: MentionDueQuery =
        serde_json::from_value(json!({ "sourceId": "default", "mentionVersion": 7 })).unwrap();
    store.count_pages_due_for_mentions(&q).unwrap()
}

#[test]
fn status_rows_bump_generations_keep_fingerprints_and_refuse_bad_states() {
    let dir = TempDir::new("mention-status");
    let store = open(&dir);
    let ids = vec!["default".to_owned()];
    assert_eq!(
        store.read_mention_generations(&ids).unwrap(),
        Vec::<Value>::new()
    );
    store
        .write_mention_index_status(
            "default",
            &patch("pending", Some(3), true, Some("fp;1"), true),
        )
        .unwrap();
    store
        .write_mention_index_status("default", &patch("complete", None, true, None, false))
        .unwrap();
    assert_eq!(
        store.read_mention_generations(&ids).unwrap(),
        vec![json!({ "source_id": "default", "generation": "2" })]
    );
    assert_eq!(
        store.read_mention_status_states(&ids).unwrap(),
        vec![json!({ "source_id": "default", "state": "complete" })]
    );
    assert_eq!(
        store.read_mention_policy_fingerprints(&ids).unwrap(),
        vec![json!({ "source_id": "default", "policy_fingerprint": "fp;1" })]
    );
    assert!(
        store
            .write_mention_index_status("default", &patch("bogus", None, false, None, false))
            .is_err()
    );
    assert!(
        store
            .write_mention_index_status("missing", &patch("pending", None, false, None, false))
            .is_err()
    );
    assert_eq!(store.read_mention_last_pass(Some("default")).unwrap(), None);
}

#[test]
fn a_tail_reset_marks_the_pages_after_an_id_and_the_listed_pages_due() {
    let dir = TempDir::new("mention-tail-reset");
    let store = open(&dir);
    let (a, rev_a) = put(&store, "notes/a", "note", "Alpha");
    let (b, rev_b) = put(&store, "notes/b", "note", "Beta");
    let (c, rev_c) = put(&store, "notes/c", "note", "Gamma");
    let pages = vec![
        PageRevisionInput {
            id: a,
            revision: rev_a,
        },
        PageRevisionInput {
            id: b,
            revision: rev_b,
        },
        PageRevisionInput {
            id: c,
            revision: rev_c,
        },
    ];
    store
        .upsert_page_mention_state("default", &pages, 7, "4")
        .unwrap();
    assert_eq!(due(&store), 0);
    // Pages after b: only c. The source rows before it stay current.
    store
        .reset_mention_revisions(Some(&["default".to_string()]), Some(&[]), Some(b))
        .unwrap();
    assert_eq!(due(&store), 1);
    // The listed pages join the tail.
    store
        .upsert_page_mention_state("default", &pages, 7, "4")
        .unwrap();
    store
        .reset_mention_revisions(Some(&["default".to_string()]), Some(&[a]), Some(b))
        .unwrap();
    assert_eq!(due(&store), 2);
    // Another source's pages are not in the tail.
    store
        .upsert_page_mention_state("default", &pages, 7, "4")
        .unwrap();
    store
        .reset_mention_revisions(Some(&["other".to_string()]), Some(&[]), Some(0))
        .unwrap();
    assert_eq!(due(&store), 0);
}

#[test]
fn page_state_makes_a_page_current_until_its_content_or_a_reset_moves_it() {
    let dir = TempDir::new("mention-page-state");
    let store = open(&dir);
    let (a, rev_a) = put(&store, "notes/a", "note", "Alpha");
    let (b, rev_b) = put(&store, "notes/b", "note", "Beta");
    assert_eq!(due(&store), 2);
    let pages = vec![
        PageRevisionInput {
            id: a,
            revision: rev_a.clone(),
        },
        PageRevisionInput {
            id: b,
            revision: rev_b,
        },
    ];
    store
        .upsert_page_mention_state("default", &pages, 7, "4")
        .unwrap();
    assert_eq!(due(&store), 0);
    store
        .reset_mention_revisions(None, Some(&[b]), None)
        .unwrap();
    assert_eq!(due(&store), 1);
    put(&store, "notes/a", "note", "Alpha changed");
    assert_eq!(due(&store), 2);
    store
        .reset_source_mention_index_revisions("default")
        .unwrap();
    store.delete_page("notes/a", None).unwrap();
    assert_eq!(due(&store), 1);
    assert!(
        store
            .upsert_page_mention_state(
                "default",
                &[PageRevisionInput {
                    id: a,
                    revision: rev_a
                }],
                7,
                "0"
            )
            .is_err()
    );
}

#[test]
fn entries_and_plain_mention_links_are_kept_and_removed_per_source() {
    let dir = TempDir::new("mention-entries");
    let store = open(&dir);
    put(&store, "people/alice", "person", "Alice");
    put(&store, "notes/n", "note", "Alice wrote this");
    let entry = |n: &str, t: &str| EntryKeyRow {
        source_id: "default".into(),
        name_norm: n.into(),
        target_slug: t.into(),
        case_sensitive: false,
    };
    store
        .apply_gazetteer_entry_changes(
            "default",
            &[],
            &[entry("alice", "people/alice"), entry("al", "people/alice")],
        )
        .unwrap();
    store
        .apply_gazetteer_entry_changes("default", &[entry("al", "people/alice")], &[])
        .unwrap();
    assert_eq!(
        store.list_gazetteer_entry_keys("default").unwrap(),
        vec![entry("alice", "people/alice")]
    );
    let link = |source: &str| AddLinkOptions {
        link_type: Some("mentions".into()),
        link_source: Some(source.into()),
        ..Default::default()
    };
    store
        .add_link("notes/n", "people/alice", &link("mentions"))
        .unwrap();
    assert_eq!(
        store.list_mention_link_origins("default").unwrap(),
        vec![json!({ "slug": "notes/n" })]
    );
    assert_eq!(
        store
            .delete_source_mention_links("default", None)
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        store.list_mention_link_origins("default").unwrap(),
        Vec::<Value>::new()
    );
    store
        .add_link("notes/n", "people/alice", &link("manual"))
        .unwrap();
    assert_eq!(
        store
            .delete_source_mention_links("default", None)
            .unwrap()
            .len(),
        0
    );
    store.clear_mention_source_index("default").unwrap();
    assert_eq!(
        store.list_gazetteer_entry_keys("default").unwrap(),
        Vec::<EntryKeyRow>::new()
    );
}

/// The error Postgres raises for a NUL byte in a text parameter: SQLSTATE 22021 (`invalid_byte_sequence`) and its own
/// message, with no member name in front.
fn nul() -> StoreError {
    StoreError::new(
        "invalid_byte_sequence",
        "invalid byte sequence for encoding \"UTF8\": 0x00",
    )
}

/// The Rust engine arm serves none of these members, so no TypeScript parity case can run them: the SQL they stand for
/// (src/core/mentions/pass.ts) binds each text before it runs, and Postgres refuses a NUL byte there before any check
/// constraint, foreign key or uuid cast.
#[test]
fn a_nul_byte_in_a_bound_text_is_refused_as_postgres_refuses_it_before_any_other_error() {
    let dir = TempDir::new("mention-nul");
    let store = open(&dir);
    let (a, rev_a) = put(&store, "notes/a", "note", "Alpha");
    let page = |id: i64, revision: &str| PageRevisionInput {
        id,
        revision: revision.to_owned(),
    };

    // scrubPurgedGazetteerEntries: the source, then each slug; an empty slug list still binds the source.
    for (source, slugs) in [
        ("def\0ault", vec![]),
        ("def\0ault", vec!["notes/a".to_owned()]),
        (
            "default",
            vec!["notes/a".to_owned(), "notes/b\0".to_owned()],
        ),
    ] {
        assert_eq!(
            store
                .scrub_purged_gazetteer_entries(source, &slugs)
                .unwrap_err(),
            nul()
        );
    }

    // writeMentionIndexStatus: the state, the fingerprint and the error are bound before the state check constraint runs.
    for (source, state, fingerprint, error) in [
        ("def\0ault", "ok", None, None),
        ("default", "ok\0", None, None),
        ("default", "nonsense\0", None, None),
        ("default", "ok", Some("fp\0"), None),
        ("default", "ok", None, Some("boom\0")),
    ] {
        let p: MentionStatusPatch = serde_json::from_value(json!({
            "state": state, "pending": null, "bumpGeneration": false, "fingerprint": fingerprint,
            "setFingerprint": false, "error": error,
        }))
        .unwrap();
        assert_eq!(
            store.write_mention_index_status(source, &p).unwrap_err(),
            nul()
        );
    }
    assert_eq!(
        store
            .read_mention_generations(&["default".to_owned()])
            .unwrap(),
        Vec::<Value>::new()
    );

    // upsertPageAliasState and upsertPageMentionState: the source and every revision are bound before a revision is cast
    // as a uuid, so a NUL in a later revision beats a malformed earlier one.
    let bad = page(a, "not-a-uuid");
    let with_nul = page(a, &format!("{rev_a}\0"));
    for (source, pages) in [
        ("def\0ault", vec![page(a, &rev_a)]),
        ("default", vec![with_nul.clone()]),
        ("default", vec![bad.clone(), with_nul.clone()]),
    ] {
        assert_eq!(
            store
                .upsert_page_alias_state(source, &pages, 3)
                .unwrap_err(),
            nul()
        );
        assert_eq!(
            store
                .upsert_page_mention_state(source, &pages, 7, "4")
                .unwrap_err(),
            nul()
        );
    }
    assert_eq!(due(&store), 1, "a refused upsert recorded nothing");

    // upsertPageMentionState binds the source, the ids, the revisions, the version and then the generation; a revision is cast
    // as a uuid only when the statement runs. So a NUL in the source or a revision beats a malformed generation, a NUL in the
    // generation beats a malformed one, a malformed generation beats a malformed revision, and the generation text is never
    // read before the earlier parameters.
    let ok = page(a, &rev_a);
    for (source, pages, generation) in [
        ("def\0ault", vec![ok.clone()], "bad"),
        ("default", vec![with_nul.clone()], "bad"),
        ("default", vec![bad.clone(), with_nul.clone()], "bad"),
        ("default", vec![ok.clone()], "1\0"),
        ("default", vec![ok.clone()], "bad\0"),
        ("default", vec![bad.clone()], "1\0"),
        ("default", vec![bad.clone()], "bad\0"),
    ] {
        assert_eq!(
            store
                .upsert_page_mention_state(source, &pages, 7, generation)
                .unwrap_err(),
            nul(),
            "{source:?} {pages:?} {generation:?}"
        );
    }
    let bigint = |e: StoreError| {
        assert_eq!(e.message, "invalid input syntax for type bigint: \"bad\"");
    };
    bigint(
        store
            .upsert_page_mention_state("default", std::slice::from_ref(&bad), 7, "bad")
            .unwrap_err(),
    );
    bigint(
        store
            .upsert_page_mention_state("default", std::slice::from_ref(&ok), 7, "bad")
            .unwrap_err(),
    );
    assert!(
        store
            .upsert_page_mention_state("default", std::slice::from_ref(&bad), 7, "4")
            .unwrap_err()
            .message
            .contains("invalid input syntax for type uuid"),
        "a malformed revision with a good generation is the uuid cast"
    );
    assert_eq!(due(&store), 1, "a refused upsert recorded nothing");

    // applyGazetteerEntryChanges: the source, then each removed and added entry.
    let entry = |n: &str, t: &str| EntryKeyRow {
        source_id: "default".into(),
        name_norm: n.into(),
        target_slug: t.into(),
        case_sensitive: false,
    };
    for (source, removed, added) in [
        ("def\0ault", vec![], vec![]),
        ("default", vec![entry("al\0ice", "notes/a")], vec![]),
        ("default", vec![], vec![entry("alice", "notes/a\0")]),
    ] {
        assert_eq!(
            store
                .apply_gazetteer_entry_changes(source, &removed, &added)
                .unwrap_err(),
            nul()
        );
    }
    assert_eq!(
        store.list_gazetteer_entry_keys("default").unwrap(),
        Vec::<EntryKeyRow>::new()
    );
}
