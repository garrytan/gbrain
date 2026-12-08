//! Fail-first checks for the shipping readers' identity and recovery findings.
use super::*;

#[test]
fn ship_finish_in_a_bound_transaction_refuses_before_identity_publication() {
    let root = std::env::temp_dir().join(format!("gbrain-carry-bound-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let dir = root.join("brain");
    let s = Store::open_dir(&dir, Default::default()).unwrap();
    put_one(&s, "persistence_brain", brain_row_u5(&s));
    let before_id = s.brain_id();
    let before_file = std::fs::read(dir.join("FORMAT")).unwrap();
    let tx = s.begin_transaction(false).unwrap();
    let result = tx.carry_managed_finish(SEED, RUN, None);
    tx.rollback_transaction().unwrap();
    assert_eq!(
        s.brain_id(),
        before_id,
        "rollback must not publish a pending identity"
    );
    assert_eq!(std::fs::read(dir.join("FORMAT")).unwrap(), before_file);
    assert_eq!(result.unwrap_err().code, INVALID_STATE);
    drop(tx);
    drop(s);
    assert_eq!(
        Store::open_dir(&dir, Default::default())
            .unwrap()
            .brain_id(),
        before_id
    );
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn ship_json_null_effect_recovery_refuses_without_writing_the_batch() {
    let s = store();
    let first = effect(&s, "1", U3, "first");
    let mut second = effect(&s, "2", U4, "second");
    second.insert("recovery".into(), Some("null".into()));
    let error = put(&s, "persistence_effects", vec![first, second]).unwrap_err();
    assert_eq!(error.code, crate::error::INVALID_ARGUMENT);
    assert!(error.message.contains("recovery"), "{error:?}");
    assert_eq!(native_count(&s, "persistence_effects"), 0);
    assert_eq!(
        s.carry_managed_digest(SEED, "persistence_effects")
            .unwrap()
            .rows,
        0
    );
}
