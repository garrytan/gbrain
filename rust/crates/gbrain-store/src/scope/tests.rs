//! The member gate and the per-call revalidation of [`Scope`].

use super::*;
use crate::access_members::AccessMemberInsert;
use crate::jobs::TokenInsert;
use crate::test_support::store;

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

/// Mints a token with the bearer `secret`, bound to `member_id`; returns its id.
fn token(s: &Store, name: &str, secret: &str, member_id: Option<&str>) -> String {
    let insert: TokenInsert = serde_json::from_value(serde_json::json!({
        "name": name, "token_hash": token_hash(secret), "scopes": ["read", "write"], "member_id": member_id,
    }))
    .unwrap();
    s.insert_access_token(&insert).unwrap()
}

fn denied<T: std::fmt::Debug>(r: Result<T>) -> String {
    let e = r.expect_err("refused");
    assert_eq!(e.code, "permission_denied");
    e.to_string()
}

fn brain() -> Store {
    let s = store();
    member(&s, "owner-example");
    member(&s, "alice-example");
    s.set_config(OWNER_MEMBER_KEY, "owner-example").unwrap();
    s
}

#[test]
fn the_owner_token_is_admitted_and_stays_admitted() {
    let s = brain();
    let id = token(&s, "owner-key", "secret-owner", Some("owner-example"));
    let p = s.authenticate_bearer("secret-owner").unwrap();
    assert_eq!(p.token_id(), id);
    assert_eq!(p.member_id(), Some("owner-example"));
    assert!(
        p.row().get("token_hash").is_none(),
        "the row never carries the hash"
    );
    let scope = Scope::from_principal(&s, &p).unwrap();
    assert!(scope.is_principal());
    scope.revalidate(&s).unwrap();
}

#[test]
fn a_key_bound_to_another_enabled_member_is_admitted_as_that_member() {
    let s = brain();
    let id = token(&s, "alice-key", "secret-alice", Some("alice-example"));
    let p = s.authenticate_bearer("secret-alice").unwrap();
    assert_eq!(p.token_id(), id);
    assert_eq!(p.member_id(), Some("alice-example"));
    let scope = Scope::from_principal(&s, &p).unwrap();
    assert!(scope.is_principal());
    assert_eq!(
        scope.principal().and_then(|p| p.member_id()),
        Some("alice-example")
    );
    scope.revalidate(&s).unwrap();
}

#[test]
fn every_other_credential_gets_the_same_refusal() {
    let s = brain();
    member(&s, "bob-example");
    member(&s, "carol-example");
    token(&s, "owner-key", "secret-owner", Some("owner-example"));
    token(&s, "unbound-key", "secret-unbound", None);
    token(&s, "bob-key", "secret-bob", Some("bob-example"));
    token(&s, "carol-key", "secret-carol", Some("carol-example"));
    token(&s, "ghost-key", "secret-ghost", Some("ghost-example"));
    s.set_access_member_disabled("bob-example", true).unwrap();
    s.tombstone_access_member("carol-example").unwrap();
    let unknown = denied(s.authenticate_bearer("no-such-secret"));
    let empty = denied(s.authenticate_bearer(""));
    let scope_of =
        |secret: &str| Scope::from_principal(&s, &s.authenticate_bearer(secret).unwrap());
    let unbound = denied(scope_of("secret-unbound"));
    let disabled = denied(scope_of("secret-bob"));
    let tombstoned = denied(scope_of("secret-carol"));
    let no_member = denied(scope_of("secret-ghost"));
    assert_eq!(
        [&empty, &unbound, &disabled, &tombstoned, &no_member],
        [&unknown, &unknown, &unknown, &unknown, &unknown]
    );
}

#[test]
fn a_brain_with_no_live_owner_admits_nobody() {
    let s = store();
    member(&s, "owner-example");
    member(&s, "alice-example");
    token(&s, "owner-key", "secret-owner", Some("owner-example"));
    token(&s, "alice-key", "secret-alice", Some("alice-example"));
    let owner = s.authenticate_bearer("secret-owner").unwrap();
    let alice = s.authenticate_bearer("secret-alice").unwrap();
    denied(Scope::from_principal(&s, &owner));
    denied(Scope::from_principal(&s, &alice));
    s.set_config(OWNER_MEMBER_KEY, "owner-example").unwrap();
    s.set_access_member_disabled("owner-example", true).unwrap();
    denied(Scope::from_principal(&s, &owner));
    denied(Scope::from_principal(&s, &alice));
}

#[test]
fn a_change_after_admission_refuses_the_next_call() {
    // Revoked.
    let s = brain();
    let id = token(&s, "owner-key", "secret-owner", Some("owner-example"));
    let scope = Scope::from_principal(&s, &s.authenticate_bearer("secret-owner").unwrap()).unwrap();
    s.revoke_access_token(&id).unwrap();
    denied(scope.revalidate(&s));
    denied(s.authenticate_bearer("secret-owner"));

    // Owner member disabled.
    let s = brain();
    token(&s, "owner-key", "secret-owner", Some("owner-example"));
    let scope = Scope::from_principal(&s, &s.authenticate_bearer("secret-owner").unwrap()).unwrap();
    s.set_access_member_disabled("owner-example", true).unwrap();
    denied(scope.revalidate(&s));

    // A member's key: its member disabled, its token revoked, the owner disabled.
    for change in ["member", "revoke", "owner"] {
        let s = brain();
        let id = token(&s, "alice-key", "secret-alice", Some("alice-example"));
        let scope =
            Scope::from_principal(&s, &s.authenticate_bearer("secret-alice").unwrap()).unwrap();
        match change {
            "member" => s.set_access_member_disabled("alice-example", true).unwrap(),
            "revoke" => {
                s.revoke_access_token(&id).unwrap();
            }
            _ => s.set_access_member_disabled("owner-example", true).unwrap(),
        }
        denied(scope.revalidate(&s));
    }

    // Owner moved to another member.
    let s = brain();
    token(&s, "owner-key", "secret-owner", Some("owner-example"));
    let scope = Scope::from_principal(&s, &s.authenticate_bearer("secret-owner").unwrap()).unwrap();
    s.set_config(OWNER_MEMBER_KEY, "alice-example").unwrap();
    denied(scope.revalidate(&s));

    // Grant narrowed to read-only (the grant revision moves).
    let s = brain();
    let id = token(&s, "owner-key", "secret-owner", Some("owner-example"));
    let scope = Scope::from_principal(&s, &s.authenticate_bearer("secret-owner").unwrap()).unwrap();
    let columns: crate::jobs::TokenGrantColumns = serde_json::from_value(
        serde_json::json!({ "source_grant": "scalar", "source_id": "default" }),
    )
    .unwrap();
    s.write_access_token_grant(
        &id,
        &columns,
        Some(vec!["read".into()]),
        serde_json::json!({}),
    )
    .unwrap()
    .expect("the token exists");
    denied(scope.revalidate(&s));
}

#[test]
fn the_embedded_caller_is_trusted_as_today() {
    let s = store();
    let scope = Scope::trusted_local(&serde_json::json!({ "identity": [] }));
    assert!(!scope.is_principal());
    assert!(scope.principal().is_none());
    scope.revalidate(&s).unwrap();
}
