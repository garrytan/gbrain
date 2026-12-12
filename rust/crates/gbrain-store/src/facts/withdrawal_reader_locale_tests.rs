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
    store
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
        .unwrap()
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

/// SQL matches the ledger against each backing fact's own two hashes (`fact_hash IN (fp, fp_v1)`): the ledger holds the
/// v1 hash of the claim with its period, the backing fact has no period, so neither of its hashes matches and the row
/// stays readable, as on Postgres and PGLite.
#[test]
fn locale_reader_claim_withdrawal_matches_each_backing_fact_by_its_own_hashes() {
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
        json!({ "hidden": false, "row": { "subject": "*", "visibility": "private",
            "withdrawn_at": "2026-03-04 05:06:07+00" } })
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

fn purge_ledger(store: &Store) {
    store
        .import_relation(
            SEED,
            "fact_purges",
            vec![seed_row(&[
                ("source_id", "default"),
                ("visibility", "private"),
                ("subject", "*"),
                ("fact_hash", EN_US_CURRENT_U85),
                ("purged_at", "2026-03-04 05:06:07+00"),
            ])],
        )
        .unwrap();
}

#[test]
fn locale_reader_purge_check_uses_only_the_seed_fold() {
    let store = crate::test_support::store();
    start_seed(&store, "en-us-v1");
    purge_ledger(&store);
    assert!(
        store
            .is_fact_purged("default", "private", CLAIM_U85, None)
            .unwrap()
    );
    assert!(
        !store
            .is_fact_purged("default", "private", CLAIM_U1680, None)
            .unwrap()
    );
}

#[test]
fn locale_reader_conversation_tombstones_use_only_the_seed_fold() {
    use crate::facts::conversation_reads::TombstoneMatchArgs;
    let store = crate::test_support::store();
    start_seed(&store, "en-us-v1");
    purge_ledger(&store);
    let found = store
        .list_purge_tombstone_matches(&args::<TombstoneMatchArgs>(json!({
            "sourceId": "default",
            "slug": "conversations/locale",
            "claims": {
                "facts": [CLAIM_U85, CLAIM_U1680],
                "visibilities": ["private", "private"],
                "entitySlugs": [null, null],
                "sources": ["mcp", "mcp"],
                "validFroms": [null, null]
            }
        })))
        .unwrap();
    assert_eq!(
        found,
        vec![
            json!({ "ord": 1, "is_purged": true, "is_superseded": false }),
            json!({ "ord": 2, "is_purged": false, "is_superseded": false })
        ]
    );
}

#[test]
fn locale_reader_purge_insert_guard_uses_only_the_seed_fold() {
    let store = crate::test_support::store();
    start_seed(&store, "en-us-v1");
    purge_ledger(&store);
    let result = store.insert_facts(&args::<InsertFactsArgs>(json!({
        "sourceId": "default",
        "rows": [{"fact": CLAIM_U85, "visibility": "private", "source": "mcp"}]
    })));
    assert!(
        result.is_err(),
        "a seeded purged claim must not be saved again"
    );
    fact(&store, CLAIM_U1680, "mcp", None);
}

#[test]
fn locale_reader_withdrawal_checks_keep_cross_fold_claims_separate() {
    use crate::trust::withdrawals::WithdrawalClaim;
    let store = crate::test_support::store();
    start_seed(&store, "en-us-v1");
    page(&store, "chats/locale-pair", json!({}));
    let ids: Vec<_> = [CLAIM_U85, CLAIM_U1680]
        .into_iter()
        .map(|claim| {
            fact(
                &store,
                claim,
                "cli:extract-conversation-facts:v1",
                Some("chats/locale-pair"),
            )
        })
        .collect();
    ledger(&store, EN_US_CURRENT_U85, "*");
    for ((claim, id), expected) in [CLAIM_U85, CLAIM_U1680]
        .into_iter()
        .zip(ids)
        .zip([true, false])
    {
        assert_eq!(
            store
                .is_fact_withdrawn("default", Some("private"), claim, None, None)
                .unwrap(),
            expected
        );
        assert_eq!(
            store
                .has_covering_fact_withdrawal("default", "private", "unrelated", claim, "*")
                .unwrap(),
            expected
        );
        let dates = store
            .list_fact_withdrawal_dates(
                "default",
                &[WithdrawalClaim {
                    row_num: 1,
                    claim: claim.into(),
                    visibility: "private".into(),
                }],
                Some("*"),
            )
            .unwrap();
        assert_eq!(!dates.is_empty(), expected);
        let anchor = store
            .read_withdrawal_anchor(&args(json!({"factId":id,"sourceId":"default"})))
            .unwrap()
            .unwrap();
        assert_eq!(anchor["withdrawn"], expected);
        let replacement = store
            .read_replacement_target(&args::<ReplacementTargetArgs>(json!({
                "targetId":id,"sourceId":"default"
            })))
            .unwrap()
            .unwrap();
        assert_eq!(replacement["withdrawn"], expected);
        let refusal = store
            .read_fact_withdrawn_row(&args(json!({
                "fact":claim,"visibility":"private","sourceId":"default"
            })))
            .unwrap();
        assert_eq!(refusal.is_some(), expected);
        expire(&store, id);
        let member = store.read_member_page_withdrawal(&args::<MemberWithdrawalArgs>(json!({
            "sourceId":"default","visibility":"private","fact":claim,
            "page":"chats/locale-pair","owner":true,"policy":{"honorAliases":true,"entityPrivacy":true,"ownerOnly":"fn"}
        }))).unwrap();
        assert_eq!(member.is_some(), expected);
        let claim_row = store
            .read_claim_withdrawal(&args::<ClaimWithdrawalArgs>(json!({
                "sourceId":"default","visibility":"private","fact":claim
            })))
            .unwrap();
        assert_eq!(!claim_row["row"].is_null(), expected);
        let read = store.read().unwrap();
        assert_eq!(
            !crate::trust::withdrawals::withdrawals_of(&*read, "default", "private", claim)
                .unwrap()
                .is_empty(),
            expected
        );
    }
    let classified = store
        .list_extractor_facts_for_classification(&args::<ExtractorClassificationQuery>(json!({
            "sourceIds":["default"],"slug":"chats/locale-pair"
        })))
        .unwrap();
    for row in classified {
        assert_eq!(row["withdrawn"], row["fact"] == CLAIM_U85);
    }
}

#[test]
fn locale_reader_backing_and_discovery_keep_cross_fold_claims_separate() {
    let store = crate::test_support::store();
    start_seed(&store, "en-us-v1");
    page(&store, "notes/seed-match", json!({}));
    page(&store, "notes/cross-fold", json!({}));
    let matching = fact(&store, CLAIM_U85, "mcp:put_page", Some("notes/seed-match"));
    let distinct = fact(
        &store,
        CLAIM_U1680,
        "mcp:put_page",
        Some("notes/cross-fold"),
    );
    expire(&store, matching);
    expire(&store, distinct);
    ledger(&store, EN_US_CURRENT_U85, "*");
    for (claim, expected) in [(CLAIM_U85, true), (CLAIM_U1680, false)] {
        let backing = store
            .read_fact_withdrawn_backing(&args(json!({
                "sourceId":"default","visibility":"private","fact":claim,
                "remoteFloor":remote_floor()
            })))
            .unwrap();
        assert_eq!(backing["visible"], expected);
        assert_eq!(backing["hidden"], false);
    }
    let pages = store
        .read_withdrawal_discovery(&args::<DiscoveryRead>(json!({
            "kind":"provenance_pages","sourceId":"default",
            "keys":[{"visibility":"private","fact_hash":EN_US_CURRENT_U85,
                "subject":"*","norm":null,"patterns":[]}]
        })))
        .unwrap();
    assert_eq!(pages.len(), 1);
    let read = store.read().unwrap();
    let expected = crate::pages::read_page(&*read, "default", "notes/seed-match")
        .unwrap()
        .unwrap();
    assert_eq!(pages, vec![json!({ "id": expected.id })]);
}

#[test]
fn locale_reader_anchor_checks_the_seed_fold() {
    let store = crate::test_support::store();
    start_seed(&store, "en-us-v1");
    let id = fact(&store, CLAIM_U85, "chat", None);
    ledger(&store, EN_US_CURRENT_U85, "*");
    assert_eq!(
        store
            .read_withdrawal_anchor(&args(json!({"sourceId":"default","factId":id})))
            .unwrap()
            .unwrap()["withdrawn"],
        true
    );
}

#[test]
fn locale_reader_covering_checks_the_seed_fold() {
    let store = crate::test_support::store();
    start_seed(&store, "en-us-v1");
    ledger(&store, EN_US_CURRENT_U85, "*");
    assert!(
        store
            .has_covering_fact_withdrawal("default", "private", "unrelated", CLAIM_U85, "*")
            .unwrap()
    );
}

#[test]
fn locale_reader_is_withdrawn_checks_the_seed_fold() {
    let store = crate::test_support::store();
    start_seed(&store, "en-us-v1");
    ledger(&store, EN_US_CURRENT_U85, "*");
    assert!(
        store
            .is_fact_withdrawn("default", Some("private"), CLAIM_U85, None, None)
            .unwrap()
    );
}

#[test]
fn locale_reader_dates_check_the_seed_fold() {
    use crate::trust::withdrawals::WithdrawalClaim;
    let store = crate::test_support::store();
    start_seed(&store, "en-us-v1");
    ledger(&store, EN_US_CURRENT_U85, "*");
    assert_eq!(
        store
            .list_fact_withdrawal_dates(
                "default",
                &[WithdrawalClaim {
                    row_num: 1,
                    claim: CLAIM_U85.into(),
                    visibility: "private".into()
                }],
                Some("*")
            )
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn locale_reader_withdrawals_of_never_unions_another_fold() {
    let store = crate::test_support::store();
    start_seed(&store, "en-us-v1");
    ledger(&store, EN_US_CURRENT_ASCII, "*");
    assert!(
        crate::trust::withdrawals::withdrawals_of(
            &*store.read().unwrap(),
            "default",
            "private",
            CLAIM_U85
        )
        .unwrap()
        .is_empty()
    );
    let id = fact(&store, CLAIM_U85, "chat", None);
    assert!(
        super::read_fact(&*store.read().unwrap(), id)
            .unwrap()
            .unwrap()
            .expired_at_us
            .is_none()
    );
}

#[test]
fn locale_reader_refusal_row_checks_the_seed_fold() {
    let store = crate::test_support::store();
    start_seed(&store, "en-us-v1");
    ledger(&store, EN_US_CURRENT_U85, "*");
    assert!(
        store
            .read_fact_withdrawn_row(&args(json!({
                "sourceId":"default","visibility":"private","fact":CLAIM_U85
            })))
            .unwrap()
            .is_some()
    );
}

#[test]
fn locale_reader_claim_ledger_checks_the_seed_fold() {
    let store = crate::test_support::store();
    start_seed(&store, "en-us-v1");
    ledger(&store, EN_US_CURRENT_U85, "*");
    let row = store
        .read_claim_withdrawal(&args::<ClaimWithdrawalArgs>(json!({
            "sourceId":"default","visibility":"private","fact":CLAIM_U85
        })))
        .unwrap();
    assert!(!row["row"].is_null());
}

// ---- Fix round A1: one test per withdrawal MUST that reached a native fold on an en-US seed. ----

const CLAIM_CIRCLED: &str = "\u{24b6}lpha Beta.";

fn sha(text: &str) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(text.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn page_text(store: &Store, slug: &str, truth: &str, frontmatter: Value) {
    let input: PageInput = args(json!({
        "type": "note",
        "title": slug,
        "compiled_truth": truth,
        "frontmatter": frontmatter,
    }));
    store
        .put_page(slug, &input, &args::<PutPageOptions>(json!({})))
        .unwrap();
}

/// MUST 1: the purge target and its ledger row carry the seed's hash, so the purged claim stays purged.
#[test]
fn locale_must_purge_target_hash_blocks_the_purged_claim() {
    let store = crate::test_support::store();
    start_seed(&store, "en-us-v1");
    let id = fact(&store, CLAIM_CIRCLED, "mcp:put_page", None);
    let target = store
        .load_purge_target(&args(json!({ "id": id, "sourceId": "default" })))
        .unwrap();
    let hash = target["fact_hash"].as_str().unwrap().to_owned();
    assert_eq!(hash, sha("\u{24d0}lpha beta"));
    store
        .insert_fact_purge(&args(json!({
            "sourceId": "default",
            "visibility": "private",
            "subject": "*",
            "factHash": hash,
        })))
        .unwrap();
    assert!(
        store
            .is_fact_purged("default", "private", CLAIM_CIRCLED, None)
            .unwrap()
    );
}

/// MUST 3: SQL matches the ledger against each fact's own hashes. Only the hidden "Example." carries the ledger's v1
/// hash, so the readable "Example" neither discloses the withdrawal nor counts as visible backing.
#[test]
fn locale_must_withdrawn_row_follows_each_facts_own_hashes() {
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
        "Example.",
        "mcp:put_page",
        Some("notes/private-backing"),
    );
    let readable = fact(
        &store,
        "Example",
        "mcp:put_page",
        Some("notes/public-backing"),
    );
    expire(&store, hidden);
    expire(&store, readable);
    ledger(&store, &sha("example."), "*");

    let q = args(json!({
        "sourceId": "default",
        "visibility": "private",
        "fact": "Example.",
        "remoteFloor": remote_floor(),
    }));
    assert_eq!(store.read_fact_withdrawn_row(&q).unwrap(), None);
    let backing = args(json!({
        "sourceId": "default",
        "visibility": "private",
        "fact": "Example.",
        "entitySlug": null,
        "ownedPage": null,
        "remoteFloor": remote_floor(),
    }));
    assert_eq!(
        store.read_fact_withdrawn_backing(&backing).unwrap()["visible"],
        json!(false)
    );
}

/// MUST 6: fence and chunk discovery lower text with the seed's fold, so the en-US key finds the circled claim.
#[test]
fn locale_must_fence_and_chunk_discovery_use_the_seed_fold() {
    let store = crate::test_support::store();
    start_seed(&store, "en-us-v1");
    let truth = format!("<!-- gbrain:facts:begin -->\n{CLAIM_CIRCLED}\n<!-- gbrain:facts:end -->");
    page_text(&store, "notes/fence", &truth, json!({}));
    let key = json!({
        "visibility": "private",
        "fact_hash": sha("\u{24d0}lpha beta"),
        "subject": "*",
        "norm": "\u{24d0}lpha beta",
        "patterns": ["%\u{24d0}lpha beta%"],
    });
    let pages = store
        .read_withdrawal_discovery(&args::<DiscoveryRead>(json!({
            "kind": "inline_fence_pages",
            "sourceId": "default",
            "keys": [key],
            "after": 0,
            "limit": 10,
            "subjects": null,
        })))
        .unwrap();
    assert_eq!(pages.len(), 1);

    store
        .upsert_chunks(
            "notes/fence",
            &[args(
                json!({ "chunk_index": 0, "chunk_text": CLAIM_CIRCLED }),
            )],
            &args(json!({})),
        )
        .unwrap();
    let chunks = store
        .list_withdrawal_chunks(&args(json!({
            "sourceId": "default",
            "keys": [{ "subject": "*", "patterns": ["%\u{24d0}lpha beta%"] }],
            "after": 0,
            "limit": 10,
        })))
        .unwrap();
    assert_eq!(chunks.len(), 1);
}

/// MUST 7: the claim read returns the seed's hash, and a claim with text is covered only by its own hashes.
#[test]
fn locale_must_claim_read_and_cover_use_the_seed_hash() {
    let store = crate::test_support::store();
    start_seed(&store, "en-us-v1");
    assert_eq!(sha("alpha beta"), EN_US_CURRENT_ASCII);
    let id = fact(&store, CLAIM_U85, "mcp:put_page", None);
    let row = store
        .read_fact_withdrawal_claim(&args(json!({
            "id": id,
            "sourceId": "default",
            "worldOnly": false,
            "memberPage": null,
            "remoteFloor": null,
        })))
        .unwrap()
        .unwrap();
    assert_eq!(row["fact_hash"], json!(EN_US_CURRENT_U85));
    ledger(&store, EN_US_CURRENT_ASCII, "*");
    assert!(
        !store
            .has_covering_fact_withdrawal("default", "private", EN_US_CURRENT_ASCII, CLAIM_U85, "*")
            .unwrap()
    );
}

/// MUST 8: withdrawal expiry and the slug list compare the seed's hash, not the native one.
#[test]
fn locale_must_expiry_and_slug_list_use_the_seed_hash() {
    let store = crate::test_support::store();
    start_seed(&store, "en-us-v1");
    page(&store, "notes/p1680", json!({}));
    let space = fact(&store, CLAIM_U1680, "mcp:put_page", Some("notes/p1680"));
    let _distinct = fact(&store, CLAIM_U85, "mcp:put_page", None);
    let circled = fact(&store, CLAIM_CIRCLED, "mcp:put_page", None);

    let slugs = store
        .list_withdrawal_slugs(&args(json!({
            "sourceId": "default",
            "visibility": "private",
            "factHash": sha("alpha beta"),
            "subject": "*",
        })))
        .unwrap();
    assert_eq!(slugs, vec![json!({ "slug": "notes/p1680" })]);

    let expire_claim = |claim: &str| {
        store
            .expire_facts_by_withdrawal(&args(json!({
                "sourceId": "default",
                "visibility": "private",
                "fact": claim,
                "subject": "*",
            })))
            .unwrap()
    };
    assert_eq!(expire_claim("Alpha Beta."), vec![json!({ "id": space })]);
    assert_eq!(
        expire_claim("\u{24d0}lpha beta"),
        vec![json!({ "id": circled })]
    );
}

/// Review fix: the derivation purge prefilter lowers stored text in the seed's fold, the same fold the claim forms use,
/// so an en-US purge of a claim with a circled capital still reaches the derivation that holds it.
#[test]
fn locale_must_derivation_prefilter_uses_the_seed_fold() {
    let store = crate::test_support::store();
    start_seed(&store, "en-us-v1");
    let forms = store
        .list_derivation_claim_forms(&args(json!({ "claims": [CLAIM_CIRCLED] })))
        .unwrap();
    assert_eq!(forms, vec!["\u{24d0}lpha beta".to_owned()]);
    let patterns: Vec<String> = forms
        .iter()
        .map(|f| format!("%{}%", f.split(' ').collect::<Vec<_>>().join("%")))
        .collect();
    let matcher =
        crate::trust::fingerprint::WithdrawalMatcher::load(&*store.read().unwrap()).unwrap();
    assert!(crate::page_body::purge_probe::has_words(
        &matcher,
        "Today \u{24b6}lpha Beta. was said",
        &patterns
    ));
}
