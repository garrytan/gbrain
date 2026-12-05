//! `guest_sources.rs`: the guest source rows and the notes in them.

mod memory_env;

use gbrain_store::pages::{PageInput, PutPageOptions, ReadScope};
use gbrain_store::sources::SourceInput;
use gbrain_store::trust::tier_reads::PageKeyRef;
use memory_env::{Brain, brain};

fn source(b: &Brain, id: &str, local_path: Option<&str>) {
    b.upsert_source(&SourceInput {
        id: id.into(),
        name: Some(id.into()),
        local_path: local_path.map(str::to_string),
        ..SourceInput::default()
    })
    .unwrap();
}

fn page(b: &Brain, source_id: &str, slug: &str) {
    let input = PageInput {
        page_type: "note".into(),
        title: slug.into(),
        compiled_truth: slug.into(),
        ..PageInput::default()
    };
    b.put_page(
        slug,
        &input,
        &PutPageOptions {
            source_id: Some(source_id.into()),
            ..PutPageOptions::default()
        },
    )
    .unwrap();
}

fn names(list: &[&str]) -> Vec<String> {
    list.iter().map(|s| s.to_string()).collect()
}

#[test]
fn the_first_write_keeps_the_writers_as_given_and_a_later_one_merges_by_byte() {
    let b = brain("guest-sources-merge");
    source(&b, "guest-a", None);
    let first = b
        .upsert_guest_source("guest-a", &names(&["ab"]), "external_untrusted")
        .unwrap();
    assert_eq!(first["source_id"], "guest-a");
    assert_eq!(first["writers"], serde_json::json!(["ab"]));
    // The conflict branch unions, de-duplicates and sorts by byte; the first ceiling stays.
    let second = b
        .upsert_guest_source("guest-a", &names(&["a/z", "a-z", "ab"]), "unknown")
        .unwrap();
    assert_eq!(second["writers"], serde_json::json!(["a-z", "a/z", "ab"]));
    assert_eq!(second["trust_ceiling"], "external_untrusted");
    let row = b.read_guest_source_row("guest-a").unwrap();
    assert_eq!(row.source_id.as_deref(), Some("guest-a"));
    assert_eq!(row.writers, Some(names(&["a-z", "a/z", "ab"])));
    assert!(!row.hidden);
}

#[test]
fn a_source_with_no_row_reads_none() {
    let b = brain("guest-sources-none");
    source(&b, "plain", None);
    assert_eq!(b.read_guest_source_row("plain").unwrap().source_id, None);
    assert_eq!(b.read_guest_source_row("missing").unwrap().source_id, None);
}

#[test]
fn a_row_needs_a_source_with_no_local_path_and_a_tier() {
    let b = brain("guest-sources-refusals");
    source(&b, "bound", Some("/tmp/repo"));
    source(&b, "free", None);
    let missing = b.upsert_guest_source("nope", &[], "unknown").unwrap_err();
    assert_eq!(missing.code, "constraint_violation");
    let bound = b.upsert_guest_source("bound", &[], "unknown").unwrap_err();
    assert!(bound.to_string().contains("guest_source_database_only"));
    let tier = b.upsert_guest_source("free", &[], "root").unwrap_err();
    assert_eq!(tier.code, "constraint_violation");
    assert_eq!(b.read_guest_source_row("free").unwrap().source_id, None);
    let nul = b
        .upsert_guest_source("free", &names(&["a\0b"]), "unknown")
        .unwrap_err();
    assert_eq!(nul.code, "invalid_argument");
}

#[test]
fn guest_notes_list_live_pages_of_rows_only_by_source_byte_order() {
    let b = brain("guest-sources-notes");
    for id in ["ab", "a0", "a-z", "plain", "gone"] {
        source(&b, id, None);
        page(&b, id, "shared");
    }
    for id in ["ab", "a0", "a-z", "gone"] {
        b.upsert_guest_source(id, &[], "external_untrusted")
            .unwrap();
    }
    b.soft_delete_page("shared", Some("gone")).unwrap();
    let ids = |rows: Vec<serde_json::Value>| -> Vec<String> {
        rows.iter()
            .map(|r| r["source_id"].as_str().unwrap().to_string())
            .collect()
    };
    // en_US would put `a0` before `a-z`; the byte order puts `a-z` first.
    assert_eq!(
        ids(b.list_guest_notes("shared", None).unwrap()),
        ["a-z", "a0", "ab"]
    );
    assert_eq!(
        ids(b.list_guest_notes("shared", Some("a0")).unwrap()),
        ["a0"]
    );
    assert!(
        b.list_guest_notes("shared", Some("plain"))
            .unwrap()
            .is_empty()
    );
    assert!(b.list_guest_notes("missing", None).unwrap().is_empty());
    assert!(b.list_guest_notes("a\0b", None).is_err());
}

#[test]
fn a_source_with_a_guest_row_takes_no_local_path() {
    let b = brain("guest-sources-local-path");
    source(&b, "guests", None);
    b.upsert_guest_source("guests", &[], "external_untrusted")
        .unwrap();
    let refused = b
        .attach_source_path("guests", "/srv/guests", None, None)
        .unwrap_err();
    assert!(
        refused.message.starts_with("guest_source_database_only:"),
        "{}",
        refused.message
    );
    let upserted = b
        .upsert_source(&SourceInput {
            id: "guests".into(),
            local_path: Some("/srv/guests".into()),
            ..SourceInput::default()
        })
        .unwrap_err();
    assert!(
        upserted.message.starts_with("guest_source_database_only:"),
        "{}",
        upserted.message
    );
    assert!(b.has_guest_source_row("guests").unwrap());
}

#[test]
fn a_page_in_a_guest_source_is_refused_without_a_listed_writer() {
    let b = brain("guest-sources-page-rule");
    source(&b, "guests", None);
    b.upsert_guest_source(
        "guests",
        &names(&["oauth_client:broker-a"]),
        "external_untrusted",
    )
    .unwrap();
    let input = PageInput {
        page_type: "note".into(),
        title: "t".into(),
        compiled_truth: "words".into(),
        ..PageInput::default()
    };
    let refused = b
        .put_page(
            "notes/a",
            &input,
            &PutPageOptions {
                source_id: Some("guests".into()),
                ..PutPageOptions::default()
            },
        )
        .unwrap_err();
    assert_eq!(refused.code, "guest_source_guard:pages");
    assert_eq!(
        refused.message,
        "source_writer_restricted: only the listed writers of a guest source may create its pages"
    );
}

const REQUEST: &str = "0b9c4f0e-1a2b-4c3d-8e4f-5a6b7c8d9e01";

/// Runs `f` with the write context of one request: the principal that writes it, the tier it
/// declares and the guest note it publishes (`gbrain.guest_note`, set to a request id).
fn as_writer(b: &Brain, principal: &str, guest_note: Option<&str>, f: impl FnOnce(&Brain)) {
    let mut names = vec![
        "gbrain.write_request",
        "gbrain.write_principal_kind",
        "gbrain.write_principal_id",
        "gbrain.write_trust_tier",
    ];
    let (kind, id) = principal.split_once(':').unwrap();
    let mut values = vec![REQUEST, kind, id, "operator_curated"];
    if let Some(note) = guest_note {
        names.push("gbrain.guest_note");
        values.push(note);
    }
    let owned = |v: Vec<&str>| v.into_iter().map(String::from).collect::<Vec<_>>();
    b.apply_write_trust(&owned(names), &owned(values)).unwrap();
    f(b);
    b.clear_write_trust();
}

fn write_page(
    b: &Brain,
    source_id: &str,
    slug: &str,
    text: &str,
) -> gbrain_store::error::Result<()> {
    let input = PageInput {
        page_type: "note".into(),
        title: slug.into(),
        compiled_truth: text.into(),
        ..PageInput::default()
    };
    b.put_page(
        slug,
        &input,
        &PutPageOptions {
            source_id: Some(source_id.into()),
            ..PutPageOptions::default()
        },
    )
    .map(|_| ())
}

fn stored(b: &Brain, source_id: &str, slug: &str) -> Option<(String, String)> {
    let scope = ReadScope {
        source_id: Some(source_id.into()),
        ..ReadScope::default()
    };
    let snapshot = b.read_page_snapshot(slug, &scope).unwrap()?;
    let tiers = b
        .list_page_trust_tiers_by_key(&[PageKeyRef {
            source_id: source_id.into(),
            slug: slug.into(),
        }])
        .unwrap();
    Some((
        snapshot["page"]["compiled_truth"]
            .as_str()
            .unwrap()
            .to_string(),
        tiers[0]["trust_tier"].as_str().unwrap().to_string(),
    ))
}

#[test]
fn a_listed_writer_writes_a_guest_page_only_as_its_own_guest_note_and_the_tier_is_capped() {
    let b = brain("guest-sources-attribution");
    source(&b, "guests", None);
    source(&b, "plain", None);
    b.upsert_guest_source(
        "guests",
        &names(&["oauth_client:broker-a"]),
        "external_untrusted",
    )
    .unwrap();
    let broker = "oauth_client:broker-a";
    let code = |r: gbrain_store::error::Result<()>| {
        let e = r.unwrap_err();
        (
            e.code.to_string(),
            e.message.split(':').next().unwrap().to_string(),
        )
    };
    let guard = |rule: &str| ("guest_source_guard:pages".to_string(), rule.to_string());

    // A listed writer with no guest note, or a note naming another request, is refused.
    as_writer(&b, broker, None, |b| {
        assert_eq!(
            code(write_page(b, "guests", "notes/a", "first")),
            guard("guest_attribution_missing")
        );
    });
    as_writer(
        &b,
        broker,
        Some("0b9c4f0e-1a2b-4c3d-8e4f-5a6b7c8d9e02"),
        |b| {
            assert_eq!(
                code(write_page(b, "guests", "notes/a", "first")),
                guard("guest_attribution_missing")
            );
        },
    );
    // A writer that is not listed is refused even with a matching guest note.
    as_writer(&b, "oauth_client:stranger", Some(REQUEST), |b| {
        assert_eq!(
            code(write_page(b, "guests", "notes/a", "first")),
            guard("source_writer_restricted")
        );
    });
    assert_eq!(stored(&b, "guests", "notes/a"), None);

    // The listed writer's own guest note is stored, and its declared tier is capped.
    as_writer(&b, broker, Some(REQUEST), |b| {
        write_page(b, "guests", "notes/a", "first").unwrap();
        // The same write outside a guest source keeps the declared tier: the cap is the guest rule's.
        write_page(b, "plain", "notes/a", "first").unwrap();
    });
    assert_eq!(
        stored(&b, "guests", "notes/a"),
        Some(("first".into(), "external_untrusted".into()))
    );
    assert_eq!(
        stored(&b, "plain", "notes/a"),
        Some(("first".into(), "operator_curated".into()))
    );

    // A content change follows the same rule, and a refused one leaves the page as it was.
    as_writer(&b, broker, None, |b| {
        assert_eq!(
            code(write_page(b, "guests", "notes/a", "second")),
            guard("guest_attribution_missing")
        );
    });
    as_writer(&b, "oauth_client:stranger", Some(REQUEST), |b| {
        assert_eq!(
            code(write_page(b, "guests", "notes/a", "second")),
            guard("source_writer_restricted")
        );
    });
    assert_eq!(
        stored(&b, "guests", "notes/a"),
        Some(("first".into(), "external_untrusted".into()))
    );
    as_writer(&b, broker, Some(REQUEST), |b| {
        write_page(b, "guests", "notes/a", "second").unwrap();
    });
    assert_eq!(
        stored(&b, "guests", "notes/a"),
        Some(("second".into(), "external_untrusted".into()))
    );
}
