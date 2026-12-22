//! One test for each serious problem that was found in this crate before it was first used.

use gbrain_records::access::Caller;
use gbrain_records::backup::{put_keys_back, restore};
use gbrain_records::engine::Engine;
use gbrain_records::rows::*;
use gbrain_records::store::Store;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering::Relaxed;

fn dir(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("records-finding-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    for f in ["keys", "rows"] {
        std::fs::create_dir_all(d.join(f)).unwrap();
    }
    d
}
fn try_open(d: &Path) -> Result<Engine, String> {
    Store::open(d, 16 << 20)
        .and_then(|s| {
            Engine::with(
                d,
                s,
                gbrain_wal::WalConfig {
                    segment_bytes: 1 << 20,
                    ..Default::default()
                },
            )
        })
        .map_err(|e| format!("{e:?}"))
}
fn page(slug: &str, kind: &str, front: Value, inputs: &[&str]) -> Change {
    let links = inputs
        .iter()
        .map(|to| {
            (
                (*to).to_owned(),
                Link {
                    kind: "synthesized_from".into(),
                    source: "concept-provenance".into(),
                    ..Link::default()
                },
            )
        })
        .collect();
    Change::PutPage {
        page: Page {
            source: "s".into(),
            slug: slug.into(),
            kind: kind.into(),
            frontmatter: front,
            content_hash: slug.into(),
            ..Page::default()
        },
        body: Body {
            truth: slug.into(),
            timeline: String::new(),
        },
        chunks: vec![],
        links,
        entries: vec![],
        expected_revision: None,
        at: "t".into(),
    }
}
fn save(e: &Engine, slug: &str) -> u64 {
    e.commit(&page(slug, "note", json!({}), &[]), None).unwrap()["page"]
        .as_u64()
        .unwrap()
}
fn text(e: &Engine, slug: &str) -> Option<String> {
    let v = e.store.snapshot().unwrap();
    v.unchecked()
        .page_at("s", slug)
        .unwrap()
        .and_then(|p| v.unchecked().get::<Body>(p, 0).unwrap())
        .map(|b| b.truth)
}

/// Who of alice and bob reads the page of that name after these changes, when members may read what was made from pages they can read.
fn who_reads(name: &str, changes: &[Change], slug: &str) -> Vec<&'static str> {
    let e = try_open(&dir(name).join("brain")).unwrap();
    for id in ["alice", "bob"] {
        e.commit(
            &Change::PutMember(Member {
                id: id.into(),
                ..Member::default()
            }),
            None,
        )
        .unwrap();
    }
    e.commit(
        &Change::PutSettings(Settings {
            private_pages_open: true,
            members_read_lineage: true,
            ..Settings::default()
        }),
        None,
    )
    .unwrap();
    // A change may be refused. What matters is who reads the page then.
    for c in changes {
        let _ = e.commit(c, None);
    }
    let v = e.store.snapshot().unwrap();
    let p = v.unchecked().page_at("s", slug).unwrap().unwrap();
    ["alice", "bob"]
        .into_iter()
        .filter(|w| v.read_page(&Caller::member(w), p).unwrap().is_some())
        .collect()
}
fn meeting() -> Change {
    page("m", "meeting", json!({ "readable_by": ["alice"] }), &[])
}
fn concept(from: &str) -> Change {
    page(
        "concept",
        "concept",
        json!({ "visibility": "world", "synthesized_by": "cycle" }),
        &[from],
    )
}

#[test]
fn finding_1_purging_a_restricted_page_does_not_open_a_page_made_from_it() {
    let mut changes = vec![
        meeting(),
        page(
            "made",
            "note",
            json!({ "derived_from": "m", "readable_by": ["alice", "bob"] }),
            &[],
        ),
    ];
    assert_eq!(who_reads("1-before", &changes, "made"), ["alice"]);
    changes.push(Change::PurgePage { page: 1 });
    assert_eq!(who_reads("1", &changes, "made"), ["alice"]);
}

#[test]
fn finding_2_saving_a_page_again_while_its_restricted_origin_is_deleted_does_not_open_it() {
    let mut changes = vec![meeting(), concept("m")];
    assert_eq!(who_reads("2-before", &changes, "concept"), ["alice"]);
    changes.extend([
        Change::DeletePage {
            source: "s".into(),
            slug: "m".into(),
            at: "t".into(),
        },
        concept("m"),
    ]);
    assert_eq!(who_reads("2", &changes, "concept"), ["alice"]);
}

#[test]
fn finding_3_purging_a_page_in_the_middle_does_not_open_what_was_made_from_it() {
    let mut changes = vec![
        meeting(),
        page(
            "atom",
            "atom",
            json!({ "source_slug": "m", "visibility": "world", "readable_by": ["alice", "bob"] }),
            &[],
        ),
        concept("atom"),
    ];
    assert_eq!(who_reads("3-before", &changes, "concept"), ["alice"]);
    changes.push(Change::PurgePage { page: 2 });
    assert_eq!(who_reads("3", &changes, "concept"), ["alice"]);
}

#[test]
fn finding_4_saving_a_page_again_after_its_restricted_origin_was_purged_does_not_open_it() {
    let made = || page("made", "note", json!({ "derived_from": "m" }), &[]);
    let mut changes = vec![meeting(), made()];
    assert_eq!(who_reads("4-before", &changes, "made"), ["alice"]);
    changes.extend([Change::PurgePage { page: 1 }, made()]);
    assert_eq!(who_reads("4", &changes, "made"), ["alice"]);
}

#[test]
fn finding_5_a_save_that_can_not_be_read_back_does_not_keep_the_brain_from_opening() {
    let deep: Value =
        serde_json::from_str(&format!("{}1{}", "[".repeat(124), "]".repeat(124))).unwrap();
    let bad = [
        Change::PutFact {
            fact: Fact {
                source: "s".into(),
                subject: "x".into(),
                text: "x".into(),
                confidence: f32::INFINITY,
                ..Fact::default()
            },
            page: None,
            about: None,
        },
        page("deep", "note", json!({ "deep": deep }), &[]),
    ];
    for (i, change) in bad.iter().enumerate() {
        let d = dir(&format!("5-{i}")).join("brain");
        let e = try_open(&d).unwrap();
        save(&e, "one");
        // Refused or not, what was confirmed before and after it has to be there.
        let _ = e.commit(change, None);
        save(&e, "two");
        // As a kill leaves it, so the next start reads the log.
        e.store.io.fail_after.store(0, Relaxed);
        drop(e);
        let e = try_open(&d).unwrap_or_else(|w| panic!("the brain doesn't open any more: {w}"));
        assert_eq!(
            (text(&e, "one").as_deref(), text(&e, "two").as_deref()),
            (Some("one"), Some("two"))
        );
    }
}

#[test]
fn finding_6_a_backup_into_the_brains_own_folder_does_not_replace_its_files() {
    for file in ["records.redb", "keys.bin"] {
        let d = dir(&format!("6-{file}"));
        let e = try_open(&d.join("brain")).unwrap();
        e.store.add_key_copy(&d.join("keys/keys.bin")).unwrap();
        save(&e, "one");
        e.checkpoint().unwrap();
        let _ = e.store.backup(&d.join("brain").join(file));
        let later: Vec<String> = (0..20).map(|n| format!("later-{n}")).collect();
        for slug in &later {
            // Large enough that the log lets go of what a checkpoint has made durable.
            let Change::PutPage {
                page,
                mut body,
                chunks,
                links,
                entries,
                expected_revision,
                at,
            } = page(slug, "note", json!({}), &[])
            else {
                unreachable!()
            };
            body.truth = "word ".repeat(60_000);
            e.commit(
                &Change::PutPage {
                    page,
                    body,
                    chunks,
                    links,
                    entries,
                    expected_revision,
                    at,
                },
                None,
            )
            .unwrap();
            e.checkpoint().unwrap();
        }
        drop(e);
        let e = try_open(&d.join("brain")).unwrap_or_else(|w| {
            panic!("after a backup to {file} the brain doesn't open any more: {w}")
        });
        assert!(text(&e, "one").is_some());
        let lost: Vec<_> = later.iter().filter(|s| text(&e, s).is_none()).collect();
        assert!(
            lost.is_empty(),
            "after a backup to {file}, {} of 20 confirmed saves are gone",
            lost.len()
        );
    }
}

#[test]
fn finding_7_a_restored_brain_does_not_overwrite_the_keys_of_the_original() {
    let d = dir("7");
    let (brain, copy) = (d.join("brain"), d.join("keys/keys.bin"));
    let e = try_open(&brain).unwrap();
    e.store.add_key_copy(&copy).unwrap();
    save(&e, "one");
    let b = e.store.backup(&d.join("rows/r.redb")).unwrap();
    restore(&b.rows, &copy, &d.join("second")).unwrap();
    let second = try_open(&d.join("second")).unwrap();
    // Somebody gives the restored brain the same place for its copy. Each then saves a page, and both get the same number.
    let _ = second.store.add_key_copy(&copy);
    save(&e, "original");
    e.store.backup(&d.join("rows/r2.redb")).unwrap();
    save(&second, "restored");
    second.checkpoint().unwrap();
    let _ = second.store.backup(&d.join("rows/second.redb"));
    drop((e, second));
    // The original loses its own keys and gets them back from its copy.
    std::fs::remove_file(brain.join("keys.bin")).unwrap();
    put_keys_back(&brain, &copy)
        .unwrap_or_else(|w| panic!("the copy doesn't open the original any more: {w:?}"));
    let e = try_open(&brain).unwrap_or_else(|w| panic!("the original doesn't open any more: {w}"));
    assert_eq!(
        (text(&e, "one").as_deref(), text(&e, "original").as_deref()),
        (Some("one"), Some("original"))
    );
}
