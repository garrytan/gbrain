//! The managed sync's `slice_put` statement: an `INSERT INTO op_checkpoints` that the table's own rules govern, so a value that
//! is not a JSON array (`op_checkpoints_completed_keys_array`) or that holds NUL is refused and stores nothing.

mod common;

use common::{TempDir, open};
use serde_json::{Value, json};

#[test]
fn slice_put_refuses_a_value_that_is_not_an_array_or_holds_nul_and_stores_nothing() {
    let dir = TempDir::new("managed-sync-slice-put");
    let store = open(&dir);
    let put = |value: &str| {
        store.sync_store_write(
            "slice_put",
            json!(["managed-connector", "cp-1", value])
                .as_array()
                .unwrap(),
        )
    };
    let stored = || {
        store
            .read_op_checkpoint_record("managed-connector", "cp-1", None)
            .unwrap()
    };

    for bad in [r#"{"target":"t"}"#, r#""text""#, "null", r#"["a\u0000b"]"#] {
        let err = put(bad).unwrap_err();
        assert!(
            err.to_string().contains("array") || err.to_string().contains("NUL"),
            "{bad}: {err}"
        );
        assert_eq!(stored(), Value::Null, "{bad} stored something");
    }
    put(r#"[{"target":"t"}]"#).unwrap();
    assert_ne!(stored(), Value::Null);
}
