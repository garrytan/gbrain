//! Throwaway probe (never committed): does the Rust stale-fact census count a scope-page claim that a
//! `memory/scope` withdrawal covers?

mod memory_env;

use gbrain_store::facts::InsertFactsArgs;
use gbrain_store::facts::embed_backfill::StaleFactQuery;
use gbrain_store::pages::{PageInput, PutPageOptions};
use memory_env::brain;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

fn args<T: DeserializeOwned>(v: Value) -> T {
    serde_json::from_value(v).unwrap()
}

#[test]
fn probe_scope_withdrawal_vs_stale_census() {
    let b = brain("probe-scope-embed");
    let input: PageInput = args(json!({ "type": "note", "title": "scope", "compiled_truth": "x", "frontmatter": {} }));
    b.put_page("memory/scope", &input, &args::<PutPageOptions>(json!({ "sourceId": "default" }))).unwrap();
    let claim = "the scope page secret claim";
    let ids = b
        .insert_facts(&args::<InsertFactsArgs>(json!({ "rows": [{ "fact": claim, "entity_slug": null, "kind": "fact",
            "source": "notes", "visibility": "world", "source_markdown_slug": "memory/scope" }], "sourceId": "default" })))
        .unwrap();
    b.clock.advance(1);
    let q = || StaleFactQuery { source_id: "default".into(), model: "m1".into(), dims: 1536.0, after_id: "0".into(), last_id: "0".into(), limit: 0.0 };
    let before = b.read_stale_fact_embedding_census(&q()).unwrap();
    b.insert_fact_withdrawal("default", "world", claim, "memory/scope", None).unwrap();
    let after = b.read_stale_fact_embedding_census(&q()).unwrap();
    let mut lq = q();
    lq.last_id = "999999".into();
    lq.limit = 10.0;
    let batch = b.list_stale_fact_embedding_batch(&lq).unwrap();
    eprintln!("PROBE ids={ids} census_before={before} census_after_withdrawal={after} batch={}", json!(batch));
    // Case 2: the withdrawal first, then a new fact with the same claim text on the scope page.
    let claim2 = "a second scope claim re-saved after forget";
    b.insert_fact_withdrawal("default", "world", claim2, "memory/scope", None).unwrap();
    let ids2 = b
        .insert_facts(&args::<InsertFactsArgs>(json!({ "rows": [{ "fact": claim2, "entity_slug": null, "kind": "fact",
            "source": "notes", "visibility": "world", "source_markdown_slug": "memory/scope" }], "sourceId": "default" })))
        .unwrap();
    let batch2 = b.list_stale_fact_embedding_batch(&lq).unwrap();
    eprintln!("PROBE2 ids={ids2} batch={}", json!(batch2));
    let sent: Vec<String> = batch2.iter().filter(|r| r["not_withdrawn"] == json!(true)).map(|r| r["fact"].as_str().unwrap().to_string()).collect();
    eprintln!("PROBE sent-to-provider={sent:?}");
    assert!(!sent.contains(&claim.to_string()), "case 1: covered scope claim would be embedded");
    assert!(!sent.contains(&claim2.to_string()), "case 2: re-saved covered scope claim would be embedded");
}
