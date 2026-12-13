//! Entity identity groups (entity_identities). Expected rows follow the PGLite SQL in
//! src/core/engine-sql/entity-identities.ts.

mod common;

use common::TempDir;
use gbrain_store::entity_identities::{IdentityFilter, IdentityLink};
use gbrain_store::error::StoreError;
use gbrain_store::pages::{PageInput, PutPageOptions};
use gbrain_store::redb_kv::RedbKv;
use gbrain_store::{OpenOptions, Store, SystemEnv};
use serde_json::{Map, Value, json};
use std::sync::Arc;

struct Brain {
    _dir: TempDir,
    store: Store,
}

fn de<T: serde::de::DeserializeOwned>(v: Value) -> T {
    serde_json::from_value(v).unwrap()
}

impl Brain {
    fn new(name: &str) -> Self {
        let dir = TempDir::new(name);
        let kv = Arc::new(RedbKv::open_path(&dir.path().join("records.redb")).unwrap());
        let store = Store::open_kv(kv, Arc::new(SystemEnv), OpenOptions::default()).unwrap();
        store
            .insert_source("other", "Other", None, &Map::new())
            .unwrap();
        Brain { _dir: dir, store }
    }

    fn page(&self, source: &str, slug: &str) {
        let input: PageInput = de(json!({
            "type": "person", "title": format!("Title {slug}"), "compiled_truth": format!("{slug} body"),
        }));
        let options: PutPageOptions = de(json!({"sourceId": source, "index": false}));
        self.store.put_page(slug, &input, &options).unwrap();
    }

    fn link(&self, entity: &str, source: &str, slug: &str, canonical: Option<bool>) -> bool {
        self.store
            .link_entity_identity(&IdentityLink {
                entity_id: entity.into(),
                slug: slug.into(),
                source_id: source.into(),
                confidence: 1.0,
                established_by: "manual".into(),
                canonical,
            })
            .unwrap()
    }

    /// `entity:source:slug:canonical` of every live member, in list order.
    fn members(&self) -> Vec<String> {
        self.store
            .list_entity_identities(&IdentityFilter::default())
            .unwrap()
            .iter()
            .map(|r| {
                format!(
                    "{}:{}:{}:{}",
                    r["entity_id"].as_str().unwrap(),
                    r["source_id"].as_str().unwrap(),
                    r["slug"].as_str().unwrap(),
                    r["canonical"]
                )
            })
            .collect()
    }
}

#[test]
fn a_canonical_link_demotes_the_old_canonical_member_in_one_commit() {
    let b = Brain::new("ei-atomic");
    b.page("default", "people/alice-example");
    b.page("other", "people/alice-example");
    assert!(b.link("g-alice", "default", "people/alice-example", Some(true)));
    assert!(b.link("g-alice", "other", "people/alice-example", None));
    let before = b.store.commit_version().unwrap();
    assert!(b.link("g-alice", "other", "people/alice-example", Some(true)));
    // The demotion and the upsert land together: one commit, one canonical member.
    assert_eq!(b.store.commit_version().unwrap(), before + 1);
    assert_eq!(
        b.members(),
        [
            "g-alice:other:people/alice-example:true",
            "g-alice:default:people/alice-example:false"
        ]
    );
}

#[test]
fn no_live_page_links_nothing() {
    let b = Brain::new("ei-missing");
    b.page("default", "people/gone");
    b.store
        .soft_delete_page("people/gone", Some("default"))
        .unwrap();
    assert!(!b.link("g-x", "default", "people/nobody", Some(true)));
    assert!(!b.link("g-x", "default", "people/gone", None));
    b.store
        .restore_page("people/gone", Some("default"))
        .unwrap();
    assert!(b.members().is_empty());
}

#[test]
fn a_move_drops_the_flag_and_leaves_the_old_group_empty() {
    let b = Brain::new("ei-move");
    b.page("default", "people/alice-example");
    assert!(b.link("g-a", "default", "people/alice-example", Some(true)));
    assert!(b.link("g-b", "default", "people/alice-example", None));
    assert_eq!(b.members(), ["g-b:default:people/alice-example:false"]);
    let old = IdentityFilter {
        entity_id: Some("g-a".into()),
        ..IdentityFilter::default()
    };
    assert!(b.store.list_entity_identities(&old).unwrap().is_empty());
    // A canonical link into g-a finds no stale member of g-a to demote.
    b.page("other", "people/alice-example");
    assert!(b.link("g-a", "other", "people/alice-example", Some(true)));
    assert_eq!(
        b.members(),
        [
            "g-a:other:people/alice-example:true",
            "g-b:default:people/alice-example:false"
        ]
    );
}

#[test]
fn a_hard_delete_drops_the_membership_and_its_group_key() {
    let b = Brain::new("ei-cascade");
    b.page("default", "people/alice-example");
    b.page("other", "people/alice-example");
    assert!(b.link("g-alice", "default", "people/alice-example", Some(true)));
    assert!(b.link("g-alice", "other", "people/alice-example", None));
    b.store
        .delete_page("people/alice-example", Some("default"))
        .unwrap();
    // A page written again at the slug is a new page, in no group.
    b.page("default", "people/alice-example");
    assert_eq!(b.members(), ["g-alice:other:people/alice-example:false"]);
    assert!(
        b.store
            .read_canonical_twin("other", "people/alice-example")
            .unwrap()
            .is_empty()
    );
    // The group index lost the deleted page: a canonical link sees only the live member.
    assert!(b.link("g-alice", "default", "people/alice-example", Some(true)));
    assert_eq!(
        b.members(),
        [
            "g-alice:default:people/alice-example:true",
            "g-alice:other:people/alice-example:false"
        ]
    );
}

#[test]
fn a_soft_delete_hides_the_membership_until_a_restore() {
    let b = Brain::new("ei-soft");
    b.page("default", "people/alice-example");
    b.page("other", "people/alice-example");
    assert!(b.link("g-alice", "other", "people/alice-example", Some(true)));
    assert!(b.link("g-alice", "default", "people/alice-example", None));
    let twin = json!([{"slug": "people/alice-example", "source_id": "other"}]);
    assert_eq!(
        Value::Array(
            b.store
                .read_canonical_twin("default", "people/alice-example")
                .unwrap()
        ),
        twin
    );
    b.store
        .soft_delete_page("people/alice-example", Some("other"))
        .unwrap();
    assert_eq!(b.members(), ["g-alice:default:people/alice-example:false"]);
    assert!(
        b.store
            .read_canonical_twin("default", "people/alice-example")
            .unwrap()
            .is_empty()
    );
    // An unlink reaches a soft-deleted member.
    assert!(
        !b.store
            .unlink_entity_identity("g-other", "people/alice-example", "other")
            .unwrap()
    );
    b.store
        .restore_page("people/alice-example", Some("other"))
        .unwrap();
    assert_eq!(
        b.members(),
        [
            "g-alice:other:people/alice-example:true",
            "g-alice:default:people/alice-example:false"
        ]
    );
    b.store
        .soft_delete_page("people/alice-example", Some("other"))
        .unwrap();
    assert!(
        b.store
            .unlink_entity_identity("g-alice", "people/alice-example", "other")
            .unwrap()
    );
    b.store
        .restore_page("people/alice-example", Some("other"))
        .unwrap();
    assert_eq!(b.members(), ["g-alice:default:people/alice-example:false"]);
}

/// The error Postgres raises for a NUL byte in a text parameter: SQLSTATE 22021 (`invalid_byte_sequence`) and its own
/// message, with no member name in front.
fn nul() -> StoreError {
    StoreError::new(
        "invalid_byte_sequence",
        "invalid byte sequence for encoding \"UTF8\": 0x00",
    )
}

/// What Postgres raises for a NUL byte inside a `jsonb` parameter (`\u0000` after JSON encoding): SQLSTATE 22P05.
fn nul_in_json() -> StoreError {
    StoreError::new(
        "unsupported_unicode_escape",
        "unsupported Unicode escape sequence",
    )
}

fn link_input(entity: &str, slug: &str, source: &str, by: &str) -> IdentityLink {
    de(json!({
        "entity_id": entity, "slug": slug, "source_id": source, "confidence": 1.0,
        "established_by": by, "canonical": null,
    }))
}

#[test]
fn a_nul_byte_is_refused_before_any_write() {
    let b = Brain::new("ei-nul");
    b.page("default", "people/alice-example");
    for input in [
        link_input("g\0x", "people/alice-example", "default", "manual"),
        link_input("g-x", "people/al\0ice-example", "default", "manual"),
        link_input("g-x", "people/alice-example", "def\0ault", "manual"),
        link_input("g-x", "people/alice-example", "default", "man\0ual"),
    ] {
        assert_eq!(b.store.link_entity_identity(&input).unwrap_err(), nul());
    }
    assert!(b.members().is_empty());
}

#[test]
fn a_link_binds_the_established_by_only_for_a_live_page() {
    let b = Brain::new("ei-nul-link-order");
    b.page("default", "people/alice-example");
    // The statements find the page first; a missing page answers before the insert binds `established_by`.
    let by = link_input("g-x", "people/nobody", "default", "man\0ual");
    assert!(!b.store.link_entity_identity(&by).unwrap());
    // The page lookup binds the slug and the source id, so a NUL in either refuses even with no such page.
    let slug = link_input("g-x", "people/no\0body", "default", "manual");
    assert_eq!(b.store.link_entity_identity(&slug).unwrap_err(), nul());
    let source = link_input("g-x", "people/nobody", "def\0ault", "manual");
    assert_eq!(b.store.link_entity_identity(&source).unwrap_err(), nul());
    assert!(b.members().is_empty());
}

#[test]
fn every_identity_read_refuses_a_nul_the_way_postgres_does() {
    let b = Brain::new("ei-nul-reads");
    b.page("default", "people/alice-example");
    let s = &b.store;
    let list = |filter: Value| s.list_entity_identities(&de::<IdentityFilter>(filter));
    assert_eq!(
        s.unlink_entity_identity("g\0x", "people/a", "default")
            .unwrap_err(),
        nul()
    );
    assert_eq!(
        s.unlink_entity_identity("g-x", "people/\0a", "default")
            .unwrap_err(),
        nul()
    );
    assert_eq!(
        s.unlink_entity_identity("g-x", "people/a", "d\0efault")
            .unwrap_err(),
        nul()
    );
    assert_eq!(list(json!({ "entity_id": "g\0x" })).unwrap_err(), nul());
    assert_eq!(list(json!({ "slug": "people/\0a" })).unwrap_err(), nul());
    assert_eq!(
        list(json!({ "slug": "people/a", "slug_source_id": "d\0" })).unwrap_err(),
        nul()
    );
    assert_eq!(
        list(json!({ "allowed_sources": ["d\0"] })).unwrap_err(),
        nul()
    );
    // The seed's source id is bound only with a slug: alone it is never bound, so it filters nothing and refuses nothing.
    assert!(list(json!({ "slug_source_id": "d\0" })).unwrap().is_empty());
    let texts = |items: &[&str]| items.iter().map(|t| t.to_string()).collect::<Vec<_>>();
    // Both lists are bound whether or not the other is empty.
    for (sources, slugs) in [
        (texts(&["d\0"]), texts(&["x"])),
        (texts(&["default"]), texts(&["x\0"])),
        (texts(&[]), texts(&["x\0"])),
        (texts(&["d\0"]), texts(&[])),
    ] {
        assert_eq!(
            s.read_entity_identity_ids_for_pages(&sources, &slugs)
                .unwrap_err(),
            nul()
        );
    }
    assert_eq!(s.read_canonical_twin("d\0", "people/a").unwrap_err(), nul());
    assert_eq!(
        s.read_canonical_twin("default", "people/\0a").unwrap_err(),
        nul()
    );
}

#[test]
fn the_page_title_and_alias_reads_refuse_a_nul_the_way_postgres_does() {
    use gbrain_store::alias_fanout_reads::TitleQuery;
    let b = Brain::new("ei-nul-alias");
    b.page("default", "people/alice-example");
    let s = &b.store;
    let texts = |items: &[&str]| items.iter().map(|t| t.to_string()).collect::<Vec<_>>();
    let titles = |t: &[&str], src: &[&str], ty: &[&str]| {
        s.find_pages_by_titles(&TitleQuery {
            title_norms: texts(t),
            source_ids: texts(src),
            types: texts(ty),
            exclude_private: None,
        })
    };
    assert_eq!(
        titles(&["a\0"], &["default"], &["person"]).unwrap_err(),
        nul()
    );
    assert_eq!(titles(&["a"], &["d\0"], &["person"]).unwrap_err(), nul());
    assert_eq!(titles(&["a"], &["default"], &["p\0"]).unwrap_err(), nul());
    // An empty list answers [] before the statement binds anything.
    assert!(titles(&[], &["d\0"], &["p\0"]).unwrap().is_empty());
    assert!(titles(&["a\0"], &[], &["p\0"]).unwrap().is_empty());
    assert!(titles(&["a\0"], &["d\0"], &[]).unwrap().is_empty());

    assert_eq!(s.read_page_title("d\0", "people/a").unwrap_err(), nul());
    assert_eq!(
        s.read_page_title("default", "people/\0a").unwrap_err(),
        nul()
    );

    assert_eq!(
        s.resolve_case_sensitive_aliases(&texts(&["a\0"]), &texts(&["default"]))
            .unwrap_err(),
        nul()
    );
    assert_eq!(
        s.resolve_case_sensitive_aliases(&texts(&["a"]), &texts(&["d\0"]))
            .unwrap_err(),
        nul()
    );
    assert!(
        s.resolve_case_sensitive_aliases(&texts(&[]), &texts(&["d\0"]))
            .unwrap()
            .is_empty()
    );
    assert!(
        s.resolve_case_sensitive_aliases(&texts(&["a\0"]), &texts(&[]))
            .unwrap()
            .is_empty()
    );

    assert_eq!(
        s.read_page_alias_rows(&texts(&["d\0"]), &texts(&["x"]))
            .unwrap_err(),
        nul()
    );
    assert_eq!(
        s.read_page_alias_rows(&texts(&["default"]), &texts(&["x\0"]))
            .unwrap_err(),
        nul()
    );
    assert!(
        s.read_page_alias_rows(&texts(&["d\0"]), &texts(&[]))
            .unwrap()
            .is_empty()
    );
    assert!(
        s.read_page_alias_rows(&texts(&[]), &texts(&["x\0"]))
            .unwrap()
            .is_empty()
    );
}

#[test]
fn the_entity_key_and_restricted_member_reads_refuse_a_nul_the_way_postgres_does() {
    use gbrain_store::facts::PrivacyPolicy;
    use gbrain_store::identity_reviews::{EntityKeyRowsOpts, MemberRef};
    let b = Brain::new("ei-nul-keys");
    b.page("default", "people/alice-example");
    let s = &b.store;
    let rows = |extra: Value| {
        let mut opts = json!({ "types": ["person"], "keys": ["name"], "limit": 10 });
        opts.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        s.list_entity_key_rows(&de::<EntityKeyRowsOpts>(opts))
    };
    assert_eq!(rows(json!({ "types": ["p\0"] })).unwrap_err(), nul());
    assert_eq!(rows(json!({ "keys": ["n\0"] })).unwrap_err(), nul());
    assert_eq!(
        rows(json!({ "after": { "source_id": "d\0", "slug": "x" } })).unwrap_err(),
        nul()
    );
    assert_eq!(
        rows(json!({ "after": { "source_id": "d", "slug": "x\0" } })).unwrap_err(),
        nul()
    );
    assert_eq!(
        rows(json!({ "members": [{ "source_id": "d\0", "slug": "x" }] })).unwrap_err(),
        nul()
    );
    assert_eq!(
        rows(json!({ "members": [{ "source_id": "d", "slug": "x\0" }] })).unwrap_err(),
        nul()
    );
    assert_eq!(
        rows(json!({ "tokens": { "values": ["v\0"], "fields": ["f"] } })).unwrap_err(),
        nul()
    );
    assert_eq!(
        rows(json!({ "tokens": { "values": ["v"], "fields": ["f\0"] } })).unwrap_err(),
        nul()
    );
    let policy = PrivacyPolicy::default();
    let member = |source: &str, slug: &str| MemberRef {
        source_id: source.into(),
        slug: slug.into(),
    };
    assert_eq!(
        s.list_restricted_identity_members(&[member("d\0", "x")], &policy)
            .unwrap_err(),
        nul()
    );
    assert_eq!(
        s.list_restricted_identity_members(&[member("d", "x\0")], &policy)
            .unwrap_err(),
        nul()
    );
    assert!(
        s.list_restricted_identity_members(&[], &policy)
            .unwrap()
            .is_empty()
    );
}

#[test]
fn an_identity_decision_binds_its_texts_after_the_revision_check_in_statement_order() {
    use gbrain_store::identity_reviews::ApplyDecisions;
    let b = Brain::new("ei-nul-decisions");
    b.page("default", "people/alice-example");
    let s = &b.store;
    let decision = |over: Value| {
        let mut d = json!({
            "decision_id": "d1", "verdict": "same", "members": [{"source_id": "default", "slug": "people/alice-example"}],
            "group_id": null, "entity_id": "e1", "canonical": null, "decided_by": "owner", "decided_at": null,
            "origin": "database", "home_source_id": null, "git_blob": null,
        });
        d.as_object_mut()
            .unwrap()
            .extend(over.as_object().unwrap().clone());
        d
    };
    let apply = |input: Value| s.apply_identity_decisions(&de::<ApplyDecisions>(input));
    // A stale revision answers before any parameter is bound.
    let stale = apply(json!({ "expect_revision": "nope", "remove": ["a\0"], "upsert": [decision(json!({ "decision_id": "a\0" }))] })).unwrap();
    assert_eq!(stale["stale"], json!(true));
    // No removal and no automatic plan to bind: nothing to refuse.
    assert_eq!(apply(json!({ "remove": [] })).unwrap()["removed"], json!(0));
    for (name, input) in [
        ("remove", json!({ "remove": ["a\0"] })),
        (
            "decision_id",
            json!({ "upsert": [decision(json!({ "decision_id": "a\0" }))] }),
        ),
        (
            "verdict",
            json!({ "upsert": [decision(json!({ "verdict": "same\0" }))] }),
        ),
        (
            "group_id",
            json!({ "upsert": [decision(json!({ "group_id": "a\0" }))] }),
        ),
        (
            "entity_id",
            json!({ "upsert": [decision(json!({ "entity_id": "a\0" }))] }),
        ),
        (
            "canonical source",
            json!({ "upsert": [decision(json!({ "canonical": { "source_id": "a\0", "slug": "x" } }))] }),
        ),
        (
            "canonical slug",
            json!({ "upsert": [decision(json!({ "canonical": { "source_id": "default", "slug": "x\0" } }))] }),
        ),
        (
            "decided_by",
            json!({ "upsert": [decision(json!({ "decided_by": "a\0" }))] }),
        ),
        (
            "decided_at",
            json!({ "upsert": [decision(json!({ "decided_at": "2026-01-01\0" }))] }),
        ),
        (
            "origin",
            json!({ "upsert": [decision(json!({ "origin": "a\0" }))] }),
        ),
        (
            "home_source_id",
            json!({ "upsert": [decision(json!({ "home_source_id": "a\0" }))] }),
        ),
        (
            "git_blob",
            json!({ "upsert": [decision(json!({ "git_blob": "a\0" }))] }),
        ),
        (
            "git_export",
            json!({ "upsert": [decision(json!({ "git_export": "never\0" }))] }),
        ),
        (
            "auto unlink",
            json!({ "auto": { "link": [], "unlink": ["a\0"] } }),
        ),
        (
            "auto entity",
            json!({ "auto": { "link": [{ "entity_id": "a\0", "canonical_page_id": 1, "members": [{ "source_id": "default", "page_id": 1, "generation": 1 }] }], "unlink": [] } }),
        ),
        (
            "auto source",
            json!({ "auto": { "link": [{ "entity_id": "e", "canonical_page_id": 1, "members": [{ "source_id": "a\0", "page_id": 1, "generation": 1 }] }], "unlink": [] } }),
        ),
    ] {
        assert_eq!(apply(input).unwrap_err(), nul(), "{name}");
    }
    // A member or an evidence text is bound as jsonb, where the NUL is an escape Postgres cannot store (22P05).
    let members = json!([{ "source_id": "a\0", "slug": "x" }]);
    assert_eq!(
        apply(json!({ "upsert": [decision(json!({ "members": members }))] })).unwrap_err(),
        nul_in_json()
    );
    let evidence = json!({ "verdict": "different", "entity_id": null, "evidence": ["a\0"] });
    assert_eq!(
        apply(json!({ "upsert": [decision(evidence)] })).unwrap_err(),
        nul_in_json()
    );
    // Empty evidence is bound as null; the parameters bind in column order, so the first bad one decides the error.
    let empty = json!({ "verdict": "different", "entity_id": null, "evidence": [] });
    assert_eq!(
        apply(json!({ "upsert": [decision(empty)] })).unwrap()["upserted"],
        json!(1)
    );
    let json_first = json!({ "members": [{ "source_id": "a\0", "slug": "x" }], "group_id": "a\0" });
    assert_eq!(
        apply(json!({ "upsert": [decision(json_first)] })).unwrap_err(),
        nul_in_json()
    );
    let text_first =
        json!({ "members": [{ "source_id": "a\0", "slug": "x" }], "decision_id": "a\0" });
    assert_eq!(
        apply(json!({ "upsert": [decision(text_first)] })).unwrap_err(),
        nul()
    );
    // The timestamp converts at its own place in that order: a bad one beats a NUL bound after it, and loses to one bound
    // before it.
    let not_a_time = |over: Value| {
        let mut d = decision(
            json!({ "verdict": "different", "entity_id": null, "decided_at": "not-a-timestamp" }),
        );
        d.as_object_mut()
            .unwrap()
            .extend(over.as_object().unwrap().clone());
        apply(json!({ "upsert": [d] })).unwrap_err()
    };
    for later in [json!({ "evidence": ["a\0"] }), json!({ "git_blob": "a\0" })] {
        let err = not_a_time(later.clone());
        assert!(
            err.message
                .contains("decided_at is not a timestamp: not-a-timestamp"),
            "{later}: {err:?}"
        );
    }
    assert_eq!(not_a_time(json!({ "decided_by": "a\0" })), nul());
    // An automatic group with no members adds no row to the plan, so its id is never bound, alone or beside a group
    // that has members.
    let empty_group = json!({ "entity_id": "a\0", "canonical_page_id": 1, "members": [] });
    let clean_group = json!({ "entity_id": "e", "canonical_page_id": 1,
        "members": [{ "source_id": "default", "page_id": 1, "generation": 1 }] });
    for link in [
        json!([empty_group.clone()]),
        json!([empty_group, clean_group]),
    ] {
        assert!(
            apply(json!({ "auto": { "link": link.clone(), "unlink": [] } })).is_ok(),
            "{link}"
        );
    }
    // Nothing the refused calls carried was written.
    assert_eq!(
        s.list_identity_decisions().unwrap()["decisions"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn identity_decisions_link_confirmed_members_and_refuse_a_stale_revision() {
    use gbrain_store::identity_reviews::ApplyDecisions;
    let b = Brain::new("identity-decisions");
    b.page("default", "people/alice-example");
    b.page("other", "people/alice-example");
    let decision = json!({
        "decision_id": "00000000000000aa", "verdict": "same",
        "members": [{"source_id": "default", "slug": "people/alice-example"}, {"source_id": "other", "slug": "people/alice-example"}],
        "group_id": null, "entity_id": "dedupe/aa", "canonical": {"source_id": "other", "slug": "people/alice-example"},
        "decided_by": "owner", "decided_at": "2026-11-18T00:00:00Z", "origin": "git", "home_source_id": "default", "git_blob": "b1",
    });
    let applied = b
        .store
        .apply_identity_decisions(&de::<ApplyDecisions>(json!({ "upsert": [decision] })))
        .unwrap();
    assert_eq!(
        applied,
        json!({ "upserted": 1, "removed": 0, "linked": 2, "unlinked": 0 })
    );
    let read = b.store.list_identity_decisions().unwrap();
    assert_eq!(
        read["revision"],
        json!("00000000000000aa:same:dedupe/aa:git:b1")
    );
    assert_eq!(read["pending"], json!([]));
    assert_eq!(
        read["decisions"][0]["decided_at"],
        json!("2026-11-18 00:00:00+00")
    );
    let rows = b
        .store
        .list_entity_identities(&de::<IdentityFilter>(json!({ "entity_id": "dedupe/aa" })))
        .unwrap();
    let canonical: Vec<(Value, Value)> = rows
        .iter()
        .map(|r| (r["source_id"].clone(), r["canonical"].clone()))
        .collect();
    assert_eq!(
        canonical,
        [
            (json!("other"), json!(true)),
            (json!("default"), json!(false))
        ]
    );
    // An apply pinned to an older revision writes nothing.
    let stale = b
        .store
        .apply_identity_decisions(&de::<ApplyDecisions>(
            json!({ "remove": ["00000000000000aa"], "expect_revision": "" }),
        ))
        .unwrap();
    assert_eq!(
        stale,
        json!({ "upserted": 0, "removed": 0, "linked": 0, "unlinked": 0, "stale": true })
    );
    assert_eq!(
        b.store.list_identity_decisions().unwrap()["decisions"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    // A hand link is never touched; removing the decision unlinks only its confirmed rows.
    b.page("default", "people/bob-example");
    let hand = json!({ "entity_id": "dedupe/aa", "slug": "people/bob-example", "source_id": "default",
        "confidence": 0.5, "established_by": "manual", "canonical": false });
    assert!(
        b.store
            .link_entity_identity(&de::<IdentityLink>(hand))
            .unwrap()
    );
    let removed = b.store.apply_identity_decisions(&de::<ApplyDecisions>(json!({
        "remove": ["00000000000000aa"], "expect_revision": "00000000000000aa:same:dedupe/aa:git:b1",
    }))).unwrap();
    assert_eq!(
        removed,
        json!({ "upserted": 0, "removed": 1, "linked": 0, "unlinked": 2 })
    );
    let left = b
        .store
        .list_entity_identities(&de::<IdentityFilter>(json!({ "entity_id": "dedupe/aa" })))
        .unwrap();
    assert_eq!(
        left.iter().map(|r| r["slug"].clone()).collect::<Vec<_>>(),
        [json!("people/bob-example")]
    );
}

#[test]
fn a_non_finite_confidence_is_kept_exactly_and_never_breaks_a_listing() {
    let b = Brain::new("ei-non-finite");
    let values = [
        ("people/a-nan", f64::NAN),
        ("people/b-inf", f64::INFINITY),
        ("people/c-neg-inf", f64::NEG_INFINITY),
        ("people/d-finite", 0.1 + 0.2),
    ];
    for (slug, confidence) in values {
        b.page("default", slug);
        assert!(
            b.store
                .link_entity_identity(&IdentityLink {
                    entity_id: "g".into(),
                    slug: slug.into(),
                    source_id: "default".into(),
                    confidence,
                    established_by: "manual".into(),
                    canonical: None,
                })
                .unwrap()
        );
    }
    // Postgres keeps every float8 and lists it back; JSON has no number for NaN or ±Infinity, so the row carries the
    // text Postgres prints for them, and a finite value round-trips bit for bit.
    let rows = b
        .store
        .list_entity_identities(&IdentityFilter::default())
        .unwrap();
    let got: Vec<(String, Value)> = rows
        .iter()
        .map(|r| {
            (
                r["slug"].as_str().unwrap().to_string(),
                r["confidence"].clone(),
            )
        })
        .collect();
    assert_eq!(
        got,
        [
            ("people/a-nan".to_string(), json!("NaN")),
            ("people/b-inf".to_string(), json!("Infinity")),
            ("people/c-neg-inf".to_string(), json!("-Infinity")),
            ("people/d-finite".to_string(), json!(0.1 + 0.2)),
        ]
    );
    assert_eq!(
        rows[3]["confidence"].as_f64().unwrap().to_bits(),
        (0.1f64 + 0.2).to_bits()
    );
}

#[test]
fn identity_decisions_keep_non_empty_evidence_and_sweep_a_broken_sync_link() {
    use gbrain_store::identity_reviews::ApplyDecisions;
    let b = Brain::new("identity-decisions-evidence");
    b.page("default", "companies/acme-example");
    let decision = |id: &str, evidence: Value| {
        json!({
            "decision_id": id, "verdict": "different",
            "members": [{"source_id": "default", "slug": "companies/acme-example"}],
            "group_id": null, "entity_id": null, "canonical": null, "decided_by": "owner",
            "decided_at": null, "origin": "database", "home_source_id": null, "git_blob": null,
            "evidence": evidence,
        })
    };
    b.store
        .apply_identity_decisions(&de::<ApplyDecisions>(json!({ "upsert": [
            decision("01", json!(["linkedin:acme-example"])), decision("02", json!([])), decision("03", Value::Null),
        ] })))
        .unwrap();
    let read = b.store.list_identity_decisions().unwrap();
    let evidence: Vec<Value> = read["decisions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d["evidence"].clone())
        .collect();
    assert_eq!(
        evidence,
        [json!(["linkedin:acme-example"]), Value::Null, Value::Null]
    );
    // A company link the sync made ('dedupe:auto') is swept by the apply, as the SQL apply does: a
    // group left with one member is broken, so the apply removes it along with the decision.
    let auto = json!({ "entity_id": "company/acme", "slug": "companies/acme-example", "source_id": "default",
        "confidence": 1.0, "established_by": "dedupe:auto", "canonical": true });
    assert!(
        b.store
            .link_entity_identity(&de::<IdentityLink>(auto))
            .unwrap()
    );
    assert_eq!(
        b.members(),
        ["company/acme:default:companies/acme-example:true"]
    );
    let applied = b
        .store
        .apply_identity_decisions(&de::<ApplyDecisions>(json!({ "remove": ["01"] })))
        .unwrap();
    assert_eq!(applied["removed"], json!(1));
    assert_eq!(
        b.store.list_identity_decisions().unwrap()["decisions"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert!(b.members().is_empty());
}

#[test]
fn a_link_sent_with_a_non_finite_confidence_as_text_decodes_and_bad_text_is_refused() {
    let link: IdentityLink = de(
        json!({ "entity_id": "g", "slug": "s", "source_id": "default",
        "confidence": "-Infinity", "established_by": "manual", "canonical": null }),
    );
    assert_eq!(link.confidence, f64::NEG_INFINITY);
    let bad = serde_json::from_value::<IdentityLink>(
        json!({ "entity_id": "g", "slug": "s", "source_id": "default",
        "confidence": "high", "established_by": "manual", "canonical": null }),
    );
    assert!(bad.is_err());
}

#[test]
fn identity_decisions_take_back_the_decided_at_text_the_list_returns() {
    use gbrain_store::identity_reviews::ApplyDecisions;
    // fillDecisionEvidence reads the decisions and writes them back with their evidence; the SQL
    // casts the `timestamptz::text` it read (`2026-11-18 00:00:00+00`), so the time must survive.
    let b = Brain::new("identity-decided-at");
    b.page("default", "people/alice-example");
    b.page("other", "people/alice-example");
    let decision = |decided_at: &str| {
        json!({
            "decision_id": "00000000000000ab", "verdict": "different",
            "members": [{"source_id": "default", "slug": "people/alice-example"}, {"source_id": "other", "slug": "people/alice-example"}],
            "group_id": null, "entity_id": null, "canonical": null,
            "decided_by": "owner", "decided_at": decided_at, "origin": "database", "home_source_id": null, "git_blob": null,
        })
    };
    let apply = |d: Value| {
        b.store
            .apply_identity_decisions(&de::<ApplyDecisions>(json!({ "upsert": [d] })))
    };
    apply(decision("2026-11-18T00:00:00Z")).unwrap();
    let read = b.store.list_identity_decisions().unwrap();
    let text = read["decisions"][0]["decided_at"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(text, "2026-11-18 00:00:00+00");
    apply(decision(&text)).unwrap();
    apply(decision("2026-11-18 01:30:00-01:30")).unwrap();
    let read = b.store.list_identity_decisions().unwrap();
    assert_eq!(
        read["decisions"][0]["decided_at"],
        json!("2026-11-18 03:00:00+00")
    );
    let err = apply(decision("yesterday")).unwrap_err().to_string();
    assert!(
        err.contains("decided_at is not a timestamp: yesterday"),
        "{err}"
    );
}

#[test]
fn identity_decisions_refuse_a_non_ascii_decided_at_and_keep_non_ascii_text() {
    use gbrain_store::identity_reviews::ApplyDecisions;
    // A decided_at with a non-ASCII character where the zone is looked for (byte 19) is refused as
    // the SQL cast refuses it, never a panic; non-ASCII names, slugs and deciders round-trip.
    let b = Brain::new("identity-decided-at-non-ascii");
    b.page("default", "people/zo\u{eb}-example");
    b.page("other", "people/zo\u{eb}-example");
    let decision = |decided_at: &str| {
        json!({
            "decision_id": "00000000000000cd", "verdict": "different",
            "members": [{"source_id": "default", "slug": "people/zo\u{eb}-example"}, {"source_id": "other", "slug": "people/zo\u{eb}-example"}],
            "group_id": null, "entity_id": null, "canonical": null,
            "decided_by": "Zo\u{eb} \u{6771}\u{4eac}", "decided_at": decided_at, "origin": "database", "home_source_id": null, "git_blob": null,
        })
    };
    let apply = |d: Value| {
        b.store
            .apply_identity_decisions(&de::<ApplyDecisions>(json!({ "upsert": [d] })))
    };
    let bad = "2026-11-18 00:00:0\u{e9}+00";
    let err = apply(decision(bad)).unwrap_err().to_string();
    assert!(err.contains("decided_at is not a timestamp"), "{err}");
    assert_eq!(
        b.store.list_identity_decisions().unwrap()["decisions"],
        json!([])
    );
    apply(decision("2026-11-18T00:00:00Z")).unwrap();
    let read = b.store.list_identity_decisions().unwrap();
    assert_eq!(
        read["decisions"][0]["decided_by"],
        json!("Zo\u{eb} \u{6771}\u{4eac}")
    );
    assert_eq!(
        read["decisions"][0]["members"][0]["slug"],
        json!("people/zo\u{eb}-example")
    );
}

#[test]
fn identity_decisions_keep_the_never_export_mark_and_refuse_any_other() {
    use gbrain_store::identity_reviews::ApplyDecisions;
    let b = Brain::new("identity-decisions-git-export");
    let decision = |id: &str, mark: Value| {
        json!({
            "decision_id": id, "verdict": "different",
            "members": [{"source_id": "default", "slug": "people/alice-example"}, {"source_id": "default", "slug": "people/bob-example"}],
            "group_id": null, "entity_id": null, "canonical": null, "decided_by": "owner", "decided_at": null,
            "origin": "database", "home_source_id": null, "git_blob": null, "git_export": mark,
        })
    };
    b.store
        .apply_identity_decisions(&de::<ApplyDecisions>(
            json!({ "upsert": [decision("01", json!("never")), decision("02", Value::Null)] }),
        ))
        .unwrap();
    let read = b.store.list_identity_decisions().unwrap();
    let marks: Vec<Value> = read["decisions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d["git_export"].clone())
        .collect();
    assert_eq!(marks, [json!("never"), Value::Null]);
    let refused = b.store.apply_identity_decisions(&de::<ApplyDecisions>(
        json!({ "upsert": [decision("03", json!("always"))] }),
    ));
    assert!(refused.is_err());
    assert_eq!(
        b.store.list_identity_decisions().unwrap()["decisions"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
}
