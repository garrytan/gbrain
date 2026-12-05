//! The class of a page in a guest source (`cli_reads/precedence.rs`): a source that has a guest row is a guest source
//! even when its config no longer says so, as `guestSourceSql` and `readPageTrustRows`' `guest` column judge it.

mod common;

use common::{TempDir, open};
use gbrain_store::Store;
use gbrain_store::cli_reads::import::{PageTrustKey, PageTrustLookup};
use gbrain_store::pages::{PageInput, PutPageOptions};
use gbrain_store::sources::SourceInput;

fn trust(store: &Store, source_id: &str) -> (bool, String) {
    let rows = store
        .read_page_trust_rows(&PageTrustLookup {
            keys: vec![PageTrustKey {
                source_id: source_id.into(),
                slug: "notes/a".into(),
            }],
            ..PageTrustLookup::default()
        })
        .unwrap();
    (rows[0].guest, rows[0].precedence.clone())
}

#[test]
fn a_page_in_a_source_with_only_a_guest_row_has_the_external_class() {
    let dir = TempDir::new("precedence-guest-row");
    let store = open(&dir);
    store
        .upsert_source(&SourceInput {
            id: "visitors".into(),
            name: Some("visitors".into()),
            ..SourceInput::default()
        })
        .unwrap();
    store
        .put_page(
            "notes/a",
            &PageInput {
                page_type: "note".into(),
                title: "A".into(),
                compiled_truth: "a".into(),
                ..PageInput::default()
            },
            &PutPageOptions {
                source_id: Some("visitors".into()),
                ..PutPageOptions::default()
            },
        )
        .unwrap();
    assert_eq!(trust(&store, "visitors"), (false, "curated".into()));

    // The guest row alone, with no `guest` in the source's config.
    store
        .upsert_guest_source("visitors", &["someone".to_string()], "external_untrusted")
        .unwrap();
    assert_eq!(trust(&store, "visitors"), (true, "external".into()));
}
