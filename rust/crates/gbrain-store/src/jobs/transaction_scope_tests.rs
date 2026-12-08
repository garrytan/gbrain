//! A write transaction opened for a principal's scope re-reads, inside itself, what the scope was admitted on (the
//! token record, its member and the brain owner): a change committed after the gate and before the commit writes
//! nothing and refuses `permission_denied`.

use crate::Store;
use crate::access_members::AccessMemberInsert;
use crate::error::Result;
use crate::error::WRITE_CONFLICT;
use crate::jobs::TokenInsert;
use crate::scope::{OWNER_MEMBER_KEY, Scope};
use crate::test_support::mu_store;
use crate::transactions::*;
use sha2::Digest as _;

fn member(s: &Store, id: &str) {
    s.insert_access_member(&AccessMemberInsert {
        id: id.into(),
        display_name: None,
        email: None,
        kind: None,
        groups: vec![],
        bind_token_id: None,
    })
    .unwrap();
}

fn token(s: &Store, name: &str, secret: &str, member_id: &str) -> String {
    let hash: String = sha2::Sha256::digest(secret.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let insert: TokenInsert = serde_json::from_value(serde_json::json!({
        "name": name, "token_hash": hash, "scopes": ["read", "write"], "member_id": member_id,
    }))
    .unwrap();
    s.insert_access_token(&insert).unwrap()
}

/// A multi-user brain with the owner and alice, one key each, and a scope for each key.
fn brain() -> (Store, String, Scope, Scope) {
    let s = mu_store();
    member(&s, "owner-example");
    member(&s, "alice-example");
    s.set_config(OWNER_MEMBER_KEY, "owner-example").unwrap();
    token(&s, "owner-key", "secret-owner", "owner-example");
    let alice_key = token(&s, "alice-key", "secret-alice", "alice-example");
    let owner = Scope::from_principal(&s, &s.authenticate_bearer("secret-owner").unwrap()).unwrap();
    let alice = Scope::from_principal(&s, &s.authenticate_bearer("secret-alice").unwrap()).unwrap();
    (s, alice_key, owner, alice)
}

fn options(scope: &Scope) -> TxnOptions {
    TxnOptions {
        mode: TxnMode::Optimistic,
        scope: Some(scope.clone()),
        ..TxnOptions::default()
    }
}

fn get(s: &Store, key: &[u8]) -> Option<Vec<u8>> {
    s.read().unwrap().get(key).unwrap()
}

fn code<T>(r: Result<T>) -> String {
    match r {
        Ok(_) => "ok".to_string(),
        Err(e) => e.code.to_string(),
    }
}

#[test]
fn a_session_transaction_commits_while_nothing_changed() {
    let (s, _, owner, alice) = brain();
    for (scope, key) in [(&owner, b"ka".as_slice()), (&alice, b"kb".as_slice())] {
        let t = s.begin_bound(options(scope)).unwrap();
        t.write(|w| w.put(key, b"written")).unwrap();
        t.commit_transaction().unwrap();
        assert_eq!(get(&s, key).as_deref(), Some(&b"written"[..]));
    }
}

#[test]
fn an_owner_change_before_the_transaction_opens_refuses_the_begin() {
    let (s, _, owner, _) = brain();
    s.set_config(OWNER_MEMBER_KEY, "alice-example").unwrap();
    assert_eq!(code(s.begin_bound(options(&owner))), "permission_denied");
    assert_eq!(code(s.begin_with(options(&owner))), "permission_denied");
    assert!(!s.transaction_open());
}

#[test]
fn an_owner_change_while_the_transaction_runs_refuses_its_commit_and_writes_nothing() {
    let (s, _, owner, _) = brain();
    let t = s.begin_bound(options(&owner)).unwrap();
    t.write(|w| w.put(b"kc", b"written")).unwrap();
    s.set_config(OWNER_MEMBER_KEY, "alice-example").unwrap();
    assert_eq!(code(t.commit_transaction()), WRITE_CONFLICT);
    assert_eq!(
        get(&s, b"kc"),
        None,
        "nothing the transaction wrote is kept"
    );
    // The run again that follows a conflict is refused at its begin, so the caller sees the typed refusal.
    assert_eq!(code(s.begin_bound(options(&owner))), "permission_denied");
}

#[test]
fn a_key_revoked_or_rebound_or_its_member_disabled_while_the_transaction_runs_writes_nothing() {
    for change in ["revoke", "rebind", "disable", "owner_disabled"] {
        let (s, alice_key, _, alice) = brain();
        let t = s.begin_bound(options(&alice)).unwrap();
        t.write(|w| w.put(b"kd", b"written")).unwrap();
        match change {
            "revoke" => {
                s.revoke_access_token(&alice_key).unwrap();
            }
            "rebind" => {
                member(&s, "bob-example");
                let bob = crate::jobs::CredentialBinding {
                    member: Some("bob-example".into()),
                    ..Default::default()
                };
                s.write_credential_binding(crate::jobs::CredentialKind::Token, &alice_key, &bob)
                    .unwrap();
            }
            "disable" => s.set_access_member_disabled("alice-example", true).unwrap(),
            _ => s.set_access_member_disabled("owner-example", true).unwrap(),
        }
        assert_eq!(code(t.commit_transaction()), WRITE_CONFLICT, "{change}");
        assert_eq!(get(&s, b"kd"), None, "{change}: nothing is kept");
        assert_eq!(
            code(s.begin_bound(options(&alice))),
            "permission_denied",
            "{change}"
        );
    }
}

#[test]
fn a_transaction_with_no_scope_is_unchanged_by_an_owner_change() {
    let (s, _, _, _) = brain();
    let t = s.begin_bound(optimistic_no_scope()).unwrap();
    t.write(|w| w.put(b"ke", b"written")).unwrap();
    s.set_config(OWNER_MEMBER_KEY, "alice-example").unwrap();
    t.commit_transaction().unwrap();
    assert_eq!(get(&s, b"ke").as_deref(), Some(&b"written"[..]));
}

fn optimistic_no_scope() -> TxnOptions {
    TxnOptions {
        mode: TxnMode::Optimistic,
        ..TxnOptions::default()
    }
}
