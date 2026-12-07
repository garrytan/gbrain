//! The facts arm's source-page read (`list_fact_source_pages`, facts/recall.rs): for each fact, the live page it is held on
//! when that page is not its entity. A page marked for re-derive is hidden from it, as `rederiveHiddenSql('pages', 'p')`
//! hides it from the SQL read (`src/core/engine-sql/facts-recall.ts`).

mod memory_env;

use gbrain_store::facts::InsertFactsArgs;
use gbrain_store::generations::needs_rederive::MarkRederiveArgs;
use memory_env::{Brain, brain};
use serde_json::{Value, json};

fn args<T: serde::de::DeserializeOwned>(v: Value) -> T {
    serde_json::from_value(v).unwrap()
}

fn page(b: &Brain, slug: &str) {
    let input: gbrain_store::pages::PageInput =
        args(json!({ "type": "note", "title": slug, "compiled_truth": "x", "frontmatter": {} }));
    b.put_page(slug, &input, &args(json!({}))).unwrap();
}

/// One fact of `people/alice` held on `held_on`, its id.
fn fact(b: &Brain, held_on: &str, row: u32) -> f64 {
    let out = b
        .insert_facts(&args::<InsertFactsArgs>(json!({
            "rows": [{ "fact": format!("held on {held_on}"), "entity_slug": "people/alice", "source_markdown_slug": held_on,
                "row_num": row, "kind": "fact", "visibility": "world", "source": "fence" }],
            "sourceId": "default",
        })))
        .unwrap();
    out["ids"][0].as_f64().unwrap()
}

#[test]
fn a_page_marked_for_rederive_is_not_a_fact_source_page() {
    let b = brain("fact-source-pages-rederive");
    page(&b, "meetings/open");
    page(&b, "meetings/marked");
    let open = fact(&b, "meetings/open", 1);
    let marked = fact(&b, "meetings/marked", 2);
    let before = b.list_fact_source_pages(&[open, marked]).unwrap();
    assert_eq!(before.len(), 2, "both pages are live before the mark");
    let marked_page = before
        .iter()
        .find(|r| r["slug"] == "meetings/marked")
        .map(|r| r["page_id"].as_u64().unwrap())
        .unwrap();
    b.mark_needs_rederive(&args::<MarkRederiveArgs>(json!({
        "table": "pages", "ids": [marked_page.to_string()], "sourceId": "default",
        "reason": "purged", "hiddenNow": [],
    })))
    .unwrap();
    let after = b.list_fact_source_pages(&[open, marked]).unwrap();
    let slugs: Vec<&str> = after.iter().map(|r| r["slug"].as_str().unwrap()).collect();
    assert_eq!(slugs, ["meetings/open"]);
}
