//! Baseline regressions for the reader paths that must use the seed fingerprint locale.
//!
//! The checked-in fixture configures each seed context through the current public API. Its
//! behavior-only baseline overlay removes that setup before running against the pinned baseline,
//! where the imported `en_US.utf8` digests make each reader's missing locale candidate observable.

use super::{ExpireFactArgs, InsertFactsArgs};
use crate::Store;
use crate::facts::extractor_classify::ExtractorClassificationQuery;
use crate::facts::remember_reads::{
    ClaimWithdrawalArgs, MemberWithdrawalArgs, ReplacementTargetArgs,
};
use crate::facts::withdrawal_discovery::DiscoveryRead;
use crate::facts::withdrawal_fence::FenceClaim;
use crate::pages::{PageInput, PutPageOptions};
use serde_json::{Value, json};
use std::collections::BTreeMap;

const SEED: &str = "withdrawal-reader-locale";
const EN_US_CURRENT_U85: &str = "aa0ba198c62bb24a1ec70caff7f8a53d7e423117ac7cb452e1d5e77251bba9ec";
const EN_US_V1_U85: &str = "1307b1a4c5c4075976f02e9a9e958d15637aef9411454ed9b48008db1507d28d";
const EN_US_CURRENT_ASCII: &str =
    "1a989ea86150171c687b0727f218eedbb94c4665a7da9b0add1bf5de607f2bf1";
const CLAIM_U85: &str = "Alpha\u{85}Beta.";
const CLAIM_U1680: &str = "Alpha\u{1680}Beta.";

fn args<T: serde::de::DeserializeOwned>(value: Value) -> T {
    serde_json::from_value(value).unwrap()
}

type SeedRow = BTreeMap<String, Option<String>>;

fn seed_row(pairs: &[(&str, &str)]) -> SeedRow {
    pairs
        .iter()
        .map(|(key, value)| ((*key).to_owned(), Some((*value).to_owned())))
        .collect()
}

fn start_seed(store: &Store, context: &str) {
    store
        .configure_seed_fingerprint_context(SEED, context)
        .unwrap();
    store.import_relation(SEED, "sources", Vec::new()).unwrap();
}

fn ledger(store: &Store, hash: &str, subject: &str) {
    store
        .import_relation(
            SEED,
            "fact_withdrawals",
            vec![seed_row(&[
                ("source_id", "default"),
                ("visibility", "private"),
                ("subject", subject),
                ("fact_hash", hash),
                ("withdrawn_at", "2026-03-04 05:06:07+00"),
            ])],
        )
        .unwrap();
}

fn page(store: &Store, slug: &str, frontmatter: Value) {
    let input: PageInput = args(json!({
        "type": "note",
        "title": slug,
        "compiled_truth": "fixture",
        "frontmatter": frontmatter,
    }));
    store
        .put_page(slug, &input, &args::<PutPageOptions>(json!({})))
        .unwrap();
}

fn fact(store: &Store, text: &str, source: &str, page: Option<&str>) -> u64 {
    let id = store
        .insert_facts(&args::<InsertFactsArgs>(json!({
            "sourceId": "default",
            "rows": [{
                "fact": text,
                "visibility": "private",
                "source": source,
                "source_markdown_slug": page,
            }],
        })))
        .unwrap()["ids"][0]
        .as_u64()
        .unwrap();
    id
}

fn expire(store: &Store, id: u64) {
    store
        .expire_fact(&args::<ExpireFactArgs>(json!({ "id": id })))
        .unwrap();
}

fn remote_floor() -> Value {
    json!({
        "honorAliases": true,
        "restricted": false,
        "ownerOnly": "fn",
    })
}

#[test]
fn locale_reader_member_page_uses_en_us_v1_for_punctuation_backing() {
    let store = crate::test_support::store();
    start_seed(&store, "en-us-v1");
    page(&store, "memory/members/member-example", json!({}));
    let id = fact(
        &store,
        "Alpha\u{85}Beta",
        "mcp:put_page",
        Some("memory/members/member-example"),
    );
    expire(&store, id);
    ledger(&store, EN_US_V1_U85, "*");

    let query: MemberWithdrawalArgs = args(json!({
        "sourceId": "default",
        "visibility": "private",
        "fact": CLAIM_U85,
        "page": "memory/members/member-example",
        "owner": false,
        "policy": { "honorAliases": true, "entityPrivacy": true, "ownerOnly": "fn" },
    }));
    assert!(store.read_member_page_withdrawal(&query).unwrap().is_some());
}

#[test]
fn locale_reader_claim_withdrawal_hides_en_us_v1_private_backing() {
    let store = crate::test_support::store();
    start_seed(&store, "en-us-v1");
    page(
        &store,
        "notes/private-backing",
        json!({ "visibility": "private" }),
    );
    let id = fact(
        &store,
        "Alpha\u{85}Beta",
        "mcp:put_page",
        Some("notes/private-backing"),
    );
    expire(&store, id);
    ledger(&store, EN_US_V1_U85, "*");

    let query: ClaimWithdrawalArgs = args(json!({
        "sourceId": "default",
        "visibility": "private",
        "fact": CLAIM_U85,
        "excludePrivate": { "honorAliases": true, "entityPrivacy": true, "ownerOnly": "fn" },
    }));
    assert_eq!(
        store.read_claim_withdrawal(&query).unwrap(),
        json!({ "hidden": true, "row": null })
    );
}

#[test]
fn locale_reader_backing_does_not_disclose_a_cross_fold_readable_row() {
    let store = crate::test_support::store();
    start_seed(&store, "en-us-v1");
    page(
        &store,
        "notes/private-backing",
        json!({ "visibility": "private" }),
    );
    page(&store, "notes/public-backing", json!({}));
    let hidden = fact(
        &store,
        CLAIM_U1680,
        "mcp:put_page",
        Some("notes/private-backing"),
    );
    let readable = fact(
        &store,
        CLAIM_U85,
        "mcp:put_page",
        Some("notes/public-backing"),
    );
    expire(&store, hidden);
    expire(&store, readable);
    ledger(&store, EN_US_CURRENT_ASCII, "*");

    let query = args(json!({
        "sourceId": "default",
        "visibility": "private",
        "fact": CLAIM_U85,
        "entitySlug": null,
        "ownedPage": null,
        "remoteFloor": remote_floor(),
    }));
    assert_eq!(
        store.read_fact_withdrawn_backing(&query).unwrap(),
        json!({ "visible": false, "hidden": false })
    );
}

#[test]
fn locale_reader_discovery_keeps_en_us_v1_text_and_normalized_provenance() {
    let store = crate::test_support::store();
    start_seed(&store, "en-us-v1");
    page(&store, "notes/discovery-target", json!({}));
    fact(&store, CLAIM_U85, "mcp:put_page", None);
    fact(
        &store,
        "Alpha\u{85}Beta",
        "mcp:put_page",
        Some("notes/discovery-target"),
    );

    let keys = store
        .read_withdrawal_discovery(&args::<DiscoveryRead>(json!({
            "kind": "claim_keys",
            "sourceId": "default",
            "claims": [{
                "visibility": "private",
                "fact_hash": EN_US_V1_U85,
                "subject": "*",
                "claim": null,
            }],
        })))
        .unwrap();
    assert_eq!(keys[0]["norm"], json!("alpha\u{85}beta"));

    let pages = store
        .read_withdrawal_discovery(&args::<DiscoveryRead>(json!({
            "kind": "provenance_pages",
            "sourceId": "default",
            "keys": [{
                "visibility": "private",
                "fact_hash": EN_US_V1_U85,
                "subject": "*",
                "norm": "alpha\u{85}beta",
                "patterns": [],
            }],
        })))
        .unwrap();
    assert_eq!(pages.len(), 1);
}

#[test]
fn locale_reader_extractor_classification_uses_en_us_current() {
    let store = crate::test_support::store();
    start_seed(&store, "en-us-v1");
    page(&store, "chats/locale", json!({}));
    let id = fact(
        &store,
        CLAIM_U85,
        "cli:extract-conversation-facts:v1",
        Some("chats/locale"),
    );
    expire(&store, id);
    ledger(&store, EN_US_CURRENT_U85, "*");

    let query: ExtractorClassificationQuery = args(json!({
        "sourceIds": ["default"],
        "slug": "chats/locale",
    }));
    let rows = store
        .list_extractor_facts_for_classification(&query)
        .unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["withdrawn"], true);
}

#[test]
fn locale_reader_fence_check_uses_en_us_current() {
    let store = crate::test_support::store();
    start_seed(&store, "en-us-v1");
    ledger(&store, EN_US_CURRENT_U85, "*");
    assert!(
        store
            .has_withdrawn_fence_claim(
                "default",
                &[FenceClaim {
                    claim: CLAIM_U85.to_owned(),
                    visibility: Some("private".to_owned())
                }],
                Some("people/locale-example"),
            )
            .unwrap()
    );
}

#[test]
fn locale_reader_replacement_target_uses_en_us_current() {
    let store = crate::test_support::store();
    start_seed(&store, "en-us-v1");
    let id = fact(&store, CLAIM_U85, "chat", None);
    ledger(&store, EN_US_CURRENT_U85, "*");

    let query: ReplacementTargetArgs = args(json!({
        "targetId": id,
        "sourceId": "default",
        "excludePrivate": null,
        "ownPage": null,
        "lock": null,
    }));
    assert_eq!(
        store.read_replacement_target(&query).unwrap().unwrap()["withdrawn"],
        true
    );
}

#[test]
fn locale_reader_native_provenance_finds_a_v1_only_hash_without_norm() {
    let store = crate::test_support::store();
    start_seed(&store, "native-v1");
    page(&store, "notes/native-v1-provenance", json!({}));
    fact(
        &store,
        "Alpha Beta.",
        "mcp:put_page",
        Some("notes/native-v1-provenance"),
    );

    let pages = store
        .read_withdrawal_discovery(&args::<DiscoveryRead>(json!({
            "kind": "provenance_pages",
            "sourceId": "default",
            "keys": [{
                "visibility": "private",
                "fact_hash": "1764b1b906e9be477ba15605fb175e52ddfd4126ced91a4382af71b2c0f6207a",
                "subject": "*",
                "norm": null,
                "patterns": [],
            }],
        })))
        .unwrap();
    assert_eq!(pages.len(), 1);
}
