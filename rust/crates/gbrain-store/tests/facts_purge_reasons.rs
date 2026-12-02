//! `redactVersionChangeReasons` matches a lowered change reason as PostgreSQL's `lower()` does (each character on its own),
//! so a purged claim written with a capital sigma at the end of a word is found, as it is on the SQL engines.

mod common;

use common::{TempDir, open};
use gbrain_store::facts::purge_tx::RedactReasonsArgs;
use gbrain_store::pages::{PageInput, PutPageOptions};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

fn de<T: DeserializeOwned>(v: Value) -> T {
    serde_json::from_value(v).unwrap()
}

#[test]
fn a_change_reason_with_a_word_final_capital_sigma_is_redacted_as_postgres_lowers_it() {
    let dir = TempDir::new("redact-sigma");
    let store = open(&dir);
    let page: PageInput = de(json!({ "type": "note", "title": "a", "compiled_truth": "x" }));
    store
        .put_page("notes/a", &page, &PutPageOptions::default())
        .unwrap();
    let version = store
        .create_version_with("notes/a", None, Some("quoted ΟΔΟΣ 5 here"))
        .unwrap();
    let id = version["id"].as_u64().unwrap();
    // The needle is what the caller's JavaScript lowercases "Σ 5" to: a sigma that is not word-final.
    let args: RedactReasonsArgs = de(json!({
        "sourceId": "default", "needle": "σ 5", "reasonNeedle": "no such text",
    }));
    assert_eq!(
        store.redact_version_change_reasons(&args).unwrap(),
        [id],
        "PostgreSQL lowers the reason to ...οσ 5 and matches"
    );
    let reasons: Vec<Value> = store
        .get_versions("notes/a", &Default::default())
        .unwrap()
        .iter()
        .map(|v| v["replaced_because"].clone())
        .collect();
    assert_eq!(reasons, [json!("[purged]")]);
}
