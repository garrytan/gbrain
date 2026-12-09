//! A panic inside a store statement, through the binding's own panic boundary (`error::guard`,
//! which every pool task runs its work in, `binding.rs` `PromiseTask::run`): the call ends as
//! `internal_error` (a JavaScript `Error`), and the transaction it ran on is rollback-only and
//! keeps nothing of the statement. A panic in a member after its last statement returned (a
//! publication after an import) leaves the transaction rollback-only the same way: the binding's
//! store call (`store_binding::call_store_encoded`) marks it before the panic reaches the boundary.

use gbrain_store::{OpenOptions, Store};

use crate::error::{INTERNAL_ERROR, guard};
use crate::store_binding::call_store_encoded;
use gbrain_store::error::{INVALID_STATE, STORE_CLOSED};

#[test]
fn a_statement_that_panics_reaches_javascript_as_internal_error_and_leaves_no_writes() {
    let dir = std::env::temp_dir().join(format!(
        "gbrain-napi-statement-panic-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos())
    ));
    let options = OpenOptions {
        engine_abi: crate::ENGINE_ABI,
        catalog_version: crate::CATALOG_VERSION,
        keyword_index_builder: false,
        ..OpenOptions::default()
    };
    {
        let store = Store::open_dir(&dir, options).expect("a temp brain opens");
        let bound = store.begin_transaction(false).expect("a transaction opens");
        bound.set_config("before", "1").unwrap();
        let outcome = guard(|| {
            bound
                .probe_panic_in_statement("probe", "1")
                .map_err(|e| crate::error::TaskError::new(e.code, e.message))
        });
        assert_eq!(
            outcome.expect_err("the panic is an error").code,
            INTERNAL_ERROR
        );
        // The same transaction: no later call sees the panicked write, and only a rollback ends it.
        assert!(
            !matches!(bound.get_config("probe"), Ok(Some(_))),
            "a read after the panic sees the panicked write"
        );
        assert!(bound.set_config("after", "1").is_err());
        assert!(bound.commit_transaction().is_err());
        bound.rollback_transaction().unwrap();
        assert_eq!(store.get_config("probe").unwrap(), None);
        assert_eq!(store.get_config("before").unwrap(), None);
        assert_eq!(store.get_config("after").unwrap(), None);
    }
    let _ = std::fs::remove_dir_all(&dir);
}

fn temp_brain(tag: &str) -> (std::path::PathBuf, OpenOptions) {
    let dir = std::env::temp_dir().join(format!(
        "gbrain-napi-{tag}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos())
    ));
    let options = OpenOptions {
        engine_abi: crate::ENGINE_ABI,
        catalog_version: crate::CATALOG_VERSION,
        keyword_index_builder: false,
        ..OpenOptions::default()
    };
    (dir, options)
}

#[test]
fn a_member_that_panics_after_its_statement_leaves_the_transaction_rollback_only() {
    let (dir, options) = temp_brain("member-panic");
    {
        let store = Store::open_dir(&dir, options).expect("a temp brain opens");
        let bound = store.begin_transaction(false).expect("a transaction opens");
        bound.set_config("before", "1").unwrap();
        let outcome =
            guard(|| call_store_encoded(&bound, |s| s.probe_panic_after_statement("probe", "1")));
        assert_eq!(
            outcome.expect_err("the panic is an error").code,
            INTERNAL_ERROR
        );
        // The member's statement merged before the panic; nothing after the panic may commit it.
        assert_eq!(
            bound.check_transaction().map_err(|e| e.code),
            Err(gbrain_store::error::INVALID_STATE)
        );
        assert!(bound.set_config("after", "1").is_err());
        assert!(bound.commit_transaction().is_err());
        bound.rollback_transaction().unwrap();
        for key in ["probe", "before", "after"] {
            assert_eq!(store.get_config(key).unwrap(), None, "{key} was kept");
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// A write whose result panics while it is encoded for JavaScript leaves the transaction
/// rollback-only, as a panic in the member does: the encoding runs inside the same guard.
#[test]
fn a_result_that_panics_while_it_is_encoded_leaves_the_transaction_rollback_only() {
    struct PanicsWhenEncoded;
    impl serde::Serialize for PanicsWhenEncoded {
        fn serialize<S: serde::Serializer>(&self, _: S) -> Result<S::Ok, S::Error> {
            panic!("the result panics while it is encoded")
        }
    }
    let (dir, options) = temp_brain("encode-panic");
    {
        let store = Store::open_dir(&dir, options).expect("a temp brain opens");
        let bound = store.begin_transaction(false).expect("a transaction opens");
        let outcome = guard(|| {
            call_store_encoded(&bound, |s| {
                s.set_config("probe", "1")?;
                Ok(PanicsWhenEncoded)
            })
        });
        assert_eq!(
            outcome.expect_err("the panic is an error").code,
            INTERNAL_ERROR
        );
        assert_eq!(
            bound.check_transaction().map_err(|e| e.code),
            Err("invalid_state")
        );
        assert!(bound.commit_transaction().is_err());
        bound.rollback_transaction().unwrap();
        assert_eq!(store.get_config("probe").unwrap(), None);
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// Every member the binding runs refuses on a rollback-only transaction, including the ones that
/// answer from the handle and read no record (the brain identity, the cycle listing instant): they
/// get the aborted error a read or write gets, as every statement in an aborted SQL transaction
/// does. Once the transaction ended they get `store_closed`.
#[test]
fn members_that_read_no_record_refuse_on_a_rollback_only_transaction() {
    let (dir, options) = temp_brain("memory-reads");
    {
        let store = Store::open_dir(&dir, options).expect("a temp brain opens");
        let bound = store.begin_transaction(false).expect("a transaction opens");
        assert!(call_store_encoded(&bound, |s| s.read_cycle_listing_instant()).is_ok());
        let healthy_identity =
            call_store_encoded(&bound, |s| s.get_brain_identity()).map_err(|e| e.code);
        bound.abort_after_panic();
        let identity = call_store_encoded(&bound, |s| s.get_brain_identity()).map_err(|e| e.code);
        let instant =
            call_store_encoded(&bound, |s| s.read_cycle_listing_instant()).map_err(|e| e.code);
        assert_eq!(
            (identity.err(), instant.err()),
            (Some(INVALID_STATE), Some(INVALID_STATE)),
            "a read that answers from memory ran on an aborted transaction (healthy identity read: {healthy_identity:?})"
        );
        bound.rollback_transaction().unwrap();
        let identity = call_store_encoded(&bound, |s| s.get_brain_identity()).map_err(|e| e.code);
        let instant =
            call_store_encoded(&bound, |s| s.read_cycle_listing_instant()).map_err(|e| e.code);
        assert_eq!(
            (identity.err(), instant.err()),
            (Some(STORE_CLOSED), Some(STORE_CLOSED))
        );
        // The handle with no transaction is not checked against one.
        assert!(call_store_encoded(&store, |s| s.read_cycle_listing_instant()).is_ok());
    }
    let _ = std::fs::remove_dir_all(&dir);
}
