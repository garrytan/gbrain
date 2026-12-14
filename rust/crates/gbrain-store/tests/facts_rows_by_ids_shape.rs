//! SQL-shaped fact reads retain fence and ontology columns omitted by the public FactRow view.
mod memory_env;

use gbrain_store::facts::InsertFactsArgs;
use gbrain_store::facts::remember_reads::RowsByIdsArgs;
use memory_env::brain;
use serde_json::{Value, json};

#[test]
fn fact_id_rows_keep_sql_fence_columns_and_nulls() {
    let b = brain("fact-id-sql-shape");
    let inserted = b
        .insert_facts(
            &serde_json::from_value::<InsertFactsArgs>(json!({
                "sourceId": "default", "rows": [
                    { "fact": "A fenced example.", "source": "chat", "row_num": 3,
                      "source_markdown_slug": "notes/example" },
                    { "fact": "A database-only example.", "source": "chat" }
                ]
            }))
            .unwrap(),
        )
        .unwrap();
    let ids = inserted["ids"].as_array().unwrap();
    let rows = b
        .list_fact_rows_by_ids(
            &serde_json::from_value::<RowsByIdsArgs>(json!({
                "sourceIds": ["default"], "ids": ids
            }))
            .unwrap(),
        )
        .unwrap();
    assert_eq!(rows[0]["row_num"], json!(3));
    assert_eq!(rows[0]["source_markdown_slug"], json!("notes/example"));
    for row in &rows {
        for key in [
            "row_num",
            "source_markdown_slug",
            "event_type",
            "dimension",
            "value",
            "value_hash",
            "dim_status",
        ] {
            assert!(row.get(key).is_some(), "missing SQL column {key}");
        }
    }
    // Every `facts` column, as SELECT * returns it: the write receipt, source window and claim cells too.
    for key in [
        "claim_metric",
        "claim_value",
        "claim_unit",
        "claim_period",
        "source_window",
        "write_origin",
        "write_principal_kind",
        "write_principal_id",
        "write_request_id",
        "last_write_principal_kind",
        "last_write_principal_id",
        "last_write_request_id",
        "last_written_at",
        "embedding",
        "trust_tier",
    ] {
        assert!(rows[1].get(key).is_some(), "missing SQL column {key}");
    }
    assert_eq!(rows[1]["claim_metric"], Value::Null);
    assert_eq!(rows[1]["source_window"], Value::Null);
    assert_eq!(rows[1]["row_num"], Value::Null);
    assert_eq!(rows[1]["source_markdown_slug"], Value::Null);
    let other = b
        .list_fact_rows_by_ids(
            &serde_json::from_value::<RowsByIdsArgs>(json!({
                "sourceIds": ["missing-source"], "ids": ids
            }))
            .unwrap(),
        )
        .unwrap();
    assert!(other.is_empty());
}
