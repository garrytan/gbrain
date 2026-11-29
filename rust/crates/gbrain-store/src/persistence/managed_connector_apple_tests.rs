//! The Apple Contacts connector sync's statements (`managed_connector_apple.rs`, row 70a): each case writes the sources,
//! pages, facts and identity rows as the store keeps them and checks what the Postgres text of the name answers
//! (src/core/engine-sql/managed-connector-statements.ts).

use crate::Store;
use crate::entity_identities::IdentityLink;
use crate::facts::{InsertFactsArgs, NewFactInput, fact_fingerprint};
use crate::pages::{PageInput, PutPageOptions};
use crate::sources::SourceInput;
use crate::test_support::store;
use serde_json::{Value, json};

/// The connector kinds the TypeScript binds as `$2` (CONNECTOR_SOURCE_KINDS).
const KINDS: [&str; 6] = [
    "google",
    "github",
    "meetings",
    "slack",
    "imessage",
    "apple-contacts",
];

fn rows(s: &Store, name: &str, params: Value) -> Vec<Value> {
    s.sync_store_rows(name, params.as_array().unwrap())
        .unwrap()
        .as_array()
        .unwrap()
        .clone()
}

fn source(s: &Store, id: &str, config: Value) {
    let input: SourceInput = serde_json::from_value(json!({ "id": id, "config": config })).unwrap();
    s.upsert_source(&input).unwrap();
}

/// Puts a live page of `page_type` on `source` with the frontmatter `fm`, at its slug as the source path; its id.
fn page(s: &Store, source: &str, slug: &str, page_type: &str, fm: Value) -> u64 {
    let input = PageInput {
        page_type: page_type.into(),
        title: format!("Title {slug}"),
        compiled_truth: "body".into(),
        frontmatter: fm.as_object().cloned(),
        source_path: Some(format!("{slug}.md")),
        ..PageInput::default()
    };
    let options: PutPageOptions =
        serde_json::from_value(json!({ "sourceId": source, "index": false })).unwrap();
    s.put_page(slug, &input, &options).unwrap()["id"]
        .as_u64()
        .unwrap()
}

/// Inserts a fact on `default` the way `insertFacts` does (it writes `expired_at` and `source_markdown_slug`); `edit`
/// sets the other columns.
fn fact(s: &Store, text: &str, source: &str, edit: impl FnOnce(&mut NewFactInput)) -> u64 {
    let mut input = NewFactInput {
        fact: Some(text.into()),
        source: Some(source.into()),
        ..NewFactInput::default()
    };
    edit(&mut input);
    let args = InsertFactsArgs {
        rows: vec![input],
        source_id: "default".into(),
        delete_for_page_first: None,
    };
    s.insert_facts(&args).unwrap()["ids"][0].as_u64().unwrap()
}

fn link(s: &Store, entity: &str, source: &str, slug: &str) {
    let input = IdentityLink {
        entity_id: entity.into(),
        slug: slug.into(),
        source_id: source.into(),
        confidence: 1.0,
        established_by: "test".into(),
        canonical: None,
    };
    s.link_entity_identity(&input).unwrap();
}

#[test]
fn the_contact_lookups_read_live_pages_of_the_source_by_contact_id() {
    let s = store();
    source(&s, "contacts", json!({ "kind": "apple-contacts" }));
    page(
        &s,
        "contacts",
        "contacts/ann",
        "person",
        json!({ "apple_contact_id": "c1", "emails": ["a@example.invalid"] }),
    );
    page(
        &s,
        "contacts",
        "contacts/bob",
        "person",
        json!({ "apple_contact_id": "c2" }),
    );
    s.soft_delete_page("contacts/bob", Some("contacts"))
        .unwrap();
    page(
        &s,
        "contacts",
        "contacts/null",
        "person",
        json!({ "apple_contact_id": null }),
    );
    page(
        &s,
        "contacts",
        "contacts/hand",
        "person",
        json!({ "role": "x" }),
    );
    // The same contact id in another source is not this source's.
    page(
        &s,
        "default",
        "people/ann",
        "person",
        json!({ "apple_contact_id": "c9" }),
    );

    assert_eq!(
        rows(&s, "apple_contacts_contact_path", json!(["contacts", "c1"])),
        vec![json!({ "source_path": "contacts/ann.md" })]
    );
    assert!(rows(&s, "apple_contacts_contact_path", json!(["contacts", "c2"])).is_empty());
    assert!(rows(&s, "apple_contacts_contact_path", json!(["contacts", "c9"])).is_empty());
    let found = rows(&s, "apple_contacts_contact_page", json!(["contacts", "c1"]));
    assert_eq!(found.len(), 1);
    assert_eq!(found[0]["slug"], "contacts/ann");
    assert_eq!(
        found[0]["frontmatter"]["emails"],
        json!(["a@example.invalid"])
    );
    assert!(rows(&s, "apple_contacts_contact_page", json!(["contacts", "c2"])).is_empty());
    // Every live page with the key, a null id included; the deleted page and the page without the key are not.
    assert_eq!(
        rows(&s, "apple_contacts_owned_ids", json!(["contacts"])),
        vec![json!({ "id": "c1" }), json!({ "id": null })]
    );
}

#[test]
fn the_identity_sources_are_the_active_non_connector_sources_other_than_this_one_in_byte_order() {
    let s = store();
    source(&s, "contacts", json!({ "kind": "apple-contacts" }));
    source(&s, "mail", json!({ "kind": "google" }));
    source(&s, "notes", json!({}));
    source(&s, "a-notes", json!({ "kind": "custom" }));
    source(&s, "old", json!({}));
    s.set_source_archived("old", true).unwrap();
    assert_eq!(
        rows(
            &s,
            "apple_contacts_identity_sources",
            json!(["contacts", KINDS])
        ),
        vec![
            json!({ "id": "a-notes" }),
            json!({ "id": "default" }),
            json!({ "id": "notes" })
        ]
    );
    // The kinds come from `$2`: with none excluded, the connector sources are candidates too.
    let all = rows(&s, "apple_contacts_identity_sources", json!(["notes", []]));
    assert_eq!(
        all.iter()
            .map(|r| r["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["a-notes", "contacts", "default", "mail"]
    );
}

#[test]
fn the_claim_fingerprints_keep_claim_order_and_match_the_fact_fingerprint() {
    let s = store();
    let found = rows(
        &s,
        "apple_contacts_claim_fingerprints",
        json!([["Company: Acme Example", "Job title:  Engineer"]]),
    );
    assert_eq!(
        found,
        vec![
            json!({ "fp": fact_fingerprint("Company: Acme Example") }),
            json!({ "fp": fact_fingerprint("Job title:  Engineer") }),
        ]
    );
    assert!(rows(&s, "apple_contacts_claim_fingerprints", json!([[]])).is_empty());
}

#[test]
fn the_person_facts_are_the_active_rows_on_the_page_or_unattached_with_a_claim_fingerprint() {
    let s = store();
    let on_entity = fact(
        &s,
        "Company: Acme Example",
        "apple-contacts:contacts",
        |f| {
            f.entity_slug = Some("people/ann".into());
        },
    );
    let on_markdown = fact(&s, "Lives in Harbor", "user", |f| {
        f.source_markdown_slug = Some("people/ann".into());
        f.row_num = Some(1.0);
        f.entity_slug = Some("people/other".into());
    });
    let unattached = fact(&s, "Job title: Engineer", "user", |_| {});
    fact(&s, "Unrelated", "user", |_| {});
    fact(&s, "Company: Old Co", "apple-contacts:contacts", |f| {
        f.entity_slug = Some("people/ann".into());
        f.expired_at = Some("2026-01-01T00:00:00Z".into());
    });
    fact(&s, "Company: Ended Co", "user", |f| {
        f.entity_slug = Some("people/ann".into());
        f.valid_until = Some("2020-01-01T00:00:00Z".into());
    });
    fact(&s, "Other page", "user", |f| {
        f.entity_slug = Some("people/bob".into())
    });

    let fp = fact_fingerprint("job title:   engineer");
    let found = rows(
        &s,
        "apple_contacts_person_facts",
        json!(["default", "people/ann", [fp]]),
    );
    assert_eq!(
        found,
        vec![
            json!({ "id": on_entity, "fact": "Company: Acme Example", "source": "apple-contacts:contacts",
                "fp": fact_fingerprint("Company: Acme Example") }),
            json!({ "id": on_markdown, "fact": "Lives in Harbor", "source": "user", "fp": fact_fingerprint("Lives in Harbor") }),
            json!({ "id": unattached, "fact": "Job title: Engineer", "source": "user", "fp": fact_fingerprint("Job title: Engineer") }),
        ]
    );
    assert!(
        rows(
            &s,
            "apple_contacts_person_facts",
            json!(["contacts", "people/ann", []])
        )
        .is_empty()
    );
}

#[test]
fn the_enrich_reads_give_cards_linked_people_their_facts_and_google_contacts() {
    let s = store();
    source(&s, "contacts", json!({ "kind": "apple-contacts" }));
    source(&s, "mail", json!({ "kind": "google" }));
    source(&s, "chats", json!({ "kind": "slack" }));
    source(&s, "gone", json!({ "kind": "google" }));
    s.set_source_archived("gone", true).unwrap();
    let card_b = page(
        &s,
        "contacts",
        "contacts/b-card",
        "person",
        json!({ "apple_contact_id": "c2" }),
    );
    let card_a = page(
        &s,
        "contacts",
        "contacts/a-card",
        "person",
        json!({ "apple_contact_id": "c1", "company": "Acme" }),
    );
    page(&s, "contacts", "contacts/no-id", "person", json!({}));
    page(
        &s,
        "default",
        "people/ann",
        "person",
        json!({ "role": "Engineer" }),
    );
    let note = page(&s, "default", "people/ann-note", "note", json!({}));
    page(&s, "chats", "people/ann-chat", "person", json!({}));
    page(
        &s,
        "default",
        "people/bob",
        "person",
        json!({ "email": "bob@example.invalid" }),
    );
    page(
        &s,
        "mail",
        "people/zed",
        "person",
        json!({ "google_contact_id": "people/g2" }),
    );
    page(
        &s,
        "mail",
        "people/amy",
        "person",
        json!({ "google_contact_id": "people/g1" }),
    );
    page(
        &s,
        "mail",
        "calendar/e1",
        "calendar-event",
        json!({ "event_id": "e1" }),
    );
    page(
        &s,
        "gone",
        "people/old",
        "person",
        json!({ "google_contact_id": "people/g3" }),
    );

    // Cards in slug byte order, with their id and frontmatter; a page without the key is not a card.
    let cards = rows(&s, "apple_contacts_cards", json!(["contacts"]));
    assert_eq!(
        cards
            .iter()
            .map(|c| (c["id"].as_u64().unwrap(), c["slug"].as_str().unwrap()))
            .collect::<Vec<_>>(),
        [(card_a, "contacts/a-card"), (card_b, "contacts/b-card")]
    );
    assert_eq!(cards[0]["frontmatter"]["company"], "Acme");

    // Card a shares a group with ann (a person in an active non-connector source), a note and a person in a
    // connector source; card b with bob. Only the person pages outside the connectors count.
    link(&s, "ent-ann", "contacts", "contacts/a-card");
    link(&s, "ent-ann", "default", "people/ann");
    link(&s, "ent-ann", "default", "people/ann-note");
    link(&s, "ent-ann", "chats", "people/ann-chat");
    link(&s, "ent-bob", "contacts", "contacts/b-card");
    link(&s, "ent-bob", "default", "people/bob");
    // By card page id: card b was written first.
    assert!(card_b < card_a);
    let people = rows(&s, "apple_contacts_card_people", json!(["contacts", KINDS]));
    assert_eq!(
        people,
        vec![
            json!({ "card_page": card_b, "source_id": "default", "slug": "people/bob",
                "frontmatter": { "email": "bob@example.invalid" } }),
            json!({ "card_page": card_a, "source_id": "default", "slug": "people/ann", "frontmatter": { "role": "Engineer" } }),
        ]
    );
    // From `default`'s side, only the note's group mate ann is a person outside the connectors.
    assert_eq!(
        rows(&s, "apple_contacts_card_people", json!(["default", KINDS])),
        vec![
            json!({ "card_page": note, "source_id": "default", "slug": "people/ann", "frontmatter": { "role": "Engineer" } })
        ]
    );

    // The person page's active facts no Apple Contacts source and not `$3` wrote, in id order, with tier and origin.
    fact(&s, "Company: Acme Example", "user", |f| {
        f.entity_slug = Some("people/ann".into())
    });
    fact(&s, "Company: Mine", "apple-contacts:contacts", |f| {
        f.entity_slug = Some("people/ann".into())
    });
    fact(&s, "Company: Other", "apple-contacts:other", |f| {
        f.entity_slug = Some("people/ann".into())
    });
    fact(&s, "Job title: Old", "user", |f| {
        f.entity_slug = Some("people/ann".into());
        f.expired_at = Some("2026-01-01T00:00:00Z".into());
    });
    fact(&s, "Job title: Engineer", "skip-me", |f| {
        f.entity_slug = Some("people/ann".into())
    });
    let facts = rows(
        &s,
        "apple_contacts_person_page_facts",
        json!(["default", "people/ann", "skip-me"]),
    );
    assert_eq!(facts.len(), 1, "{facts:?}");
    assert_eq!(facts[0]["fact"], "Company: Acme Example");
    assert!(facts[0]["trust_tier"].is_string());
    assert!(facts[0].as_object().unwrap().contains_key("write_origin"));

    // The Google contact pages of active google sources, by source then slug, with their title.
    let google = rows(&s, "apple_contacts_google_contacts", json!([]));
    assert_eq!(
        google
            .iter()
            .map(|g| (
                g["source_id"].as_str().unwrap(),
                g["slug"].as_str().unwrap()
            ))
            .collect::<Vec<_>>(),
        [("mail", "people/amy"), ("mail", "people/zed")]
    );
    assert_eq!(google[0]["title"], "Title people/amy");
    assert_eq!(google[0]["frontmatter"]["google_contact_id"], "people/g1");
}
