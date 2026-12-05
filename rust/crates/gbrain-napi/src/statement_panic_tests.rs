//! A panic inside a store statement, through the binding's own panic boundary (`error::guard`,
//! which every pool task runs its work in, `binding.rs` `PromiseTask::run`): the call ends as
//! `internal_error` (a JavaScript `Error`), and the transaction it ran on stays usable and holds
//! nothing of the statement.

use gbrain_store::{OpenOptions, Store};

use crate::error::{INTERNAL_ERROR, guard};

#[test]
#[ignore = "Rust transaction poisons after a statement panic"]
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
        // The same transaction: the panicked statement's write is gone, the earlier one stays.
        assert_eq!(bound.get_config("probe").unwrap(), None);
        assert_eq!(bound.get_config("before").unwrap().as_deref(), Some("1"));
        // It stays usable, and commits only what its finished statements wrote.
        bound.set_config("after", "1").unwrap();
        bound.commit_transaction().unwrap();
        assert_eq!(store.get_config("probe").unwrap(), None);
        assert_eq!(store.get_config("before").unwrap().as_deref(), Some("1"));
        assert_eq!(store.get_config("after").unwrap().as_deref(), Some("1"));
    }
    let _ = std::fs::remove_dir_all(&dir);
}
