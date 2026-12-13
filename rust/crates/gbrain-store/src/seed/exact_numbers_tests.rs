//! Goldens: the shadow seed keeps the number text Postgres stored in a jsonb column.
//!
//! Each expected string is what Postgres 16 printed for the same value (`jsonb::text`, `->>`),
//! captured from a scratch server. `1.50` keeps its trailing zero, a 20-digit integer keeps every
//! digit, and `1e2` prints as `100` (Postgres keeps the numeric value, not the spelling).

use crate::Store;
use crate::cli_reads::export::ExportPageKeyQuery;
use crate::cli_reads::pg_jsonb;
use crate::keys;
use crate::kv::scan_prefix;
use crate::purge_version_bodies::PurgeVersionBodyQuery;
use crate::seed::SeedRow;
use crate::test_support::store as test_store;

fn configured_native_store() -> Store {
    let store = test_store();
    store
        .configure_seed_fingerprint_context(SEED, "native-v1")
        .unwrap();
    store
}

const SEED: &str = "seed-1";
const REV: &str = "11111111-1111-4111-8111-111111111111";

/// `'{"price":1.50,"count":1e2,"big":98765432109876543210,"title":"x"}'::jsonb::text`.
const FRONTMATTER: &str =
    r#"{"big": 98765432109876543210, "count": 100, "price": 1.50, "title": "x"}"#;
/// `'[1.50, 1e2, 98765432109876543210]'` as the seed reads it, and as Postgres prints it.
const RAW_IN: &str = "[1.50, 1e2, 98765432109876543210]";
const RAW_PG: &str = "[1.50, 100, 98765432109876543210]";
const TITLE: &str = "Alice Example";
const SLUG: &str = "people/alice-example";
const BODY: &str = "Alice builds widgets.";

fn row(pairs: &[(&str, &str)]) -> SeedRow {
    pairs
        .iter()
        .map(|(k, v)| ((*k).to_owned(), Some((*v).to_owned())))
        .collect()
}

fn seeded() -> Store {
    let s = configured_native_store();
    let page = row(&[
        ("id", "7"),
        ("source_id", "default"),
        ("slug", SLUG),
        ("type", "person"),
        ("title", TITLE),
        ("compiled_truth", BODY),
        ("timeline", ""),
        ("frontmatter", FRONTMATTER),
        ("created_at", "2026-01-02 03:04:05+00"),
        ("updated_at", "2026-02-03 04:05:06+00"),
        ("knowledge_revision", REV),
        ("text_projection_revision", REV),
    ]);
    let version = row(&[
        ("id", "31"),
        ("page_id", "7"),
        ("compiled_truth", "Alice v1"),
        ("frontmatter", FRONTMATTER),
        ("snapshot_at", "2026-02-01 10:00:00+00"),
        ("content_hash", "h1"),
        ("knowledge_revision", REV),
        ("timeline", ""),
        ("title", TITLE),
        ("type", "person"),
        ("body_storage", "inline"),
    ]);
    let raw = row(&[
        ("id", "5"),
        ("page_id", "7"),
        ("source", "crustdata"),
        ("data", RAW_IN),
        ("fetched_at", "2026-03-05 06:07:08+00"),
    ]);
    for (relation, r) in [
        ("pages", page),
        ("page_versions", version),
        ("raw_data", raw),
    ] {
        let got = s.import_relation(SEED, relation, vec![r]).unwrap();
        assert_eq!(got.imported, 1, "{relation}");
    }
    s
}

/// The jsonb text of field `field` of the stored record at `key`, as the store's bytes hold it.
fn stored_text(s: &Store, key: &[u8], field: &str) -> String {
    let read = s.read().unwrap();
    let bytes = read.get(key).unwrap().expect("record");
    let record = pg_jsonb::parse(std::str::from_utf8(&bytes).unwrap()).expect("record json");
    record.get(field).expect(field).text()
}

#[test]
fn the_page_and_version_frontmatter_keep_the_postgres_digits() {
    let s = seeded();
    let page = stored_text(&s, &keys::page("default", SLUG), "frontmatter");
    assert_eq!(page, FRONTMATTER);
    let version = stored_text(&s, &keys::version(7, 31), "frontmatter");
    assert_eq!(version, FRONTMATTER);
}

#[test]
fn raw_data_keeps_the_postgres_digits() {
    let s = seeded();
    let read = s.read().unwrap();
    let mut texts = Vec::new();
    scan_prefix(&*read, &[keys::RAW_FILES], false, &mut |_, v| {
        if let Some(record) = std::str::from_utf8(v).ok().and_then(pg_jsonb::parse)
            && record
                .get("source")
                .is_some_and(|src| src.text() == r#""crustdata""#)
        {
            texts.push(record.get("data").expect("data").text());
        }
        true
    })
    .unwrap();
    assert_eq!(texts, vec![RAW_PG.to_owned()]);
}

#[test]
fn a_purge_needle_finds_the_version_by_its_postgres_digits() {
    let s = seeded();
    for needle in ["1.50", "98765432109876543210"] {
        let rows = s
            .list_purge_version_bodies(&PurgeVersionBodyQuery {
                source_id: "default".into(),
                page_ids: Vec::new(),
                after: 0,
                needle: needle.into(),
                escaped: needle.into(),
            })
            .unwrap();
        assert_eq!(rows.len(), 1, "needle {needle}");
        assert_eq!(rows[0]["id"], 31, "needle {needle}");
        assert_eq!(rows[0]["metadata"], true, "needle {needle}");
    }
}

#[test]
fn export_counts_the_bytes_postgres_counts() {
    let s = seeded();
    let keys = s
        .list_export_page_keys(&ExportPageKeyQuery {
            after_id: "0".into(),
            source_id: None,
            page_type: None,
            slug_prefix: None,
        })
        .unwrap();
    assert_eq!(keys.len(), 1);
    let want = BODY.len()
        + FRONTMATTER.len()
        + TITLE.len()
        + SLUG.len()
        + RAW_PG.len()
        + "crustdata".len();
    assert_eq!(keys[0].bytes, Some(i64::try_from(want).unwrap()));
}

/// `'{"big":98765432109876543210,"price":1.50}'::jsonb::text`.
const KEPT: &str = r#"{"big": 98765432109876543210, "price": 1.50}"#;

/// Each stored record under `prefix` that has `field`, as `pg_jsonb` reads it.
fn stored_records(s: &Store, prefix: &[u8], field: &str) -> Vec<pg_jsonb::Jsonb> {
    let read = s.read().unwrap();
    let mut out = Vec::new();
    scan_prefix(&*read, prefix, false, &mut |_, v| {
        if let Some(record) = std::str::from_utf8(v).ok().and_then(pg_jsonb::parse)
            && record.get(field).is_some()
        {
            out.push(record);
        }
        true
    })
    .unwrap();
    out
}

#[test]
fn a_file_upsert_keeps_the_postgres_digits_of_the_metadata_it_does_not_set() {
    let s = seeded();
    let file = row(&[
        ("id", "3"),
        ("source_id", "default"),
        ("filename", "a.pdf"),
        ("storage_path", "default/a.pdf"),
        ("size_bytes", "10"),
        ("content_hash", "h1"),
        ("metadata", KEPT),
        ("created_at", "2026-03-05 06:07:08+00"),
    ]);
    assert_eq!(
        s.import_relation(SEED, "files", vec![file])
            .unwrap()
            .imported,
        1
    );
    // `metadata || '{"pages": 2}'` keeps both numbers' digits, as Postgres does.
    let spec = crate::raw_files::FileSpec {
        source_id: Some("default".into()),
        filename: Some("a.pdf".into()),
        storage_path: Some("default/a.pdf".into()),
        size_bytes: Some(serde_json::json!(11)),
        content_hash: Some("h2".into()),
        metadata: Some(r#"{"pages": 2}"#.into()),
        ..Default::default()
    };
    s.upsert_file_row("command", &spec).unwrap();
    let files = stored_records(&s, &[keys::RAW_FILES], "storage_path");
    assert_eq!(files.len(), 1);
    assert_eq!(
        files[0].get("metadata").unwrap().text(),
        r#"{"big": 98765432109876543210, "pages": 2, "price": 1.50}"#
    );
}

#[test]
fn token_setup_reads_keep_the_postgres_digits_of_the_other_permissions() {
    let s = configured_native_store();
    let token = row(&[
        ("id", "t1"),
        ("name", "laptop"),
        ("token_hash", "hash-1"),
        ("created_at", "2026-03-05 06:07:08+00"),
        ("permissions", KEPT),
    ]);
    assert_eq!(
        s.import_relation(SEED, "access_tokens", vec![token])
            .unwrap()
            .imported,
        1
    );
    s.record_token_setup_reads("laptop", &["default".to_owned()])
        .unwrap();
    let tokens = stored_records(&s, &[], "token_hash");
    assert_eq!(tokens.len(), 1);
    assert_eq!(
        tokens[0].get("permissions").unwrap().text(),
        r#"{"big": 98765432109876543210, "price": 1.50, "setup_reads": ["default"]}"#
    );
}

#[test]
fn a_source_config_update_stores_the_new_integer_beside_the_kept_digits() {
    let s = configured_native_store();
    let source = row(&[
        ("id", "notes"),
        ("name", "notes"),
        ("config", r#"{"n": 9007199254740993, "x": 1.50}"#),
        ("incarnation", "22222222-2222-4222-8222-222222222222"),
        ("created_at", "2026-03-05 06:07:08+00"),
    ]);
    assert_eq!(
        s.import_relation(SEED, "sources", vec![source])
            .unwrap()
            .imported,
        1
    );
    let mut patch = serde_json::Map::new();
    patch.insert("n".into(), serde_json::json!(9007199254740992_u64));
    assert!(s.update_source_config("notes", &patch).unwrap());
    let sources = stored_records(&s, &[], "incarnation");
    let notes: Vec<_> = sources
        .iter()
        .filter(|r| r.get("id").is_some_and(|id| id.text() == r#""notes""#))
        .collect();
    assert_eq!(notes.len(), 1);
    assert_eq!(
        notes[0].get("config").unwrap().text(),
        r#"{"n": 9007199254740992, "x": 1.50}"#
    );
}

#[test]
fn a_source_row_whose_config_changes_only_in_lost_digits_is_imported_again() {
    let s = configured_native_store();
    let source = |config: &str| {
        row(&[
            ("id", "notes"),
            ("name", "notes"),
            ("config", config),
            ("incarnation", "22222222-2222-4222-8222-222222222222"),
            ("created_at", "2026-03-05 06:07:08+00"),
        ])
    };
    let first = r#"{"big": 98765432109876543210}"#;
    let next = r#"{"big": 98765432109876543211}"#;
    for (config, imported) in [(first, 1), (first, 0), (next, 1)] {
        let got = s
            .import_relation(SEED, "sources", vec![source(config)])
            .unwrap();
        assert_eq!(got.imported, imported, "{config}");
    }
    let sources = stored_records(&s, &[], "incarnation");
    let notes: Vec<_> = sources
        .iter()
        .filter(|r| r.get("id").is_some_and(|id| id.text() == r#""notes""#))
        .collect();
    assert_eq!(notes.len(), 1);
    assert_eq!(notes[0].get("config").unwrap().text(), next);
}

#[test]
fn a_native_whole_number_past_2_to_the_32_reads_back_without_a_decimal_point() {
    // A native putPage sends an integer past 2^32 as an f64; serde stores it as `4815162342.0`.
    use crate::pages::{PageInput, PutPageOptions, read_page};
    let s = configured_native_store();
    let mut fm = serde_json::Map::new();
    fm.insert("id".into(), serde_json::json!(4815162342.0_f64));
    let input = PageInput {
        page_type: "note".into(),
        title: "x".into(),
        compiled_truth: "x".into(),
        frontmatter: Some(fm),
        ..PageInput::default()
    };
    let options = PutPageOptions {
        index: Some(false),
        ..PutPageOptions::default()
    };
    s.put_page("notes/x", &input, &options).unwrap();
    let page = read_page(&*s.read().unwrap(), "default", "notes/x")
        .unwrap()
        .unwrap();
    assert_eq!(
        page.frontmatter.field_text("id").as_deref(),
        Some("4815162342")
    );
    assert_eq!(page.frontmatter.pg_text(), r#"{"id": 4815162342}"#);
}

#[test]
fn the_rename_identity_reads_agree_on_a_seeded_integer_id() {
    let s = configured_native_store();
    let page = row(&[
        ("id", "8"),
        ("source_id", "default"),
        ("slug", "notes/big-id"),
        ("type", "note"),
        ("title", "Big id"),
        ("compiled_truth", "x"),
        ("timeline", ""),
        ("frontmatter", r#"{"id": 98765432109876543210}"#),
        ("created_at", "2026-01-02 03:04:05+00"),
        ("updated_at", "2026-02-03 04:05:06+00"),
        ("knowledge_revision", REV),
        ("text_projection_revision", REV),
    ]);
    assert_eq!(
        s.import_relation(SEED, "pages", vec![page])
            .unwrap()
            .imported,
        1
    );
    let id = s.read_page_identity(8).unwrap().unwrap().fm_id.unwrap();
    assert_eq!(id, "98765432109876543210");
    let holders = s.read_live_identity_holders("default", &[id], &[]).unwrap();
    assert_eq!(holders.len(), 1);
    assert_eq!(holders[0].fm_id.as_deref(), Some("98765432109876543210"));
}

#[test]
fn a_lower_tier_write_that_changes_only_kept_digits_lowers_the_trust_tier() {
    use crate::pages::{PageInput, PutPageOptions, read_page};
    use crate::write_trust::WRITE_TRUST_TIER;
    let s = configured_native_store();
    let page = row(&[
        ("id", "8"),
        ("source_id", "default"),
        ("slug", "notes/big-id"),
        ("type", "note"),
        ("title", "Big id"),
        ("compiled_truth", "x"),
        ("timeline", ""),
        ("frontmatter", r#"{"id": 98765432109876543210}"#),
        ("trust_tier", "operator_curated"),
        ("created_at", "2026-01-02 03:04:05+00"),
        ("updated_at", "2026-02-03 04:05:06+00"),
        ("knowledge_revision", REV),
        ("text_projection_revision", REV),
    ]);
    assert_eq!(
        s.import_relation(SEED, "pages", vec![page])
            .unwrap()
            .imported,
        1
    );
    s.apply_write_trust(&[WRITE_TRUST_TIER.into()], &["agent_written".into()])
        .unwrap();
    // The writer's number is the f64 nearest the kept integer: jsonb `=` tells them apart.
    let mut fm = serde_json::Map::new();
    fm.insert("id".into(), serde_json::json!(98765432109876543210_f64));
    let input = PageInput {
        page_type: "note".into(),
        title: "Big id".into(),
        compiled_truth: "x".into(),
        timeline: Some(String::new()),
        frontmatter: Some(fm),
        ..PageInput::default()
    };
    let options = PutPageOptions {
        index: Some(false),
        ..PutPageOptions::default()
    };
    s.put_page("notes/big-id", &input, &options).unwrap();
    let stored = read_page(&*s.read().unwrap(), "default", "notes/big-id")
        .unwrap()
        .unwrap();
    assert_eq!(
        stored.frontmatter.pg_text(),
        r#"{"id": 98765432109876540000}"#
    );
    assert_eq!(stored.trust_tier.as_deref(), Some("agent_written"));
}

#[test]
fn an_atom_whose_seeded_origin_slug_is_a_kept_integer_is_hidden_when_the_origin_is_private() {
    let s = configured_native_store();
    let page = |id: &str, slug: &str, page_type: &str, frontmatter: &str| {
        row(&[
            ("id", id),
            ("source_id", "default"),
            ("slug", slug),
            ("type", page_type),
            ("title", slug),
            ("compiled_truth", "x"),
            ("timeline", ""),
            ("frontmatter", frontmatter),
            ("created_at", "2026-01-02 03:04:05+00"),
            ("updated_at", "2026-02-03 04:05:06+00"),
            ("knowledge_revision", REV),
            ("text_projection_revision", REV),
        ])
    };
    let rows = vec![
        page(
            "21",
            "98765432109876543210",
            "note",
            r#"{"visibility": "private"}"#,
        ),
        page(
            "22",
            "atoms/derived",
            "atom",
            r#"{"source_slug": 98765432109876543210, "visibility": "world"}"#,
        ),
    ];
    assert_eq!(s.import_relation(SEED, "pages", rows).unwrap().imported, 2);
    let read = s.read().unwrap();
    let atom = crate::pages::read_page(&*read, "default", "atoms/derived")
        .unwrap()
        .unwrap();
    // `frontmatter ->> 'source_slug'` names the private page, so the atom is not served.
    assert!(!crate::facts::privacy::privacy_allows(&*read, &atom, true).unwrap());
}

#[test]
fn a_dream_stamp_that_merges_a_new_number_replaces_the_digits_the_old_one_kept() {
    // `frontmatter || '{"score": 1}'`: the key takes the merged `1`, not the stored 1.0000000000000001
    // an `f64` cannot tell from it; the keys the merge does not name keep every digit.
    let s = configured_native_store();
    let page = row(&[
        ("id", "9"),
        ("source_id", "default"),
        ("slug", "dream/page"),
        ("type", "note"),
        ("title", "dream"),
        ("compiled_truth", "x"),
        ("timeline", ""),
        (
            "frontmatter",
            r#"{"big": 98765432109876543210, "score": 1.0000000000000001}"#,
        ),
        ("created_at", "2026-01-02 03:04:05+00"),
        ("updated_at", "2026-02-03 04:05:06+00"),
        ("knowledge_revision", REV),
        ("text_projection_revision", REV),
    ]);
    assert_eq!(
        s.import_relation(SEED, "pages", vec![page])
            .unwrap()
            .imported,
        1
    );
    let text = |key: &str| {
        crate::pages::read_page(&*s.read().unwrap(), "default", "dream/page")
            .unwrap()
            .unwrap()
            .frontmatter
            .field_text(key)
    };
    assert_eq!(text("score").as_deref(), Some("1.0000000000000001"));
    let stamp = serde_json::from_value(serde_json::json!({
        "slug": "dream/page", "sourceId": "default", "cycleDate": "2026-03-01",
        "clearSeat": false, "frontmatter": { "score": 1 },
    }))
    .unwrap();
    s.stamp_dream_page_provenance(&stamp).unwrap();
    assert_eq!(text("score").as_deref(), Some("1"));
    assert_eq!(text("big").as_deref(), Some("98765432109876543210"));
    assert_eq!(text("dream_cycle_date").as_deref(), Some("2026-03-01"));
}

/// The residual text scan (`scanTextColumns`) finds the digits a seeded frontmatter keeps, in the page and in its version, as
/// `frontmatter::text` prints them on Postgres: a scan for `1.50` or a 20-digit id never reports a clean brain while they stay.
#[test]
fn the_text_scan_finds_the_frontmatter_digits_postgres_keeps() {
    let s = seeded();
    for needle in ["1.50", "98765432109876543210"] {
        let hits = s
            .scan_text_columns(&crate::eval_harness_catalog::TextScanQuery {
                pattern: needle.into(),
                tables: None,
                active_only: false,
                limit: None,
            })
            .unwrap();
        let frontmatter: Vec<(&str, &str)> = hits
            .iter()
            .filter(|h| h["column"] == "frontmatter")
            .map(|h| (h["table"].as_str().unwrap(), h["value"].as_str().unwrap()))
            .collect();
        assert_eq!(frontmatter.len(), 2, "needle {needle}: {hits:?}");
        assert!(
            frontmatter.iter().any(|(table, _)| *table == "pages"),
            "needle {needle}"
        );
        assert!(
            frontmatter.iter().all(|(_, value)| *value == FRONTMATTER),
            "needle {needle}"
        );
        // Restricted to pages, the page's own frontmatter still answers.
        let pages = s
            .scan_text_columns(&crate::eval_harness_catalog::TextScanQuery {
                pattern: needle.into(),
                tables: Some(vec!["pages".into()]),
                active_only: false,
                limit: None,
            })
            .unwrap();
        assert!(
            pages.iter().any(|h| h["column"] == "frontmatter"),
            "needle {needle}"
        );
    }
}

/// A seeded jsonb number whose fraction is all zeros (`1.00`, `0.00`) keeps its scale in the
/// residual text scan after the brain is closed and opened again, as `data::text` prints it on
/// Postgres: a scan for `1.00` never reports a clean brain while the number stays.
#[test]
fn the_text_scan_keeps_an_all_zero_fraction_after_a_reopen() {
    use crate::test_support::mem_kv;
    use crate::{OpenOptions, SystemEnv};
    use std::sync::Arc;
    let kv = mem_kv();
    {
        let s = Store::open_kv(kv.clone(), Arc::new(SystemEnv), OpenOptions::default()).unwrap();
        s.configure_seed_fingerprint_context(SEED, "native-v1")
            .unwrap();
        let page = row(&[
            ("id", "7"),
            ("source_id", "default"),
            ("slug", SLUG),
            ("type", "person"),
            ("title", TITLE),
            ("compiled_truth", BODY),
            ("timeline", ""),
            ("frontmatter", "{}"),
            ("created_at", "2026-01-02 03:04:05+00"),
            ("updated_at", "2026-02-03 04:05:06+00"),
            ("knowledge_revision", REV),
            ("text_projection_revision", REV),
        ]);
        assert_eq!(
            s.import_relation(SEED, "pages", vec![page])
                .unwrap()
                .imported,
            1
        );
        let raws = [("5", "crustdata", "1.00"), ("6", "happenstance", "0.00")]
            .iter()
            .map(|(id, source, data)| {
                row(&[
                    ("id", id),
                    ("page_id", "7"),
                    ("source", source),
                    ("data", data),
                    ("fetched_at", "2026-03-05 06:07:08+00"),
                ])
            })
            .collect();
        assert_eq!(
            s.import_relation(SEED, "raw_data", raws).unwrap().imported,
            2
        );
    }
    let s = Store::open_kv(kv, Arc::new(SystemEnv), OpenOptions::default()).unwrap();
    for needle in ["1.00", "0.00"] {
        let hits = s
            .scan_text_columns(&crate::eval_harness_catalog::TextScanQuery {
                pattern: needle.into(),
                tables: None,
                active_only: false,
                limit: None,
            })
            .unwrap();
        let data: Vec<&str> = hits
            .iter()
            .filter(|h| h["column"] == "data")
            .map(|h| h["value"].as_str().unwrap())
            .collect();
        assert_eq!(data, vec![needle], "needle {needle}: {hits:?}");
    }
}

/// Round 2: a seeded frontmatter with the reserved RawValue name as a key keeps its digits when a
/// dream stamp adds the largest f64, and still after the store is opened again.
/// `'{"$serde_json::private::RawValue":"hello","price":1.50}'::jsonb::text`, and Postgres's
/// `->>` text of `'{"max":1.7976931348623157e308}'::jsonb -> 'max'`, 309 digits.
#[test]
fn part8_r2_seeded_reserved_key_keeps_digits_after_a_max_float_stamp_and_reopen() {
    use crate::test_support::mem_kv;
    use crate::{OpenOptions, SystemEnv};
    use std::sync::Arc;
    let max_text = format!("17976931348623157{}", "0".repeat(292));
    assert_eq!(max_text.len(), 309);
    let kv = mem_kv();
    {
        let s = Store::open_kv(kv.clone(), Arc::new(SystemEnv), OpenOptions::default()).unwrap();
        s.configure_seed_fingerprint_context(SEED, "native-v1")
            .unwrap();
        let page = row(&[
            ("id", "9"),
            ("source_id", "default"),
            ("slug", "dream/reserved"),
            ("type", "note"),
            ("title", "dream"),
            ("compiled_truth", "x"),
            ("timeline", ""),
            (
                "frontmatter",
                r#"{"price": 1.50, "$serde_json::private::RawValue": "hello"}"#,
            ),
            ("created_at", "2026-01-02 03:04:05+00"),
            ("updated_at", "2026-02-03 04:05:06+00"),
            ("knowledge_revision", REV),
            ("text_projection_revision", REV),
        ]);
        assert_eq!(
            s.import_relation(SEED, "pages", vec![page])
                .unwrap()
                .imported,
            1
        );
        let stamp = serde_json::from_value(serde_json::json!({
            "slug": "dream/reserved", "sourceId": "default", "cycleDate": "2026-03-01",
            "clearSeat": false, "frontmatter": { "max": f64::MAX },
        }))
        .unwrap();
        s.stamp_dream_page_provenance(&stamp).unwrap();
    }
    let s = Store::open_kv(kv, Arc::new(SystemEnv), OpenOptions::default()).unwrap();
    let page = crate::pages::read_page(&*s.read().unwrap(), "default", "dream/reserved")
        .unwrap()
        .unwrap();
    let fm = &page.frontmatter;
    assert_eq!(fm.field_text("price").as_deref(), Some("1.50"));
    assert_eq!(fm.field_text("max").as_deref(), Some(max_text.as_str()));
    assert_eq!(
        fm.field_text("$serde_json::private::RawValue").as_deref(),
        Some("hello")
    );
}
