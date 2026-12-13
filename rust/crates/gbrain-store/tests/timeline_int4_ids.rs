//! An id or cursor bound to an int4 column of the timeline reads and the comment-row rewrite is refused out of range
//! (SQLSTATE 22003, `value "N" is out of range for type integer`), as Postgres refuses the bind, and the int4 bounds are
//! ordinary ids that name no row. A negative id past int4 reaches the store as a float from the JS bridge.

mod common;

use common::{TempDir, open};
use gbrain_store::error::StoreError;
use gbrain_store::timeline_queries::{
    DeleteTimelineRowsInput, TimelineMarkupInput, TimelineOrphanInput, TimelinePageScanInput,
    TimelineRowRewrite,
};
use serde_json::{Value, json};

fn args<T: serde::de::DeserializeOwned>(v: Value) -> T {
    serde_json::from_value(v).unwrap()
}

fn refused<T: std::fmt::Debug>(result: Result<T, StoreError>, id: &str) {
    let e = result.unwrap_err();
    assert_eq!(e.code, "22003", "{e:?}");
    assert_eq!(
        e.message,
        format!("value \"{id}\" is out of range for type integer")
    );
}

#[test]
fn an_id_past_int4_is_refused_and_the_int4_bounds_name_no_row() {
    let dir = TempDir::new("timeline-int4-ids");
    let store = open(&dir);
    // The JS bridge sends 2^31 as an integer and -2^31-1 as a float.
    for (over, text) in [
        (json!(2_147_483_648_i64), "2147483648"),
        (json!(-2_147_483_649.0), "-2147483649"),
    ] {
        refused(
            store.list_timeline_markup_rows(&args::<TimelineMarkupInput>(json!({"pageId": over}))),
            text,
        );
        refused(
            store.list_timeline_markup_rows(&args::<TimelineMarkupInput>(
                json!({"sourceIds": ["default"], "afterId": over}),
            )),
            text,
        );
        let scan: TimelinePageScanInput = args(json!({"sourceIds": ["default"], "afterId": over}));
        refused(store.list_materialized_marker_pages(&scan), text);
        refused(store.list_date_bullet_pages(&scan), text);
        refused(
            store.list_timeline_orphan_pages(&args::<TimelineOrphanInput>(
                json!({"afterId": over, "limit": 10}),
            )),
            text,
        );
        let row = |id: &Value| {
            args::<TimelineRowRewrite>(
                json!({"id": id, "source": "s", "summary": "a", "detail": "d"}),
            )
        };
        refused(store.rewrite_timeline_row(1, &row(&over)), text);
        refused(
            store.rewrite_timeline_row(over.as_f64().unwrap() as i64, &row(&json!(1))),
            text,
        );
        refused(
            store.list_stored_timeline_rows_ordered(over.as_f64().unwrap() as i64),
            text,
        );
        refused(
            store.delete_timeline_rows(&args::<DeleteTimelineRowsInput>(
                json!({"pageId": over, "deletions": []}),
            )),
            text,
        );
        refused(
            store.delete_timeline_rows(&args::<DeleteTimelineRowsInput>(
                json!({"pageId": 1, "deletions": [{"id": over, "date": "2026-01-01", "source": "s", "summary": "a", "detail": "d", "removed": true}]}),
            )),
            text,
        );
        // Both bad: the row id binds first.
        refused(store.rewrite_timeline_row(5_000_000_000, &row(&over)), text);
    }
    for bound in [2_147_483_647_i64, -2_147_483_648] {
        assert!(
            store
                .list_timeline_markup_rows(&args::<TimelineMarkupInput>(json!({"pageId": bound})))
                .unwrap()
                .is_empty()
        );
        let scan: TimelinePageScanInput = args(json!({"sourceIds": ["default"], "afterId": bound}));
        assert_eq!(
            store.list_date_bullet_pages(&scan).unwrap(),
            Vec::<Value>::new()
        );
        assert!(
            store
                .list_stored_timeline_rows_ordered(bound)
                .unwrap()
                .is_empty()
        );
        let row: TimelineRowRewrite =
            args(json!({"id": bound, "source": "s", "summary": "a", "detail": "d"}));
        store.rewrite_timeline_row(bound, &row).unwrap();
        assert!(
            store
                .delete_timeline_rows(&args::<DeleteTimelineRowsInput>(
                    json!({"pageId": bound, "deletions": [{"id": bound, "date": "2026-01-01", "source": "s", "summary": "a", "detail": "d", "removed": true}]}),
                ))
                .unwrap()
                .is_empty()
        );
    }
}
