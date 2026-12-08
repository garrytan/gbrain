//! Native-only refusal boundaries that have no SQL equivalent.
use super::*;
use std::collections::BTreeMap;

fn snapshot(store: &Store) -> BTreeMap<Vec<u8>, Vec<u8>> {
    let mut rows = BTreeMap::new();
    store
        .read()
        .unwrap()
        .scan(&[1], &[0xFF; 64], false, &mut |key, value| {
            rows.insert(key.to_vec(), value.to_vec());
            true
        })
        .unwrap();
    rows
}

#[test]
fn carried_skill_publication_refuses_before_identity_or_fence_when_native_cannot_prove_it() {
    let root = std::env::temp_dir().join(format!(
        "gbrain-carry-publication-limit-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&root);
    let s = Store::open_dir(&root, Default::default()).unwrap();
    put_one(&s, "persistence_brain", brain_with_skills(&s));

    let before = snapshot(&s);
    let before_brain_id = s.brain_id();
    let before_format = std::fs::read(root.join("FORMAT")).unwrap();
    let error = s.carry_managed_finish(SEED, RUN, None).unwrap_err();

    assert_eq!(error.code, "engine_capability_missing");
    assert!(error.message.contains("persistence_brain"), "{error:?}");
    assert_eq!(snapshot(&s), before, "a refusal must not write carry state");
    assert_eq!(
        s.brain_id(),
        before_brain_id,
        "a refusal must not publish identity"
    );
    assert_eq!(std::fs::read(root.join("FORMAT")).unwrap(), before_format);
    assert!(
        s.swap_fence().unwrap().is_none(),
        "a refusal must not install a fence"
    );

    drop(s);
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn restore_refuses_carried_managed_authority_before_releasing_its_source_claim() {
    let authority = store();
    let incarnation = authority
        .read_source_membership("default")
        .unwrap()
        .unwrap()["incarnation"]
        .as_str()
        .unwrap()
        .to_string();
    let mut worktree = worktree_row(&authority, U1);
    worktree.insert("owner_host_id".into(), Some(U2.into()));
    put_one(&authority, "persistence_worktrees", worktree);
    put_one(
        &authority,
        "persistence_host_bindings",
        full(
            &authority,
            "persistence_host_bindings",
            &[
                ("worktree_id", U1),
                ("host_id", U2),
                ("local_path", "/carried"),
                ("coordination_path", "/carried.lock"),
            ],
        ),
    );
    put_one(
        &authority,
        "persistence_source_bindings",
        full(
            &authority,
            "persistence_source_bindings",
            &[
                ("source_id", "default"),
                ("source_incarnation", &incarnation),
                ("worktree_id", U1),
                ("relative_path", "."),
                ("topology_generation", "1"),
            ],
        ),
    );
    let mut brain = brain_with_skills(&authority);
    brain.insert("skill_bundles_enabled".into(), Some("f".into()));
    put_one(&authority, "persistence_brain", brain);
    put_one(
        &authority,
        "persistence_writer_protocols",
        protocol_row(&authority, "1", "2"),
    );
    finish(&authority);
    authority.accept_swap_fence(RUN).unwrap();
    assert!(authority.is_source_claimed("default").unwrap());

    let authority_before = snapshot(&authority);
    let authority_error = authority
        .restore_quarantine(
            &serde_json::from_value(json!({
                "restore_id": "split-carried-authority",
                "sources": [{"id": "default", "local_path": null, "rebased_path": null}],
                "settings": []
            }))
            .unwrap(),
        )
        .unwrap_err();
    assert_eq!(authority_error.code, "engine_capability_missing");
    assert!(
        authority_error
            .message
            .starts_with("managed_restore_unsupported: ")
            && authority_error.message.contains("carry_state"),
        "{authority_error:?}"
    );
    assert!(
        authority.is_source_claimed("default").unwrap(),
        "unsupported restore must not release the source claim"
    );
    assert_eq!(
        snapshot(&authority),
        authority_before,
        "carried-authority refusal writes nothing"
    );
}

#[test]
fn restore_refuses_notifier_execution_without_changing_its_rows() {
    let notifier = store();
    let host_id = "split-notifier-host";
    notifier
        .claim_notifier_lease(&crate::persistence::NotifierLeaseClaim {
            host_id: host_id.into(),
            owner_id: "split-notifier-owner".into(),
            kind: "resident".into(),
            pid: 1,
            lease_ms: 60_000.0,
        })
        .unwrap();
    let lease_before = notifier.read_notifier_lease(host_id).unwrap();
    let notifier_before = snapshot(&notifier);
    let notifier_error = notifier
        .restore_quarantine(
            &serde_json::from_value(json!({
                "restore_id": "split-notifier",
                "sources": [{"id": "default", "local_path": null, "rebased_path": null}],
                "settings": []
            }))
            .unwrap(),
        )
        .unwrap_err();
    assert_eq!(notifier_error.code, "engine_capability_missing");
    assert!(
        notifier_error
            .message
            .starts_with("managed_restore_unsupported: ")
            && notifier_error.message.contains("sync_notifier_leases"),
        "{notifier_error:?}"
    );
    assert_eq!(notifier.read_notifier_lease(host_id).unwrap(), lease_before);
    assert_eq!(
        snapshot(&notifier),
        notifier_before,
        "notifier refusal writes nothing"
    );
}
