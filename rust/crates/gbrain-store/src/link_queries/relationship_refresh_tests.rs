//! Golden rows produced by the TypeScript builder at a fixed UTC date.
use super::*;
use serde_json::Value;
#[test]
fn builder_matches_typescript_bytes_for_state_event_and_scope_matrix() {
    let cases: Vec<Value> =
        serde_json::from_str(include_str!("../../tests/fixtures/link_refresh.json")).unwrap();
    assert_eq!(cases.len(), 144);
    for (i, case) in cases.iter().enumerate() {
        let keys: Vec<RelationshipKey> = serde_json::from_value(case["keys"].clone()).unwrap();
        let evidence: RelationshipEvidence =
            serde_json::from_value(case["evidence"].clone()).unwrap();
        let mut ctx = RefreshContext::default();
        ctx.semantics
            .insert("advises".into(), case["semantics"].as_str().unwrap().into());
        let now = crate::env::parse_iso("2026-12-09T00:00:00.000Z").unwrap();
        let actual = serde_json::to_value(build(&keys, &evidence, &ctx, now)).unwrap();
        assert_eq!(actual, case["expected"], "TS golden case {i}");
    }
}
#[test]
fn reference_types_and_mentions_have_no_state() {
    let ctx = RefreshContext::default();
    assert_eq!(ctx.semantics("mentions"), None);
    assert_eq!(ctx.semantics("cites"), None);
    for ty in ["advises", "works_at", "yc_partner"] {
        assert_eq!(ctx.semantics(ty), Some("state"));
    }
    for ty in [
        "founded",
        "invested_in",
        "led_round",
        "attended",
        "discussed_in",
        "cited",
    ] {
        assert_eq!(ctx.semantics(ty), Some("event"));
    }
}
#[test]
fn invalid_or_caller_widened_context_refuses() {
    for field in ["identity", "privateReadableSources", "satisfiedRuleIds"] {
        let mut policy =
            serde_json::json!({"honorAliases":true,"entityPrivacy":true,"ownerOnly":"fn"});
        policy[field] = serde_json::json!(["restricted"]);
        let ctx: RefreshContext =
            serde_json::from_value(serde_json::json!({"originPolicy":policy})).unwrap();
        assert!(ctx.validate().is_err(), "{field}");
    }
    let mut ctx = RefreshContext::default();
    ctx.semantics.insert("custom".into(), "reference".into());
    assert!(ctx.validate().is_err());
}
