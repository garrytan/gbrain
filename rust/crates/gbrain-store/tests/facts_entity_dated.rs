//! `listEntityDatedFacts` and `listMentionedEntityDatedFacts` (`facts/entity_dated.rs`): the dated facts of one entity's keys, and
//! of the facts that mention it, in the active branch and the ended branch.

mod memory_env;

use gbrain_store::facts::entity_dated::{EntityDatedArgs, MentionedDatedArgs};
use gbrain_store::facts::{ExpireFactArgs, InsertFactsArgs};
use memory_env::{Brain, brain};
use serde_json::{Value, json};

const CONVERSATION: &str = "cli:extract-conversation-facts:chat";

fn args<T: serde::de::DeserializeOwned>(v: Value) -> T {
    serde_json::from_value(v).unwrap()
}

fn page(b: &Brain, slug: &str) {
    let input: gbrain_store::pages::PageInput =
        args(json!({ "type": "note", "title": slug, "compiled_truth": "x", "frontmatter": {} }));
    b.put_page(slug, &input, &args(json!({}))).unwrap();
}

/// Fence-style rows of `alice` (each carries `source_markdown_slug`), named by fact text; the ids come back in order.
fn insert(b: &Brain, rows: Vec<Value>) -> Vec<f64> {
    let rows: Vec<Value> = rows
        .into_iter()
        .enumerate()
        .map(|(i, r)| {
            let mut row = json!({ "entity_slug": "alice", "kind": "fact", "visibility": "world", "source": "fence",
                "row_num": i + 1, "source_markdown_slug": "notes/open" });
            for (k, v) in r.as_object().unwrap() {
                row[k] = v.clone();
            }
            row
        })
        .collect();
    let out = b
        .insert_facts(&args::<InsertFactsArgs>(
            json!({ "rows": rows, "sourceId": "default" }),
        ))
        .unwrap();
    out["ids"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i.as_f64().unwrap())
        .collect()
}

fn query(extra: Value) -> EntityDatedArgs {
    let mut q = json!({ "pool": { "sourceIds": ["default"] }, "sourceId": "default", "slugs": ["alice"], "limit": 50 });
    for (k, v) in extra.as_object().unwrap() {
        q[k] = v.clone();
    }
    args(q)
}

fn read(b: &Brain, extra: Value) -> Value {
    b.list_entity_dated_facts(&query(extra)).unwrap()
}

fn names(branch: &Value) -> Vec<&str> {
    branch
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["fact"].as_str().unwrap())
        .collect()
}

#[test]
fn each_branch_reads_the_newest_rows_it_admits_and_leaves_out_what_the_sql_leaves_out() {
    let b = brain("facts-entity-dated-branches");
    page(&b, "notes/open");
    let ids = insert(
        &b,
        vec![
            json!({ "fact": "live-old", "valid_from": "2020-01-01T00:00:00.000Z" }),
            json!({ "fact": "live-new", "valid_from": "2022-01-01T00:00:00.000Z" }),
            json!({ "fact": "other-entity", "valid_from": "2022-02-01T00:00:00.000Z", "entity_slug": "bob" }),
            json!({ "fact": "undated" }),
            json!({ "fact": "ended-by-date", "valid_from": "2018-01-01T00:00:00.000Z", "valid_until": "2019-01-01T00:00:00.000Z" }),
            json!({ "fact": "superseded", "valid_from": "2017-01-01T00:00:00.000Z" }),
            json!({ "fact": "successor", "valid_from": "2017-06-01T00:00:00.000Z" }),
            json!({ "fact": "withdrawn", "valid_from": "2016-01-01T00:00:00.000Z", "valid_until": "2016-12-31T00:00:00.000Z" }),
            json!({ "fact": "page-gone", "valid_from": "2015-01-01T00:00:00.000Z", "valid_until": "2015-12-31T00:00:00.000Z",
                "source_markdown_slug": "notes/missing" }),
            json!({ "fact": "retired-slot", "valid_from": "2014-01-01T00:00:00.000Z", "source": CONVERSATION,
                "dimension": "employer", "value": "retired-slot" }),
            json!({ "fact": "forgotten", "valid_from": "2013-01-01T00:00:00.000Z" }),
        ],
    );
    b.set_fact_superseded_by(&args(
        json!({ "sourceId": "default", "id": ids[5], "supersededBy": ids[6] }),
    ))
    .unwrap();
    b.expire_fact(&args::<ExpireFactArgs>(
        json!({ "id": ids[9], "supersededBy": ids[6] }),
    ))
    .unwrap();
    b.expire_fact(&args::<ExpireFactArgs>(json!({ "id": ids[10] })))
        .unwrap();
    assert!(
        b.insert_fact_withdrawal("default", "world", "withdrawn", "*", None)
            .unwrap()
    );

    let got = read(&b, json!({}));
    // The unexpired rows, newest first; the unknown date and the other entity are out.
    assert_eq!(names(&got["active"]), ["live-new", "live-old", "successor"]);
    // The ended rows: a past valid_until and a superseded row; not the withdrawn one, the one on a page that is gone, the
    // retired conversation slot row, or the row that was forgotten (expired without a successor or an end date).
    assert_eq!(names(&got["ended"]), ["ended-by-date", "superseded"]);
    let row = &got["ended"][1];
    assert_eq!(row["entity_slug"], "alice");
    assert_eq!(row["id"].as_f64(), Some(ids[5]));
    // The slot value rides along (null on an unslotted row).
    assert!(row.as_object().unwrap().contains_key("value"));
    assert_eq!(row["value"], Value::Null);

    // Another source's pool reads none of these.
    let none = read(
        &b,
        json!({ "pool": { "sourceIds": ["other"] }, "sourceId": "other" }),
    );
    assert_eq!(none, json!({ "active": [], "ended": [] }));
    // `limit` cuts each branch to its newest rows.
    let cut = read(&b, json!({ "limit": 1 }));
    assert_eq!(
        (names(&cut["active"]), names(&cut["ended"])),
        (vec!["live-new"], vec!["ended-by-date"])
    );
}

#[test]
fn dimensions_filter_and_windows_rank_the_cut() {
    let b = brain("facts-entity-dated-windows");
    page(&b, "notes/open");
    let slot = |fact: &str, dimension: &str, from: &str| json!({ "fact": fact, "source": CONVERSATION, "dimension": dimension, "value": fact, "valid_from": from });
    insert(
        &b,
        vec![
            slot("role-2020", "role", "2020-06-01T00:00:00.000Z"),
            slot("role-2022", "role", "2022-06-01T00:00:00.000Z"),
            slot("employer-2021", "employer", "2021-06-01T00:00:00.000Z"),
            slot("lead-ops-2019", "lead:ops", "2019-06-01T00:00:00.000Z"),
            json!({ "fact": "unslotted-2023", "valid_from": "2023-06-01T00:00:00.000Z" }),
        ],
    );
    // A dimension, or the text before its first `:`; unslotted rows stay.
    let by_dimension = read(&b, json!({ "dimensions": ["role", "lead"] }));
    assert_eq!(
        names(&by_dimension["active"]),
        ["unslotted-2023", "role-2022", "role-2020", "lead-ops-2019"]
    );

    // The window of 2020: the row inside it leads the cut (tier 2), then the row still open when it starts (tier 1), though newer
    // rows exist; the rows of no window follow, newest first.
    let window = json!([{ "start": "2020-01-01T00:00:00Z", "end": "2021-01-01T00:00:00Z" }]);
    let got = read(&b, json!({ "windows": window, "limit": 3 }));
    assert_eq!(
        names(&got["active"]),
        ["role-2020", "lead-ops-2019", "unslotted-2023"]
    );
    let cut = read(&b, json!({ "windows": window, "limit": 2 }));
    assert_eq!(names(&cut["active"]), ["role-2020", "lead-ops-2019"]);
}

#[test]
fn a_bad_query_is_refused() {
    let b = brain("facts-entity-dated-refusals");
    for (extra, what) in [
        (json!({ "slugs": ["a\u{0}b"] }), "a nul byte in a key"),
        (json!({ "sourceId": "a\u{0}b" }), "a nul byte in the source"),
        (json!({ "limit": -1 }), "a negative limit"),
        (
            json!({ "windows": [{ "start": "not a time", "end": "2021-01-01T00:00:00Z" }] }),
            "a bad window time",
        ),
    ] {
        assert!(
            b.list_entity_dated_facts(&query(extra)).is_err(),
            "{what} must be refused"
        );
    }
}

fn mention_query(extra: Value) -> MentionedDatedArgs {
    let mut q = json!({ "pool": { "sourceIds": ["default"] }, "sourceId": "default", "excludeSlugs": ["project-alpha"],
        "phrases": [{ "text": "Project Alpha", "pattern": "%Project%Alpha%" }], "ftsConfig": "english", "limit": 50 });
    for (k, v) in extra.as_object().unwrap() {
        q[k] = v.clone();
    }
    args(q)
}

fn mentioned(b: &Brain, extra: Value) -> Value {
    b.list_mentioned_entity_dated_facts(&mention_query(extra))
        .unwrap()
}

#[test]
fn the_mention_read_matches_a_phrase_by_its_words_and_gates_the_active_branch_by_full_text() {
    let b = brain("facts-mentioned-dated-branches");
    page(&b, "notes/open");
    let at = |day: &str| format!("{day}T00:00:00.000Z");
    let ids = insert(
        &b,
        vec![
            json!({ "fact": "Alice became the lead on Project Alpha", "valid_from": at("2022-01-01"), "source": CONVERSATION, "dimension": "lead:alpha", "value": "Alice" }),
            json!({ "fact": "the project alpha launch slipped", "entity_slug": "bob", "valid_from": at("2022-06-01") }),
            json!({ "fact": "Project-Alpha budget approved", "entity_slug": null, "valid_from": at("2022-09-01") }),
            json!({ "fact": "Alpha project reordered", "entity_slug": "bob", "valid_from": at("2021-05-01") }),
            json!({ "fact": "Projects of Alphabet grew", "entity_slug": "bob", "valid_from": at("2021-04-01") }),
            json!({ "fact": "Project Alpha own fact", "entity_slug": "project-alpha", "valid_from": at("2023-01-01") }),
            json!({ "fact": "undated Project Alpha mention" }),
            json!({ "fact": "ended Projects of Alphabet", "entity_slug": "bob", "valid_from": at("2019-02-01"), "valid_until": at("2019-12-31") }),
            json!({ "fact": "superseded mention of Project Alpha", "valid_from": at("2019-01-01") }),
            json!({ "fact": "successor mention of Project Alpha", "valid_from": at("2019-06-01") }),
            json!({ "fact": "withdrawn mention of Project Alpha", "valid_from": at("2015-01-01"), "valid_until": at("2015-12-31") }),
            json!({ "fact": "ended Project Alpha on a page that is gone", "valid_from": at("2014-01-01"), "valid_until": at("2014-12-31"), "source_markdown_slug": "notes/missing" }),
        ],
    );
    b.set_fact_superseded_by(&args(
        json!({ "sourceId": "default", "id": ids[8], "supersededBy": ids[9] }),
    ))
    .unwrap();
    assert!(
        b.insert_fact_withdrawal(
            "default",
            "world",
            "withdrawn mention of Project Alpha",
            "*",
            None
        )
        .unwrap()
    );

    let got = mentioned(&b, json!({}));
    // Newest first. The words in order, any case, any separator: not the reordered words, and not another entity's own key.
    assert_eq!(
        names(&got["active"]),
        [
            "Project-Alpha budget approved",
            "the project alpha launch slipped",
            "Alice became the lead on Project Alpha",
            "successor mention of Project Alpha",
        ]
    );
    // The ended branch has no full-text gate: "Projects of Alphabet" matches the words by text alone.
    assert_eq!(
        names(&got["ended"]),
        [
            "ended Projects of Alphabet",
            "superseded mention of Project Alpha"
        ]
    );
    // The slot row's dimension and value ride along, and a row of no entity is read.
    assert_eq!(got["active"][2]["dimension"], "lead:alpha");
    assert_eq!(got["active"][2]["value"], "Alice");
    assert_eq!(got["active"][0]["entity_slug"], Value::Null);
    // No excluded key reads the entity's own fact too.
    let all = mentioned(&b, json!({ "excludeSlugs": [] }));
    assert!(names(&all["active"]).contains(&"Project Alpha own fact"));
    // No phrase matches nothing; a limit cuts each branch.
    let none = mentioned(&b, json!({ "phrases": [] }));
    assert_eq!(none, json!({ "active": [], "ended": [] }));
    let cut = mentioned(&b, json!({ "limit": 1 }));
    assert_eq!(names(&cut["active"]), ["Project-Alpha budget approved"]);
    assert_eq!(cut["ended"].as_array().unwrap().len(), 1);
}

#[test]
fn a_phrase_of_separators_only_matches_no_fact() {
    let b = brain("facts-mentioned-dated-separators");
    page(&b, "notes/open");
    let at = |day: &str| format!("{day}T00:00:00.000Z");
    insert(
        &b,
        vec![
            json!({ "fact": "Alice became the lead on Project Alpha", "entity_slug": "bob", "valid_from": at("2022-01-01") }),
            json!({ "fact": "ended mention of Project Alpha", "entity_slug": "bob", "valid_from": at("2019-01-01"), "valid_until": at("2019-12-31") }),
        ],
    );
    let none = json!({ "active": [], "ended": [] });
    // `--` and `__` have no word: their pattern is `%%`, which every fact matches, so the read must drop them.
    for (text, pattern) in [("--", "%%"), ("__", "%%"), ("- _", "%%")] {
        let got = mentioned(
            &b,
            json!({ "phrases": [{ "text": text, "pattern": pattern }] }),
        );
        assert_eq!(got, none, "the phrase {text:?} matched facts");
    }
    // Beside a real phrase it changes nothing.
    let with_word = mentioned(
        &b,
        json!({ "phrases": [{ "text": "--", "pattern": "%%" }, { "text": "Project Alpha", "pattern": "%Project%Alpha%" }] }),
    );
    assert_eq!(with_word, mentioned(&b, json!({})));
    assert_eq!(
        names(&with_word["active"]),
        ["Alice became the lead on Project Alpha"]
    );
}

#[test]
fn a_phrase_that_stems_to_nothing_passes_the_active_gate_and_a_percent_is_literal() {
    let b = brain("facts-mentioned-dated-stopword");
    page(&b, "notes/open");
    insert(
        &b,
        vec![
            json!({ "fact": "Acme moved 50% of the budget", "entity_slug": "bob", "valid_from": "2020-02-01T00:00:00.000Z" }),
            json!({ "fact": "Acme moved 50 of the budget", "entity_slug": "bob", "valid_from": "2020-03-01T00:00:00.000Z" }),
            json!({ "fact": "the other note", "entity_slug": "bob", "valid_from": "2020-04-01T00:00:00.000Z" }),
        ],
    );
    // `%` in the phrase is escaped by the caller's pattern, so only the row with a literal `50%` matches.
    let percent = mentioned(
        &b,
        json!({ "excludeSlugs": [], "phrases": [{ "text": "50%", "pattern": "%50\\%%" }] }),
    );
    assert_eq!(names(&percent["active"]), ["Acme moved 50% of the budget"]);
    // A stopword stems to an empty query, which the full-text gate lets through; the pattern still has to match.
    let stop = mentioned(
        &b,
        json!({ "excludeSlugs": [], "phrases": [{ "text": "the", "pattern": "%the%" }] }),
    );
    assert_eq!(
        names(&stop["active"]),
        [
            "the other note",
            "Acme moved 50 of the budget",
            "Acme moved 50% of the budget"
        ]
    );
}

#[test]
fn a_bad_mention_query_is_refused() {
    let b = brain("facts-mentioned-dated-refusals");
    for (extra, what) in [
        (
            json!({ "excludeSlugs": ["a\u{0}b"] }),
            "a nul byte in an excluded key",
        ),
        (
            json!({ "phrases": [{ "text": "a\u{0}b", "pattern": "%a%" }] }),
            "a nul byte in a phrase",
        ),
        (json!({ "limit": -1 }), "a negative limit"),
        (
            json!({ "ftsConfig": "klingon" }),
            "an unknown text search configuration",
        ),
        (
            json!({ "windows": [{ "start": "not a time", "end": "2021-01-01T00:00:00Z" }] }),
            "a bad window time",
        ),
    ] {
        assert!(
            b.list_mentioned_entity_dated_facts(&mention_query(extra))
                .is_err(),
            "{what} must be refused"
        );
    }
}

/// Start a seed with its validated fingerprint fold before writing any fixture rows.
fn seeded_brain(name: &str, context: &str) -> Brain {
    let b = brain(name);
    b.configure_seed_fingerprint_context("dated-fingerprint-seed", context)
        .unwrap();
    b.import_relation("dated-fingerprint-seed", "sources", Vec::new())
        .unwrap();
    b
}

/// Import one ledger row copied from the primary. The validated seed context decides which hash names its claim.
fn seeded_withdrawal(b: &Brain, hash: &str) {
    let row: gbrain_store::seed::SeedRow = [
        ("source_id", "default"),
        ("visibility", "world"),
        ("subject", "*"),
        ("fact_hash", hash),
        ("withdrawn_at", "2026-07-01 00:00:00+00"),
    ]
    .iter()
    .map(|(k, v)| ((*k).to_owned(), Some((*v).to_owned())))
    .collect();
    assert_eq!(
        b.import_relation("dated-fingerprint-seed", "fact_withdrawals", vec![row])
            .unwrap()
            .imported,
        1
    );
}

#[test]
fn an_en_us_dated_read_hides_u1680_and_circled_letter_claims_from_its_ledger() {
    let cases = [
        (
            "Alpha\u{1680}Beta",
            "1a989ea86150171c687b0727f218eedbb94c4665a7da9b0add1bf5de607f2bf1",
        ),
        (
            "Ⓐlpha Beta",
            "cd57259eaff5d4e5cfd1628ed5da065f1b98afdfb79ca296b57174dbbe95d0f9",
        ),
    ];
    for (i, (claim, hash)) in cases.into_iter().enumerate() {
        let b = seeded_brain(&format!("dated-en-us-{i}"), "en-us-v1");
        seeded_withdrawal(&b, hash);
        page(&b, "notes/open");
        insert(
            &b,
            vec![
                json!({ "fact": claim, "valid_from": "2016-01-01T00:00:00.000Z", "valid_until": "2016-12-31T00:00:00.000Z" }),
                json!({ "fact": "ended and kept", "valid_from": "2018-01-01T00:00:00.000Z", "valid_until": "2019-01-01T00:00:00.000Z" }),
            ],
        );
        assert_eq!(
            names(&read(&b, json!({}))["ended"]),
            ["ended and kept"],
            "{claim:?}"
        );
    }
}

#[test]
fn an_en_us_mention_read_hides_current_and_legacy_u85_history_hashes() {
    for (i, hash) in [
        "aa0ba198c62bb24a1ec70caff7f8a53d7e423117ac7cb452e1d5e77251bba9ec",
        "1307b1a4c5c4075976f02e9a9e958d15637aef9411454ed9b48008db1507d28d",
    ]
    .into_iter()
    .enumerate()
    {
        let b = seeded_brain(&format!("mentioned-en-us-u85-{i}"), "en-us-v1");
        seeded_withdrawal(&b, hash);
        page(&b, "notes/open");
        insert(
            &b,
            vec![
                json!({ "fact": "Alpha\u{85}Beta.", "valid_from": "2016-01-01T00:00:00.000Z", "valid_until": "2016-12-31T00:00:00.000Z" }),
                json!({ "fact": "Alpha Beta ended and kept", "valid_from": "2018-01-01T00:00:00.000Z", "valid_until": "2019-01-01T00:00:00.000Z" }),
            ],
        );
        assert_eq!(
            names(
                &mentioned(
                    &b,
                    json!({ "phrases": [{ "text": "Alpha Beta", "pattern": "%Alpha%Beta%" }] })
                )["ended"]
            ),
            ["Alpha Beta ended and kept"],
            "ledger hash {hash}"
        );
    }
}

#[test]
fn a_native_dated_read_does_not_treat_an_en_us_hash_as_a_distinct_claim() {
    let b = seeded_brain("dated-native-cross-fold", "native-v1");
    // This is the en-US hash of `Alpha U+1680 Beta`, while the native fold retains U+1680.
    seeded_withdrawal(
        &b,
        "1a989ea86150171c687b0727f218eedbb94c4665a7da9b0add1bf5de607f2bf1",
    );
    page(&b, "notes/open");
    insert(
        &b,
        vec![
            json!({ "fact": "Alpha\u{1680}Beta", "valid_from": "2016-01-01T00:00:00.000Z", "valid_until": "2016-12-31T00:00:00.000Z" }),
        ],
    );
    assert_eq!(names(&read(&b, json!({}))["ended"]), ["Alpha\u{1680}Beta"]);
}
