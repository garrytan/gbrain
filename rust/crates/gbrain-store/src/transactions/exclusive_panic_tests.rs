//! A panic in `single_flight`, `set_transaction_read_only` or the rollback while it holds the
//! transaction's exclusive lock leaves the transaction rollback-only, as a panic in a statement,
//! savepoint change, commit or `hold_page_keys` does ([`Exclusive`]): no later read, write or
//! commit runs on it, and a rollback ends it and keeps nothing.

use super::*;
use crate::test_support::mu_store;

fn optimistic() -> TxnOptions {
    TxnOptions {
        mode: TxnMode::Optimistic,
        ..TxnOptions::default()
    }
}

fn key(slug: &str) -> SingleFlightKey {
    SingleFlightKey {
        source_id: "default".into(),
        slug: slug.into(),
    }
}

/// Runs `f` with the exclusive-step seam panicking at `step`; true when `f` panicked.
fn panics_at<T>(step: &'static str, f: impl FnOnce() -> T) -> bool {
    EXCLUSIVE_STEP.with(|hook| {
        *hook.borrow_mut() = Some(Box::new(move |at| {
            if at == step {
                panic!("{step} panics while it holds the exclusive lock");
            }
        }))
    });
    let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)).is_err();
    EXCLUSIVE_STEP.with(|hook| hook.borrow_mut().take());
    panicked
}

/// The transaction is rollback-only: reads, writes and the commit refuse with `invalid_state`, and
/// the rollback ends it without keeping `written`. `t` is the bound store; a transaction owned by a
/// `Transaction` handle commits and rolls back through the handle's own paths.
fn assert_rollback_only(s: &Store, t: &Store, written: &[u8]) {
    let owned = t.transaction().unwrap().owned;
    assert_eq!(
        t.check_transaction().map_err(|e| e.code),
        Err(INVALID_STATE),
        "the transaction is not rollback-only after the panic"
    );
    let read = t.read().and_then(|read| read.get(written));
    assert_eq!(read.map_err(|e| e.code), Err(INVALID_STATE));
    assert_eq!(
        t.write(|w| w.put(b"xp-after", b"after"))
            .map_err(|e| e.code),
        Err(INVALID_STATE)
    );
    let committed = if owned {
        t.commit_owned_at().map(|_| ())
    } else {
        t.commit_transaction().map(|_| ())
    };
    assert_eq!(committed.map_err(|e| e.code), Err(INVALID_STATE));
    if owned {
        t.rollback_owned().unwrap();
    } else {
        t.rollback_transaction().unwrap();
    }
    assert_eq!(t.check_transaction().map_err(|e| e.code), Err(STORE_CLOSED));
    for k in [written, &b"xp-after"[..]] {
        assert_eq!(s.read().unwrap().get(k).unwrap(), None, "a write was kept");
    }
}

#[test]
fn a_single_flight_that_panics_leaves_the_transaction_rollback_only_and_holds_no_key() {
    let s = mu_store();
    let t = s.begin_with(optimistic()).unwrap();
    t.store().write(|w| w.put(b"xp-sf", b"half")).unwrap();
    assert!(panics_at("single_flight", || s.single_flight(&t, &[key("xp")])));
    // The key the panicked call took in the single-flight table went back with the unwind.
    assert_eq!(
        s.single_flight_table()
            .holder(&("default".into(), "xp".into())),
        None
    );
    assert_rollback_only(&s, t.store(), b"xp-sf");
}

#[test]
fn a_set_transaction_read_only_that_panics_leaves_the_transaction_rollback_only() {
    let s = mu_store();
    let t = s.begin_bound(optimistic()).unwrap();
    t.write(|w| w.put(b"xp-ro", b"half")).unwrap();
    assert!(panics_at("set_transaction_read_only", || {
        t.set_transaction_read_only()
    }));
    assert_rollback_only(&s, &t, b"xp-ro");
}

#[test]
fn a_rollback_that_panics_before_it_ends_the_transaction_leaves_it_rollback_only() {
    let s = mu_store();
    let t = s.begin_bound(optimistic()).unwrap();
    t.write(|w| w.put(b"xp-rb", b"half")).unwrap();
    assert!(panics_at("rollback", || t.rollback_transaction()));
    // Not ended by the panicked rollback, and nothing after it may commit the earlier write.
    assert_rollback_only(&s, &t, b"xp-rb");
}

/// The same three steps on a serialized (single-writer) transaction.
#[test]
fn on_a_serialized_transaction_the_same_panics_leave_it_rollback_only() {
    for step in ["single_flight", "set_transaction_read_only", "rollback"] {
        let s = crate::test_support::store();
        let t = s.begin_with(TxnOptions::default()).unwrap();
        t.store().write(|w| w.put(b"xp-ser", b"half")).unwrap();
        assert!(
            panics_at(step, || match step {
                "single_flight" => s.single_flight(&t, &[key("xp")]),
                "set_transaction_read_only" => t.store().set_transaction_read_only(),
                _ => t.store().rollback_owned(),
            }),
            "{step} did not panic"
        );
        assert_rollback_only(&s, t.store(), b"xp-ser");
    }
}
