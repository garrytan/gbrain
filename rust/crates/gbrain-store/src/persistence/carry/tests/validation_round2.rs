use super::*;

#[test]
fn finish_refuses_an_orphaned_checkpoint_path_but_allows_a_child_before_its_parent() {
    let s = store();
    let parent = full(
        &s,
        "op_checkpoints",
        &[
            ("op", "managed-sync"),
            ("fingerprint", "checkpoint-fingerprint"),
            ("completed_keys", "[]"),
            ("updated_at", TS),
        ],
    );
    let child = full(
        &s,
        "op_checkpoint_paths",
        &[
            ("op", "managed-sync"),
            ("fingerprint", "checkpoint-fingerprint"),
            ("path", "pages/a.md"),
            ("created_at", TS),
        ],
    );

    // Copy batches may arrive child-first, as long as the parent exists at final validation.
    put_one(&s, "op_checkpoint_paths", child.clone());
    put_one(&s, "op_checkpoints", parent.clone());
    finish(&s);

    let orphaned = store();
    put_one(&orphaned, "op_checkpoints", parent.clone());
    put_one(&orphaned, "op_checkpoint_paths", child);
    orphaned
        .carry_managed_delete(
            SEED,
            RUN,
            "op_checkpoints",
            &[sort_of("op_checkpoints", &parent)],
        )
        .unwrap();
    ensure_brain(&orphaned);
    let error = code(orphaned.carry_managed_finish(SEED, RUN, None));
    assert!(
        error.starts_with("constraint_violation: op_checkpoint_paths_parent_fkey:"),
        "{error}"
    );
}

#[test]
fn validation_does_not_collect_native_request_or_effect_payloads() {
    // The final validator needs only reference IDs and validation errors. Keeping `Vec<Value>` here
    // retains every carried request/effect payload for the full finish transaction.
    let source = include_str!("../validate.rs");
    assert!(
        !source.contains("fn native_rows") && !source.contains("Vec<Value>"),
        "validation must scan rows without collecting JSON payloads"
    );
}
