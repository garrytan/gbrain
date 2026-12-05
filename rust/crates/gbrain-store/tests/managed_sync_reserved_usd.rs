//! The managed sync's `reserved_usd` statement: `sum((completed_keys->0->>'usd')::numeric)::float8`. A malformed amount is
//! refused by the numeric cast, and a total no double precision holds is refused by the float8 cast; neither is skipped or
//! reported as infinity.

mod common;

use common::{TempDir, open};
use gbrain_store::Store;
use serde_json::{Value, json};

const OP: &str = "managed-sync-reservation";

fn put(store: &Store, fingerprint: &str, value: Value) {
    store
        .sync_store_write(
            "slice_put",
            &[json!(OP), json!(fingerprint), json!(value.to_string())],
        )
        .unwrap();
}

fn reserved(store: &Store) -> Result<Value, String> {
    store
        .sync_store_rows("reserved_usd", &[json!(OP), json!("res:")])
        .map_err(|e| e.to_string())
}

#[test]
fn a_malformed_amount_or_a_total_no_double_holds_is_refused_not_skipped() {
    let dir = TempDir::new("managed-sync-reserved-usd");
    let store = open(&dir);
    put(&store, "res:a", json!([{ "usd": 1.5 }]));
    put(&store, "res:b", json!([{ "usd": null }]));
    put(&store, "other:c", json!([{ "usd": "garbage" }]));
    assert_eq!(
        reserved(&store).unwrap(),
        json!([{ "usd": 1.5, "rows": 2 }]),
        "a null amount adds nothing and another prefix is not read"
    );

    put(&store, "res:d", json!([{ "usd": "not a number" }]));
    let err = reserved(&store).unwrap_err();
    assert!(
        err.contains("invalid input syntax for type numeric"),
        "{err}"
    );

    put(&store, "res:d", json!([{ "usd": 1e308 }]));
    put(&store, "res:e", json!([{ "usd": 1e308 }]));
    let err = reserved(&store).unwrap_err();
    assert!(err.contains("out of range"), "{err}");

    put(&store, "res:e", json!([{ "usd": 2.5 }]));
    assert_eq!(
        reserved(&store).unwrap()[0]["rows"],
        4,
        "one big amount alone is still a number"
    );
}
