//! The member gate and the per-call revalidation of [`Scope`].

use crate::access_members::AccessMemberInsert;
use crate::jobs::TokenInsert;
use crate::scope::*;
use crate::test_support::store;
use crate::{Result, Store};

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
fn a_rebind_after_the_last_check_never_becomes_the_reader() {
    // The server checks the scope, then asks for the caller record: two store calls. A rebind committed between them
    // keeps the revision, so only the record build can see it; it refuses rather than read as the new member.
    let s = brain();
    member(&s, "bob-example");
    let id = token(&s, "alice-key", "secret-alice", Some("alice-example"));
    let p = s.authenticate_bearer("secret-alice").unwrap();
    let scope = Scope::from_principal(&s, &p).unwrap();
    let inputs = crate::access_record::RecordInputs::default();
    let record = s
        .scope_caller_record(scope.principal().unwrap(), &inputs)
        .unwrap();
    assert_eq!(
        record["identity"],
        serde_json::json!(["member:alice-example"])
    );
    scope.revalidate(&s).unwrap();
    let bob = crate::jobs::CredentialBinding {
        member: Some("bob-example".into()),
        ..Default::default()
    };
    s.write_credential_binding(crate::jobs::CredentialKind::Token, &id, &bob)
        .unwrap();
    denied(s.scope_caller_record(scope.principal().unwrap(), &inputs));
    denied(scope.revalidate(&s));
    // The diagnostic read with no session still reports the binding as it is now.
    let now = s.token_caller_record(&id, &inputs).unwrap();
    assert_eq!(now["identity"], serde_json::json!(["member:bob-example"]));
}

#[test]
fn an_owner_setting_with_a_byte_order_mark_names_the_same_owner_as_the_rest_of_gbrain() {
    // JavaScript's trim, which the read policy uses, strips U+FEFF with the spaces around the owner id.
    let s = store();
    member(&s, "alice-example");
    s.set_config(OWNER_MEMBER_KEY, "\u{feff} alice-example\u{feff}")
        .unwrap();
    token(&s, "alice-key", "secret-alice", Some("alice-example"));
    let p = s.authenticate_bearer("secret-alice").unwrap();
    let scope = Scope::from_principal(&s, &p).unwrap();
    let ScopeKind::Principal { owner_member, .. } = &scope.kind else {
        panic!("a principal scope");
    };
    assert_eq!(owner_member, "alice-example");
    scope.revalidate(&s).unwrap();

    // An owner that names nobody still refuses, byte-order mark or not.
    s.set_config(OWNER_MEMBER_KEY, "\u{feff}nobody-example")
        .unwrap();
    denied(Scope::from_principal(&s, &p));
    denied(scope.revalidate(&s));
}

#[test]
fn an_owner_setting_with_a_next_line_character_names_nobody_in_the_gate_as_in_the_read_policy() {
    // JavaScript's trim keeps U+0085, so the read policy treats `\u0085alice-example` as no owner at all.
    let s = store();
    member(&s, "alice-example");
    token(&s, "alice-key", "secret-alice", Some("alice-example"));
    let p = s.authenticate_bearer("secret-alice").unwrap();
    for owner in ["\u{85}alice-example", "\u{85}\u{feff}alice-example"] {
        s.set_config(OWNER_MEMBER_KEY, owner).unwrap();
        denied(Scope::from_principal(&s, &p));
    }
    // The same key is admitted once the setting is a clean id, and refused again when it turns into the odd one.
    s.set_config(OWNER_MEMBER_KEY, "alice-example").unwrap();
    let scope = Scope::from_principal(&s, &p).unwrap();
    s.set_config(OWNER_MEMBER_KEY, "\u{85}alice-example")
        .unwrap();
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

#[test]
fn js_trim_strips_exactly_what_javascript_trim_strips() {
    // WhiteSpace and LineTerminator of ECMAScript: the characters `String.prototype.trim` removes.
    let stripped = [
        '\u{9}', '\u{a}', '\u{b}', '\u{c}', '\u{d}', '\u{20}', '\u{a0}', '\u{1680}', '\u{2000}',
        '\u{2001}', '\u{2002}', '\u{2003}', '\u{2004}', '\u{2005}', '\u{2006}', '\u{2007}',
        '\u{2008}', '\u{2009}', '\u{200a}', '\u{2028}', '\u{2029}', '\u{202f}', '\u{205f}',
        '\u{3000}', '\u{feff}',
    ];
    for c in stripped {
        assert_eq!(
            js_trim(&format!("{c}x{c}")),
            "x",
            "U+{:04X} is trimmed",
            c as u32
        );
    }
    // Rust counts these as white space or ignores them; JavaScript keeps them.
    for c in ['\u{85}', '\u{180e}', '\u{200b}', '\u{2060}'] {
        let s = format!("{c}x{c}");
        assert_eq!(js_trim(&s), s, "U+{:04X} is kept", c as u32);
    }
}
