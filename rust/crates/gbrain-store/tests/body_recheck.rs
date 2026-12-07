//! The unchanged-body recheck reads of doctor's `atom_provenance_drift` (`listBodyRecheckGroups`,
//! `readBodyRecheckPage`, `listBodyRecheckVersions`), matched to the PGLite engine.

mod common;

use common::{TempDir, open};
use gbrain_store::Store;
use gbrain_store::pages::{PageInput, PutPageOptions};
use serde_json::{Value, json};

fn put(store: &Store, slug: &str, page_type: &str, frontmatter: Value) -> u64 {
    let input: PageInput = serde_json::from_value(
        json!({"type": page_type, "title": slug, "compiled_truth": "body", "frontmatter": frontmatter}),
    )
    .unwrap();
    let opts: PutPageOptions = serde_json::from_value(json!({"sourceId": "default"})).unwrap();
    store.put_page(slug, &input, &opts).unwrap();
    store
        .read_page_id_in_source(slug, "default")
        .unwrap()
        .unwrap()
}

fn atom(store: &Store, slug: &str, hash: &str, source_slug: &str, extra: Value) {
    let mut fm = json!({"source_hash": hash, "source_slug": source_slug});
    for (k, v) in extra.as_object().unwrap() {
        fm[k] = v.clone();
    }
    put(store, slug, "atom", fm);
}

#[test]
fn groups_count_drifted_atoms_of_live_inline_pages_by_page_then_byte_hash() {
    let dir = TempDir::new("body-recheck-groups");
    let store = open(&dir);
    let origin = put(&store, "notes/origin", "note", json!({}));
    atom(
        &store,
        "atoms/b1",
        "bbbbbbbbbbbbbbbb",
        "notes/origin",
        json!({}),
    );
    atom(
        &store,
        "atoms/b2",
        "bbbbbbbbbbbbbbbb",
        "notes/origin",
        json!({}),
    );
    atom(
        &store,
        "atoms/upper",
        "Aaaaaaaaaaaaaaaa",
        "notes/origin",
        json!({}),
    );
    // Not counted: a short hash, an unmanaged pending marker, an atom of a missing page, an unbound atom.
    atom(&store, "atoms/short", "abc", "notes/origin", json!({}));
    atom(
        &store,
        "atoms/pending",
        "pending:cccccccccccccccc",
        "notes/origin",
        json!({}),
    );
    atom(
        &store,
        "atoms/gone",
        "dddddddddddddddd",
        "notes/missing",
        json!({}),
    );
    atom(&store, "atoms/unbound", "eeeeeeeeeeeeeeee", "", json!({}));
    // A managed atom sheds its pending marker.
    atom(
        &store,
        "atoms/managed",
        "pending:ffffffffffffffff",
        "notes/origin",
        json!({"managed_extraction": "true"}),
    );
    let groups = store.list_body_recheck_groups().unwrap();
    assert_eq!(
        groups,
        vec![
            json!({"page_id": origin, "sh": "Aaaaaaaaaaaaaaaa", "n": 1}),
            json!({"page_id": origin, "sh": "bbbbbbbbbbbbbbbb", "n": 2}),
            json!({"page_id": origin, "sh": "ffffffffffffffff", "n": 1}),
        ]
    );
    let page = store
        .read_body_recheck_page(origin as i64)
        .unwrap()
        .unwrap();
    assert_eq!(
        page,
        json!({"body_storage": "inline", "compiled_truth": "body", "timeline": ""})
    );
    assert!(store.read_body_recheck_page(987_654).unwrap().is_none());
    assert!(store.list_body_recheck_versions(-1).unwrap().is_empty());
}

fn put_hashed(store: &Store, slug: &str, content_hash: &str) -> u64 {
    let input: PageInput = serde_json::from_value(json!({
        "type": "note", "title": slug, "compiled_truth": "body", "content_hash": content_hash, "frontmatter": {},
    }))
    .unwrap();
    let opts: PutPageOptions = serde_json::from_value(json!({"sourceId": "default"})).unwrap();
    store.put_page(slug, &input, &opts).unwrap();
    store
        .read_page_id_in_source(slug, "default")
        .unwrap()
        .unwrap()
}

#[test]
fn a_managed_atom_a_run_reused_at_the_pages_content_is_counted_not_grouped() {
    let dir = TempDir::new("body-recheck-reused");
    let store = open(&dir);
    let page_hash = "1111111111111111aaaa";
    let origin = put_hashed(&store, "notes/origin", page_hash);
    let managed = json!({"managed_extraction": "true"});
    atom(
        &store,
        "atoms/reused",
        "ffffffffffffffff",
        "notes/origin",
        managed.clone(),
    );
    atom(
        &store,
        "atoms/other-edition",
        "eeeeeeeeeeeeeeee",
        "notes/origin",
        managed,
    );
    atom(
        &store,
        "atoms/unmanaged",
        "ffffffffffffffff",
        "notes/origin",
        json!({}),
    );
    let incarnation =
        store.read_source_membership("default").unwrap().unwrap()["incarnation"].clone();
    let checkpoint = |atoms_hash: &str, extra: Value| {
        let mut entry = json!({
            "kind": "page", "sourceId": "default", "incarnation": incarnation, "pageId": origin,
            "contentHash": page_hash, "atomsContentHash": atoms_hash,
        });
        for (k, v) in extra.as_object().unwrap() {
            entry[k] = v.clone();
        }
        json!([entry])
    };
    // Before any checkpoint every drifted atom is a group.
    assert_eq!(store.count_reused_managed_atoms().unwrap(), 0);
    let drifted = vec![
        json!({"page_id": origin, "sh": "eeeeeeeeeeeeeeee", "n": 1}),
        json!({"page_id": origin, "sh": "ffffffffffffffff", "n": 2}),
    ];
    assert_eq!(store.list_body_recheck_groups().unwrap(), drifted);
    // A failed run is not a reuse.
    store
        .write_op_checkpoint_record(
            "managed-atoms",
            "failed",
            Some(&checkpoint("ffffffffffffffffzzzz", json!({"failure": "x"}))),
        )
        .unwrap();
    assert_eq!(store.count_reused_managed_atoms().unwrap(), 0);
    assert_eq!(store.list_body_recheck_groups().unwrap(), drifted);
    // A whole run that reused the atoms at the page's current content is.
    store
        .write_op_checkpoint_record(
            "managed-atoms",
            "reused",
            Some(&checkpoint("ffffffffffffffffzzzz", json!({}))),
        )
        .unwrap();
    assert_eq!(store.count_reused_managed_atoms().unwrap(), 1);
    assert_eq!(
        store.list_body_recheck_groups().unwrap(),
        vec![
            json!({"page_id": origin, "sh": "eeeeeeeeeeeeeeee", "n": 1}),
            json!({"page_id": origin, "sh": "ffffffffffffffff", "n": 1}),
        ]
    );
}
