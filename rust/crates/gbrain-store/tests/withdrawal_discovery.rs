//! The reads withdrawal discovery makes (`facts/withdrawal_discovery.rs`): a read's shape, the claim keys and the
//! pages of the facts that carry a claim, candidate matches by either fingerprint, the inline fence shortlist with
//! escaped LIKE tokens, and the page reads by id (sample slugs in byte order, never another source's page).

mod memory_env;

use gbrain_store::facts::InsertFactsArgs;
use gbrain_store::facts::withdrawal_discovery::DiscoveryRead;
use gbrain_store::page_body::{
    BodyFlipInput, BodyStagingInput, ManifestRow, SegmentTextInput, SegmentedPageMeta,
};
use memory_env::{Brain, brain};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

fn args<T: serde::de::DeserializeOwned>(v: Value) -> T {
    serde_json::from_value(v).unwrap()
}

fn sha(text: &str) -> String {
    Sha256::digest(text.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn page(b: &Brain, slug: &str, compiled_truth: &str) -> i64 {
    let input: gbrain_store::pages::PageInput = args(json!({
        "type": "note", "title": slug, "compiled_truth": compiled_truth, "frontmatter": {} }));
    let out = b.put_page(slug, &input, &args(json!({}))).unwrap();
    out["id"].as_i64().unwrap()
}

fn read(b: &Brain, q: Value) -> Vec<Value> {
    b.read_withdrawal_discovery(&args::<DiscoveryRead>(q))
        .unwrap()
}

fn fence(claim: &str) -> String {
    format!(
        "<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | {claim} | fact | 1.0 | world | medium |  |  |  |  |\n<!--- gbrain:facts:end -->\n"
    )
}

#[test]
fn a_read_with_an_unknown_kind_or_field_is_refused() {
    let bad_kind = serde_json::from_value::<DiscoveryRead>(
        json!({ "kind": "every_page", "sourceId": "default" }),
    );
    assert!(bad_kind.is_err());
    let bad_field = serde_json::from_value::<DiscoveryRead>(
        json!({ "kind": "target_pages", "sourceId": "default", "ids": [], "limit": 3 }),
    );
    assert!(bad_field.is_err());
}

#[test]
fn claim_keys_normalize_a_claim_or_take_a_source_fact_by_either_fingerprint() {
    let b = brain("wd-keys");
    b.insert_facts(&args::<InsertFactsArgs>(json!({
        "rows": [{ "fact": "Alice keeps bees!", "entity_slug": "people/e-example", "source_markdown_slug": null,
            "row_num": 1, "kind": "fact", "visibility": "world", "source": "fence" }],
        "sourceId": "default",
    })))
    .unwrap();
    let keys = read(
        &b,
        json!({ "kind": "claim_keys", "sourceId": "default", "claims": [
            { "visibility": "world", "fact_hash": "x", "subject": "*", "claim": " Alice,  KEEPS bees. " },
            { "visibility": "world", "fact_hash": sha("alice keeps bees"), "subject": null, "claim": null },
            { "visibility": "world", "fact_hash": sha("alice keeps bees!"), "subject": "people/e-example", "claim": null },
            { "visibility": "private", "fact_hash": sha("alice keeps bees"), "subject": "*", "claim": null },
        ] }),
    );
    let norms: Vec<(Value, Value)> = keys
        .iter()
        .map(|k| (k["subject"].clone(), k["norm"].clone()))
        .collect();
    assert_eq!(
        norms,
        vec![
            (json!("*"), json!("alice keeps bees")),
            (json!("*"), json!("alice keeps bees")),
            (json!("people/e-example"), json!("alice keeps bees")),
            (json!("*"), Value::Null),
        ]
    );
    let pages = read(
        &b,
        json!({ "kind": "provenance_pages", "sourceId": "default", "keys": [
            { "visibility": "world", "fact_hash": "x", "subject": "*", "norm": "alice keeps bees", "patterns": [] }] }),
    );
    assert!(pages.is_empty(), "the entity page was never written");
    let id = page(&b, "people/e-example", "x");
    let pages = read(
        &b,
        json!({ "kind": "provenance_pages", "sourceId": "default", "keys": [
            { "visibility": "world", "fact_hash": "x", "subject": "*", "norm": "alice keeps bees", "patterns": [] }] }),
    );
    assert_eq!(pages, vec![json!({ "id": id })]);
}

#[test]
fn claim_matches_take_either_fingerprint_visibility_and_subject() {
    let b = brain("wd-matches");
    let key =
        json!({ "visibility": "world", "fact_hash": sha("alice keeps bees"), "subject": "*" });
    let out = read(
        &b,
        json!({ "kind": "claim_matches", "keys": [key], "incoming": [
            { "id": 3, "slug": "a", "claim": "ALICE keeps bees", "visibility": null, "ambiguous": true },
            { "id": 1, "slug": "a", "claim": "alice keeps bees!", "visibility": "world", "ambiguous": false },
            { "id": 2, "slug": "b", "claim": "alice keeps bees", "visibility": "private", "ambiguous": false },
            { "id": 1, "slug": "a", "claim": "Alice keeps bees", "visibility": "world", "ambiguous": false },
        ] }),
    );
    assert_eq!(
        out,
        vec![
            json!({ "id": 1, "ambiguous": false }),
            json!({ "id": 3, "ambiguous": true })
        ]
    );
}

#[test]
fn inline_fence_pages_shortlist_by_escaped_tokens_after_a_cursor() {
    let b = brain("wd-inline");
    let literal = page(&b, "notes/literal", &fence("50% of C_plus"));
    let near = page(&b, "notes/near", &fence("50 of C plus"));
    page(&b, "notes/plain", "50% of C_plus");
    let key = |patterns: Value| json!({ "visibility": "world", "fact_hash": "x", "subject": "*", "patterns": patterns });
    let slugs = |patterns: Value, after: i64| -> Vec<Value> {
        read(
            &b,
            json!({ "kind": "inline_fence_pages", "sourceId": "default", "keys": [key(patterns)],
            "after": after, "limit": 10, "subjects": null }),
        )
        .into_iter()
        .map(|r| r["slug"].clone())
        .collect()
    };
    assert_eq!(
        slugs(json!(["%50\\%%", "%c\\_plus%"]), 0),
        vec![json!("notes/literal")]
    );
    assert_eq!(
        slugs(json!([]), 0),
        vec![json!("notes/literal"), json!("notes/near")]
    );
    assert_eq!(slugs(json!([]), literal), vec![json!("notes/near")]);
    assert_eq!(slugs(json!([]), near), Vec::<Value>::new());
}

#[test]
fn page_reads_by_id_keep_to_the_source_and_sample_in_byte_order() {
    let b = brain("wd-pages");
    // Byte order puts `_` (0x5f) before `b`; a linguistic collation that skips punctuation would not.
    let lower = page(&b, "notes/ab", "x");
    let upper = page(&b, "notes/a_z", "x");
    let out = read(
        &b,
        json!({ "kind": "sample_slugs", "sourceId": "default", "ids": [lower, upper, 999] }),
    );
    assert_eq!(
        out,
        vec![
            json!({ "slug": "notes/a_z" }),
            json!({ "slug": "notes/ab" })
        ]
    );
    let out = read(
        &b,
        json!({ "kind": "target_pages", "sourceId": "other", "ids": [lower, upper] }),
    );
    assert!(out.is_empty());
    let out = read(
        &b,
        json!({ "kind": "target_pages", "sourceId": "default", "ids": [lower] }),
    );
    assert_eq!(out.len(), 1);
    assert_eq!(out[0]["slug"], json!("notes/ab"));
    assert_eq!(out[0]["page_id"], json!(lower));
    assert!(out[0]["revision"].is_string());
}

#[test]
fn a_seeded_en_us_hash_with_no_claim_text_keeps_an_open_key_and_finds_its_page() {
    // The en_US current fingerprint of "Alpha\u{85}Beta." (U+0085 kept), as a shadow seed copies it.
    const HASH: &str = "aa0ba198c62bb24a1ec70caff7f8a53d7e423117ac7cb452e1d5e77251bba9ec";
    let b = brain("wd-en-us");
    let id = page(&b, "notes/en-us", "x");
    b.insert_facts(&args::<InsertFactsArgs>(json!({
        "rows": [{ "fact": "Alpha\u{85}Beta.", "entity_slug": null, "source_markdown_slug": "notes/en-us",
            "row_num": 1, "kind": "fact", "visibility": "world", "source": "fence" }],
        "sourceId": "default",
    })))
    .unwrap();
    let keys = read(
        &b,
        json!({ "kind": "claim_keys", "sourceId": "default", "claims": [
            { "visibility": "world", "fact_hash": HASH, "subject": null, "claim": null }] }),
    );
    // No store fingerprint of a fact gives the hash, so the key keeps no text and the shortlist stays open.
    assert_eq!(keys.len(), 1);
    assert!(keys[0]["norm"].is_null(), "{keys:?}");
    let pages = read(
        &b,
        json!({ "kind": "provenance_pages", "sourceId": "default", "keys": [
            { "visibility": "world", "fact_hash": HASH, "subject": "*", "norm": null, "patterns": [] }] }),
    );
    assert_eq!(pages, vec![json!({ "id": id })]);
}

#[test]
fn provenance_pages_find_every_fact_the_locale_folds_to_the_key() {
    // On an en_US primary "Alpha\u{1680}Beta." and "Alpha Beta." are one claim.
    let b = brain("wd-en-us-fold");
    let plain = page(&b, "notes/plain", "x");
    let ogham = page(&b, "notes/ogham", "x");
    b.insert_facts(&args::<InsertFactsArgs>(json!({
        "rows": [
            { "fact": "Alpha Beta.", "entity_slug": null, "source_markdown_slug": "notes/plain",
                "row_num": 1, "kind": "fact", "visibility": "world", "source": "fence" },
            { "fact": "Alpha\u{1680}Beta.", "entity_slug": null, "source_markdown_slug": "notes/ogham",
                "row_num": 2, "kind": "fact", "visibility": "world", "source": "fence" }],
        "sourceId": "default",
    })))
    .unwrap();
    let keys = read(
        &b,
        json!({ "kind": "claim_keys", "sourceId": "default", "claims": [
            { "visibility": "world", "fact_hash": sha("alpha beta"), "subject": null, "claim": null }] }),
    );
    assert_eq!(keys[0]["norm"], json!("alpha beta"));
    let pages = read(
        &b,
        json!({ "kind": "provenance_pages", "sourceId": "default", "keys": [
            { "visibility": "world", "fact_hash": sha("alpha beta"), "subject": "*", "norm": "alpha beta",
                "patterns": [] }] }),
    );
    let mut want = vec![json!({ "id": plain }), json!({ "id": ogham })];
    want.sort_by_key(|v| v["id"].as_i64());
    assert_eq!(pages, want);
}

/// The LIKE patterns `discoverWithdrawalTargets` derives from a key's normalized text.
fn patterns(norm: &Value) -> Value {
    let tokens: Vec<String> = norm
        .as_str()
        .unwrap_or("")
        .split(' ')
        .filter(|t| !t.is_empty())
        .map(|t| {
            let escaped: String = t
                .chars()
                .flat_map(|c| match c {
                    '\\' | '%' | '_' => vec!['\\', c],
                    _ => vec![c],
                })
                .collect();
            format!("%{escaped}%")
        })
        .collect();
    json!(tokens)
}

/// A published segmented page of one segment whose one facts slot holds all of `text`.
fn segmented(b: &Brain, slug: &str, text: &str) {
    let staging_id = "00000001-1111-4111-8111-111111111111";
    let meta: SegmentedPageMeta = args(json!({ "type": "note", "title": slug }));
    let id = b
        .create_segmented_page_shell(slug, &meta, &args(json!({ "sourceId": "default" })))
        .unwrap()["id"]
        .as_i64()
        .unwrap();
    let staging: BodyStagingInput = args(json!({
        "id": staging_id, "kind": "put", "principalKind": "local", "principalId": "cli",
        "clientRequestId": "00000001-4444-4444-8444-444444444444", "sourceId": "default",
        "sourceIncarnation": "33333333-3333-4333-8333-333333333333", "slug": slug,
        "pageId": id, "mode": "replace", "baseRevision": null, "baseGeneration": 0,
        "declaredBytes": text.len(), "declaredSha256": null, "reservedBytes": text.len(),
        "idleExpiresAt": "2099-01-01T00:00:00.000Z", "hardExpiresAt": "2099-01-02T00:00:00.000Z",
    }));
    b.open_body_staging(&staging).unwrap();
    let hex: String = text.bytes().map(|b| format!("{b:02x}")).collect();
    let lines = text.lines().count();
    let staged: Vec<SegmentTextInput> = vec![args(
        json!({ "sha256": sha(text), "body": hex, "lineCount": lines }),
    )];
    b.stage_segment_texts(
        "default",
        &staged,
        &args(json!({ "stagingId": staging_id })),
    )
    .unwrap();
    let rows: Vec<ManifestRow> = vec![args(json!({
        "pageId": id, "occurrenceId": 1, "genFrom": 1, "seq": 0, "region": "truth",
        "sourceId": "default", "sha256": sha(text), "byteStart": 0, "byteLen": text.len(),
        "lineStart": 0, "lineCount": lines, "cutKind": "heading", "entryState": {"depth": 0},
        "protectedRegions": [], "factsSlots": [{ "start": 0, "end": text.len() }],
        "staticProjBytes": text.len(), "staticProjLines": lines, "outline": [], "dateMin": null,
        "dateMax": null, "hashState": sha("state"), "stagingId": staging_id,
    }))];
    b.stage_manifest_rows(&rows).unwrap();
    let flip: BodyFlipInput = args(json!({
        "pageId": id, "expectedGeneration": 0, "newGeneration": 1, "stagingId": staging_id,
        "closeOccurrences": [], "retireChunkOccurrences": [], "retireMaxRows": 1000,
        "body": {
            "content_hash": "hash-1", "body_bytes": text.len(), "truth_bytes": text.len(),
            "body_lines": lines, "segment_count": 1, "segmenter_version": 1, "truth_lead": "lead",
            "timeline_lead": "", "body_flags": {},
        },
        "meta": {"type": "note", "title": slug},
    }));
    b.flip_body_generation(&flip).unwrap();
}

#[test]
fn a_fence_the_locale_folds_to_a_resolved_key_stays_on_the_shortlist() {
    // glibc en_US lowers U+24B6 (circled A) to U+24D0; this store's fold keeps it, so "\u{24B6}lpha Beta." matches
    // the key only through its en_US fingerprint.
    let claim = "\u{24B6}lpha Beta.";
    let b = brain("wd-en-us-shortlist");
    let inline = page(&b, "notes/inline", &fence(claim));
    segmented(&b, "notes/segmented", &fence(claim));
    let keys = read(
        &b,
        json!({ "kind": "claim_keys", "sourceId": "default", "claims": [
            { "visibility": "world", "fact_hash": sha("\u{24D0}lpha beta"), "subject": null,
                "claim": "\u{24D0}lpha Beta." }] }),
    );
    assert_eq!(keys[0]["norm"], json!("\u{24D0}lpha beta"));
    let key = json!({ "visibility": "world", "fact_hash": sha("\u{24D0}lpha beta"), "subject": "*",
        "norm": keys[0]["norm"], "patterns": patterns(&keys[0]["norm"]) });
    let matched = read(
        &b,
        json!({ "kind": "claim_matches", "keys": [key], "incoming": [
            { "id": inline, "slug": "notes/inline", "claim": claim, "visibility": "world", "ambiguous": false }] }),
    );
    assert_eq!(matched, vec![json!({ "id": inline, "ambiguous": false })]);
    let pages: Vec<Value> = read(
        &b,
        json!({ "kind": "inline_fence_pages", "sourceId": "default", "keys": [key], "after": 0, "limit": 10,
            "subjects": null }),
    )
    .into_iter()
    .map(|r| r["slug"].clone())
    .collect();
    assert_eq!(pages, vec![json!("notes/inline")]);
    let rows: Vec<Value> = read(
        &b,
        json!({ "kind": "segment_fence_rows", "sourceId": "default", "keys": [key], "after": [0, 0],
            "limit": 10, "subjects": null }),
    )
    .into_iter()
    .map(|r| r["slug"].clone())
    .collect();
    assert_eq!(rows, vec![json!("notes/segmented")]);
}

#[test]
fn a_claim_only_the_locale_hashes_to_the_key_keeps_an_open_key() {
    // On an en_US primary "Alpha\u{1680}Beta." hashes as "alpha beta"; this store's fold keeps U+1680 inside one
    // token, so a key normalized from the claim would shortlist "%alpha\u{1680}beta%" and miss "Alpha Beta.".
    let b = brain("wd-en-us-claim");
    page(&b, "notes/plain", &fence("Alpha Beta."));
    let keys = read(
        &b,
        json!({ "kind": "claim_keys", "sourceId": "default", "claims": [
            { "visibility": "world", "fact_hash": sha("alpha beta"), "subject": null,
                "claim": "Alpha\u{1680}Beta." }] }),
    );
    assert!(keys[0]["norm"].is_null(), "{keys:?}");
    let key = json!({ "visibility": "world", "fact_hash": sha("alpha beta"), "subject": "*",
        "norm": keys[0]["norm"], "patterns": patterns(&keys[0]["norm"]) });
    let pages: Vec<Value> = read(
        &b,
        json!({ "kind": "inline_fence_pages", "sourceId": "default", "keys": [key], "after": 0, "limit": 10,
            "subjects": null }),
    )
    .into_iter()
    .map(|r| r["slug"].clone())
    .collect();
    assert_eq!(pages, vec![json!("notes/plain")]);
}
