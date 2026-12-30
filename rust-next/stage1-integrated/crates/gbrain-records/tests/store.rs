//! Saves, restarts, requests, damaged files and refusals.

use common::*;
use gbrain_records::engine::{Engine, Options};
use gbrain_records::rows::*;
use gbrain_records::store::{Error, Store};
use serde_json::{Value, json};
use std::sync::atomic::Ordering::Relaxed;

mod common;

#[test]
fn a_page_marked_private_is_private_at_once_and_after_a_restart() {
    let b = Brain::with_people("mark");
    let p = b.put("p", json!({}));
    assert!(b.sees("bob", p));
    b.save(&set("p", "visibility", "private".into()));
    let Brain { mut e, dir } = b;
    for _ in 0..3 {
        assert_eq!(each(|w| sees(&e, w, p)), [false, false, true]);
        assert!(!sees(&e, "stranger", p));
        drop(e);
        e = open(&dir.at("brain"));
        e.checkpoint().unwrap();
    }
}

#[test]
fn purging_an_old_page_keeps_the_facts_of_a_new_page_with_the_same_name() {
    let b = Brain::new("same-name");
    let old = b.put("p", json!({}));
    b.save(&fact(Some("p"), Some("p"), "old fact"));
    b.save(&delete("p"));
    let new = b.put("p", json!({}));
    b.save(&fact(Some("p"), Some("p"), "new fact"));
    assert_ne!(old, new);
    b.save(&Change::PurgePage { page: old });
    let v = b.now();
    assert_eq!(
        (
            v.unchecked().facts_of(new).unwrap().len(),
            v.unchecked().facts_of(old).unwrap().len()
        ),
        (1, 0)
    );
    assert!(v.unchecked().get::<Page>(new, 0).unwrap().is_some());
    assert!(v.unchecked().get::<Page>(old, 0).unwrap().is_none());
}

#[test]
fn a_hundred_agents_saving_at_once_share_writes_and_keep_their_answers() {
    let d = Dir::new("agents");
    let o = Options::default();
    let e = Engine::with(&d.0, &o).unwrap();
    let syncs = o.io.syncs.load(Relaxed);
    std::thread::scope(|s| {
        for a in 0..100 {
            let e = &e;
            s.spawn(move || {
                for n in 0..10 {
                    let slug = format!("a{a}");
                    let c = if n == 9 {
                        fact(Some(&slug), Some(&slug), &format!("fact {a}"))
                    } else {
                        put_text(&slug, json!({}), &format!("{a} {n}"))
                    };
                    let request = format!("{a} {n}");
                    let first = e.commit(&c, Some(&request)).unwrap();
                    assert_eq!(e.commit(&c, Some(&request)).unwrap(), first);
                    let other = e.commit(&put("other", json!({})), Some(&request));
                    assert!(
                        matches!(other, Err(Error::Refused(why)) if why == "idempotency_conflict")
                    );
                }
            });
        }
    });
    let syncs = o.io.syncs.load(Relaxed) - syncs;
    println!("1000 saves with {syncs} syncs");
    assert!(syncs < 1000);
    let v = e.store.snapshot().unwrap();
    for a in 0..100 {
        let p = page_of(&e, &format!("a{a}"));
        let r = v.unchecked();
        assert_eq!(
            (
                r.children::<Version>(p).unwrap().len(),
                r.facts_of(p).unwrap().len()
            ),
            (8, 1)
        );
    }
    assert_eq!(v.applied, 1000);
    let want = state(&e);
    drop(v);
    drop(e);
    let e = open(&d.0);
    assert_eq!(state(&e), want);
    e.commit(&put_text("a7", json!({}), "7 3"), Some("7 3"))
        .unwrap();
    assert_eq!(
        state(&e),
        want,
        "a request sent again after a restart changes nothing"
    );
}

#[test]
fn a_late_retry_is_refused_and_never_applied_again() {
    let d = Dir::new("requests");
    let open = || {
        Engine::with(
            &d.0,
            &Options {
                answers_kept: 10,
                ..quiet()
            },
        )
        .unwrap()
    };
    let e = open();
    let save = |n: usize| put_text("p", json!({}), &format!("{n}"));
    for n in 0..30 {
        e.commit(&save(n), Some(&format!("{n}"))).unwrap();
    }
    e.checkpoint().unwrap();
    drop(e);
    let e = open();
    let before = state(&e);
    assert_eq!(e.commit(&save(25), Some("25")).unwrap()["revision"], "25");
    assert!(
        matches!(e.commit(&save(5), Some("5")), Err(Error::Refused(why)) if why.starts_with("already_applied"))
    );
    assert_eq!(state(&e), before);
}

#[test]
fn a_second_process_another_brains_log_and_a_log_without_its_brain_are_refused() {
    let (a, b) = (Dir::new("first"), Dir::new("second"));
    let why = |d: &Dir| match Engine::with(&d.0, &quiet()) {
        Err(Error::Refused(why)) => why,
        Err(e) => panic!("{e}"),
        Ok(_) => panic!("it opened"),
    };
    for (d, slug) in [(&a, "p"), (&b, "q")] {
        let e = open(&d.0);
        e.commit(&put(slug, json!({})), Some("same request"))
            .unwrap();
        assert_eq!(why(d), "another process has this brain open");
        assert!(matches!(Store::open(&d.0, 1 << 20), Err(Error::Refused(_))));
        // As a kill leaves it: the save is only in the log.
        e.store.io.fail_after.store(0, Relaxed);
    }
    for f in ["saves-a", "saves-b"] {
        std::fs::rename(a.at(f), a.at(&format!("{f}.kept"))).unwrap();
        std::fs::copy(b.at(f), a.at(f)).unwrap();
    }
    assert!(why(&a).starts_with("log_of_another_brain"));
    for f in ["saves-a", "saves-b"] {
        std::fs::rename(a.at(&format!("{f}.kept")), a.at(f)).unwrap();
    }
    std::fs::rename(a.at("records.redb"), a.at("kept")).unwrap();
    assert!(why(&a).starts_with("records_missing"));
    std::fs::rename(a.at("kept"), a.at("records.redb")).unwrap();
    assert_eq!(page_of(&open(&a.0), "p"), 1);
}

/// Found at the next start instead, it would keep the brain from opening.
#[test]
fn a_save_that_could_not_be_read_back_is_refused() {
    let d = Dir::new("unreadable");
    let e = open(&d.0);
    e.commit(&put("p", json!({})), None).unwrap();
    let nested = |n: usize| {
        let deep = format!("{}\"}}]\\\"\"{}", "[".repeat(n), "]".repeat(n));
        set("p", "deep", serde_json::from_str(&deep).unwrap())
    };
    let sure = |confidence: f32| Change::PutFact {
        fact: Fact {
            source: "s".into(),
            text: "f".into(),
            confidence,
            ..Fact::default()
        },
        page: None,
        about: None,
    };
    let refused = |c: &Change| matches!(e.commit(c, None), Err(Error::Refused(w)) if w.starts_with("not_storable"));
    assert!(refused(&sure(f32::INFINITY)) && refused(&sure(f32::NAN)) && refused(&nested(124)));
    let most = (1..124).rev().find(|n| !refused(&nested(*n))).unwrap();
    assert!((80..100).contains(&most), "{most}");
    e.commit(&sure(0.5), None).unwrap();
    e.store.io.fail_after.store(0, Relaxed);
    drop(e);
    let e = open(&d.0);
    let v = e.store.snapshot().unwrap();
    let p = v.unchecked().get::<Page>(1, 0).unwrap().unwrap();
    assert!(p.frontmatter["deep"].is_array());
}

/// A confirmed save that follows it is there after a crash, under the number it had.
#[test]
fn a_change_that_replaces_a_fact_twice_is_refused_and_a_crash_loses_nothing() {
    let b = Brain::new("twice");
    b.go(put("p", json!({})));
    let old = b.go(fact(Some("p"), None, "old"));
    b.e.checkpoint().unwrap();
    let Change::PutFact {
        fact: new, page, ..
    } = fact(Some("p"), None, "new")
    else {
        unreachable!()
    };
    let twice = Change::ReplaceFact {
        fact: new,
        page,
        about: None,
        replaces: vec![old, old],
        at: AT.into(),
    };
    let before = state(&b.e);
    assert_eq!(b.refused(&twice), format!("replaced_twice: {old}"));
    assert_eq!(state(&b.e), before);
    let doomed = b.go(put("doomed", json!({})));
    b.go(put("good", json!({})));
    b.save(&purge(doomed));
    let later = b.go(fact(Some("p"), None, "later"));
    b.save(&Change::EndFact {
        fact: later,
        at: AT.into(),
    });
    let killed = b.dir.at("killed");
    copy_files(&b.dir.at("brain"), &killed);
    assert_eq!(state(&open(&killed)), state(&b.e));
}

/// Numbers with many places, which the log gives back to the last bit.
#[test]
fn a_retry_after_a_crash_gets_the_answer_that_was_given() {
    let b = Brain::new("retry");
    let mut r = Random::new(1);
    let all: Vec<_> = (0..200)
        .map(|n| {
            let score = r.below(1 << 53) as f64 / (1_u64 << 53) as f64 / 1000.0;
            (
                put(&format!("p{n}"), json!({ "score": score })),
                format!("request {n}"),
            )
        })
        .collect();
    let send = |e: &Engine| -> Vec<Value> {
        let one = |(c, request): &(Change, String)| e.commit(c, Some(request)).unwrap();
        all.iter().map(one).collect()
    };
    let first = send(&b.e);
    let killed = b.dir.at("killed");
    copy_files(&b.dir.at("brain"), &killed);
    let e = open(&killed);
    assert_eq!(send(&e), first);
    assert_eq!(state(&e), state(&b.e));
}

/// The last confirmed saves may be only there. Who has no other copy of it goes on from the brain's file, knowingly.
#[test]
fn a_brain_without_one_of_its_log_files_says_so() {
    let b = Brain::new("no-log");
    b.go(put("p", json!({})));
    b.e.checkpoint().unwrap();
    b.go(put("only in the log", json!({})));
    let killed = b.dir.at("killed");
    for gone in [&["saves-a"][..], &["saves-b"], &["saves-a", "saves-b"]] {
        copy_files(&b.dir.at("brain"), &killed);
        for f in gone {
            std::fs::remove_file(killed.join(f)).unwrap();
        }
        let why = Engine::with(&killed, &quiet()).err().unwrap().to_string();
        assert!(why.starts_with("log_missing"), "{why}");
    }
    // Or it's there, and not all of it, as after a full disk or a copy that was cut short.
    for f in ["saves-a", "saves-b"] {
        for len in [0, 4096, (1 << 20) - 1] {
            copy_files(&b.dir.at("brain"), &killed);
            let file = std::fs::File::options().write(true).open(killed.join(f));
            file.unwrap().set_len(len).unwrap();
            let why = Engine::with(&killed, &quiet()).err().unwrap().to_string();
            assert!(why.starts_with("log_missing"), "{f}, {len} bytes: {why}");
        }
    }
}

/// A brain whose log is set to be bigger, or smaller again, starts, also after a kill, and has every save.
#[test]
fn the_size_of_the_log_can_change() {
    let dir = Dir::new("log-size");
    let at = |n: usize| dir.at(&format!("brain-{n}"));
    drop(open(&at(0)));
    for (n, size) in [1 << 20, 3 << 20, 64 << 10, 2 << 20]
        .into_iter()
        .enumerate()
    {
        let o = Options {
            log_bytes: size,
            ..quiet()
        };
        let e = Engine::with(&at(n), &o).unwrap();
        for i in 0..40 {
            let text = "text ".repeat(1000);
            e.commit(&put_text(&format!("p{n}-{i}"), json!({}), &text), None)
                .unwrap();
        }
        e.checkpoint().unwrap();
        e.commit(&put(&format!("last-{n}"), json!({})), None)
            .unwrap();
        copy_files(&at(n), &at(n + 1));
        for before in 0..=n {
            page_of(&open_with(&at(n + 1), &o), &format!("last-{before}"));
        }
    }
}
fn open_with(d: &std::path::Path, o: &Options) -> Engine {
    Engine::with(d, o).unwrap()
}

/// One wrong bit in what decides who may read, as a bad disk leaves it. It must not read as another mark or member, or as none.
#[test]
fn a_damaged_mark_or_member_keeps_the_brain_from_opening() {
    use redb::{Database, ReadableDatabase, ReadableTable, TableDefinition};
    const ROWS: TableDefinition<&[u8], &[u8]> = TableDefinition::new("rows");
    const ACCESS: TableDefinition<u64, &[u8]> = TableDefinition::new("access");
    let b = Brain::with_people("damaged");
    b.save(&Change::PutSource(Source {
        id: "s".into(),
        owners: vec!["alice".into()],
        ..Source::default()
    }));
    let m = b.go(put("m", private()));
    let p = b.go(put("p", json!({})));
    let Brain { e, dir } = b;
    drop(e);
    let (at, to) = (dir.at("brain"), dir.at("copy"));
    let (access, marks) = {
        let db = Database::open(at.join("records.redb")).unwrap();
        let tx = db.begin_read().unwrap();
        let rows = tx.open_table(ROWS).unwrap();
        let rows = rows.iter().unwrap().map(|r| r.unwrap());
        let rows = rows.map(|(k, v)| (k.value().to_vec(), v.value().to_vec()));
        let access = tx.open_table(ACCESS).unwrap();
        let mark = |p: u64| (p, access.get(p).unwrap().unwrap().value().to_vec());
        // Rows of the store itself: members, the source, the settings.
        let rows: Vec<_> = rows.filter(|(k, _)| k[0] == 5).collect();
        (rows, [m, p].map(mark))
    };
    assert_eq!(access.len(), 5);
    let opens = |write: &dyn Fn(&redb::WriteTransaction)| {
        copy_files(&at, &to);
        let db = Database::open(to.join("records.redb")).unwrap();
        let tx = db.begin_write().unwrap();
        write(&tx);
        tx.commit().unwrap();
        drop(db);
        Engine::with(&to, &quiet()).is_ok()
    };
    assert!(opens(&|_| ()), "control");
    let mut r = Random::new(1);
    let mut wrong = |row: &[u8], at: usize| {
        let mut row = row.to_vec();
        row[at] ^= 1 << r.below(8);
        row
    };
    for (k, row) in &access {
        for i in 0..row.len() {
            let bad = wrong(row, i);
            let write = |tx: &redb::WriteTransaction| {
                tx.open_table(ROWS)
                    .unwrap()
                    .insert(&k[..], &bad[..])
                    .unwrap();
            };
            assert!(!opens(&write), "{:?}", String::from_utf8_lossy(&bad));
        }
    }
    for (page, row) in &marks {
        for i in 0..row.len() {
            let bad = wrong(row, i);
            let write = |tx: &redb::WriteTransaction| {
                tx.open_table(ACCESS)
                    .unwrap()
                    .insert(page, &bad[..])
                    .unwrap();
            };
            assert!(!opens(&write), "page {page}, byte {i}");
        }
    }
}

/// Each is refused before anything is written, so nothing of it is there, also when it was saved together with others.
#[test]
fn a_refused_change_leaves_nothing_behind() {
    let b = Brain::new("refused");
    b.member("bob");
    b.put("p", json!({}));
    b.put("q", private());
    let mut stale = put_text("p", json!({}), "new");
    if let Change::PutPage {
        expected_revision, ..
    } = &mut stale
    {
        *expected_revision = Some("old".into());
    }
    let before = state(&b.e);
    let all: Vec<(Change, &str)> = vec![
        (stale, "revision_conflict"),
        (put("r", json!([])), "frontmatter_not_a_map"),
        (rename("p", "q"), "slug_taken"),
        (rename("nobody", "x"), "no_such_page: nobody"),
        (delete("nobody"), "no_such_page: nobody"),
        (Change::RestorePage { page: 1 }, "not_deleted"),
        (Change::Import(Box::new(delete("p"))), "not_a_page"),
        (lift(99), "no_such_page_or_fact: 99"),
        (
            Change::EndFact {
                fact: 9,
                at: AT.into(),
            },
            "no_such_fact: 9",
        ),
        (member("Not An Id"), "invalid_member"),
    ];
    for (c, why) in all {
        assert_eq!(b.refused(&c), why, "{c:?}");
        assert_eq!(state(&b.e), before, "{c:?}");
    }
}

#[test]
fn a_very_long_number_that_was_stored_is_read_with_all_its_digits() {
    let said = r#"{"frontmatter":{"id":1234567890123456789,"of":[{"deep":-9223372036854775807},18446744073709551615],"near":[9007199254740991,-9007199254740991],"half":1.5}}"#;
    let want = json!({ "id": "1234567890123456789", "of": [{ "deep": "-9223372036854775807" }, "18446744073709551615"],
                       "near": [9_007_199_254_740_991_i64, -9_007_199_254_740_991_i64], "half": 1.5 });
    assert_eq!(serde_json::from_str::<Page>(said).unwrap().frontmatter, want);
    assert_eq!(serde_json::from_str::<Version>(said).unwrap().frontmatter, want);
}
