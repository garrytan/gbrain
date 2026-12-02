//! The unique natural key of an allow rule holds only while the rule is live: the Postgres index is partial, `WHERE
//! removed_at IS NULL`, so revoked rows with the same key are many, even when they were revoked at the same instant.

use super::*;

fn rule(id: &str, removed_at: Option<&str>) -> SeedRow {
    let mut pairs = vec![
        ("id", id),
        ("source_id", "default"),
        ("uri_prefix", "https://feeds.example.com/"),
        ("reason_family", "standing_instruction"),
        ("created_by", "local_cli:owner"),
        ("created_at", "2026-06-01 00:00:00+00"),
    ];
    if let Some(at) = removed_at {
        pairs.push(("removed_at", at));
        pairs.push(("removed_by", "local_cli:owner"));
    }
    row(&pairs)
}

fn put(
    s: &Store,
    generation: u64,
    n: u8,
    id: &str,
    removed_at: Option<&str>,
) -> crate::seed::FollowResult {
    s.replace_relation_rows(
        SEED,
        "trust_allow_rules",
        generation,
        &[key(n, &[("id", id)])],
        &[rule(id, removed_at)],
        &[digv(n, 60 + n)],
    )
    .unwrap()
}

#[test]
fn a_revocation_that_lands_on_the_key_and_instant_of_a_newer_revoked_rule_is_stored() {
    let s = linked_pages();
    assert_eq!(
        put(&s, 1, 2, "94", Some("2026-06-02 00:00:00+00")).upserted,
        1
    );
    // A newer call stored rule 93, revoked at another instant, under the same key.
    assert_eq!(
        put(&s, 5, 1, "93", Some("2026-06-03 00:00:00+00")).upserted,
        1
    );
    // An older call revokes rule 94 at that instant: two revoked rows may share a key, so nothing holds it.
    let r = put(&s, 3, 2, "94", Some("2026-06-03 00:00:00+00"));
    assert_eq!((r.upserted, r.skipped_older, r.displaced), (1, 0, 0));
    assert_eq!(
        entries(&s, "trust_allow_rules"),
        2,
        "a revocation receipt is kept for each rule"
    );
}

#[test]
fn two_live_rules_with_one_key_still_displace_each_other() {
    let s = linked_pages();
    assert_eq!(put(&s, 1, 1, "95", None).displaced, 0);
    let r = put(&s, 2, 2, "96", None);
    assert_eq!((r.upserted, r.displaced), (1, 1));
    assert_eq!(entries(&s, "trust_allow_rules"), 1);
}
