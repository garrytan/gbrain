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
