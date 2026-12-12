//! `readPageVersion` and `readProposalTargetRevision` (`trust/page_version_reads.rs`): the rows of
//! `SELECT * FROM page_versions WHERE id = $1 AND page_id = $2` and of the proposal-to-page join
//! `closeProposal` reads (master 509054b0be, src/core/trust/page-handlers.ts).

mod memory_env;

use gbrain_store::pages::{PageInput, PutPageOptions};
use gbrain_store::trust::proposals::NewProposal;
use memory_env::{Brain, brain};
use serde_json::{Value, json};

fn put(b: &Brain, slug: &str, body: &str) -> Value {
    let input: PageInput = serde_json::from_value(json!({
        "type": "note", "title": slug, "compiled_truth": body, "timeline": "t",
        "frontmatter": { "k": 1 },
    }))
    .unwrap();
    let options: PutPageOptions = serde_json::from_value(json!({ "index": false })).unwrap();
    b.put_page(slug, &input, &options).unwrap()
}

fn proposal(b: &Brain, table: &str, id: i64) -> i64 {
    let new: NewProposal = serde_json::from_value(json!({
        "action": "forget", "sourceId": "default", "target": { "table": table, "id": id },
        "before": {}, "proposer": "test",
    }))
    .unwrap();
    b.insert_trust_proposal(&new).unwrap()["id"]
        .as_i64()
        .unwrap()
}

#[test]
fn a_version_reads_every_column_of_select_star_for_its_own_page_only() {
    let b = brain("page-version-reads");
    put(&b, "notes/a", "first");
    b.add_tag("notes/a", "a", None).unwrap();
    let made = b.create_version("notes/a", None).unwrap();
    let (id, page) = (
        made["id"].as_i64().unwrap(),
        made["page_id"].as_i64().unwrap(),
    );
    let row = b.read_page_version(id, page).unwrap().expect("the version");
    let mut cols: Vec<&str> = row
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    cols.sort_unstable();
    let mut want = vec![
        "id",
        "page_id",
        "compiled_truth",
        "frontmatter",
        "snapshot_at",
        "knowledge_revision",
        "timeline",
        "title",
        "type",
        "tags",
        "is_deleted",
        "source_path",
        "write_request_id",
        "write_principal_kind",
        "write_principal_id",
        "archived_write_request_id",
        "archived_principal_kind",
        "archived_principal_id",
        "trust_tier",
        "write_origin",
        "body_storage",
        "body_generation",
        "body_bytes",
        "content_hash",
        "change_reason",
        "successor_pruned",
    ];
    want.sort_unstable();
    assert_eq!(cols, want);
    assert_eq!(row["compiled_truth"], json!("first"));
    assert_eq!(row["timeline"], json!("t"));
    assert_eq!(row["title"], json!("notes/a"));
    assert_eq!(row["type"], json!("note"));
    assert_eq!(row["tags"], json!(["a"]));
    assert_eq!(row["frontmatter"], json!({ "k": 1 }));
    assert_eq!(row["is_deleted"], json!(false));
    assert_eq!(row["trust_tier"], json!("unknown"));
    assert_eq!(row["body_storage"], json!("inline"));
    // An inline snapshot leaves `content_hash` NULL (`INSERT INTO page_versions` in `createVersion` names no hash);
    // only a segmented snapshot copies the page's.
    assert_eq!(row["content_hash"], Value::Null);
    assert_eq!(row["successor_pruned"], Value::Null);
    assert!(
        row["snapshot_at"]
            .as_str()
            .unwrap()
            .starts_with("2027-01-15T08:00:00")
    );

    assert!(
        b.read_page_version(id, page + 1).unwrap().is_none(),
        "another page"
    );
    assert!(
        b.read_page_version(id + 1, page).unwrap().is_none(),
        "no such version"
    );
    assert!(b.read_page_version(-1, page).unwrap().is_none());
    assert!(b.read_page_version(id, -1).unwrap().is_none());
}

#[test]
fn a_proposal_reads_the_revision_of_the_page_it_targets() {
    let b = brain("proposal-target-revision");
    let page = put(&b, "notes/p", "body");
    let page_id = page["id"].as_i64().unwrap();
    let revision = page["knowledge_revision"].as_str().unwrap().to_string();
    let hit = proposal(&b, "pages", page_id);
    assert_eq!(
        b.read_proposal_target_revision(hit).unwrap(),
        Some(revision)
    );
    let other_table = proposal(&b, "facts", page_id);
    assert_eq!(b.read_proposal_target_revision(other_table).unwrap(), None);
    let gone = proposal(&b, "pages", page_id + 99);
    assert_eq!(b.read_proposal_target_revision(gone).unwrap(), None);
    assert_eq!(b.read_proposal_target_revision(hit + 999).unwrap(), None);
    assert_eq!(b.read_proposal_target_revision(-1).unwrap(), None);
}
