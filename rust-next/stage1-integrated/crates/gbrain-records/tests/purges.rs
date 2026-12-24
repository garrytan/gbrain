//! What is purged is gone from the brain's files, doesn't come back with an import, and doesn't come back from a backup unless the restore says so.

use common::*;
use gbrain_records::access::Caller;
use gbrain_records::backup::{Restored, restore};
use gbrain_records::engine::Engine;
use gbrain_records::rows::*;
use gbrain_records::store::{Error, Way};
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
use std::time::Duration;

mod common;

const SECRET: &str = "a marker that only the purged text has";

/// The answer to a save, which stays, gives the revision. So the secret isn't in it.
fn page_with(slug: &str, text: &str) -> Change {
    let mut c = put_text(slug, json!({}), text);
    if let Change::PutPage { page, .. } = &mut c {
        page.revision = "1".into();
    }
    c
}
fn times_in(dir: &Path, text: &str) -> usize {
    let files = std::fs::read_dir(dir).unwrap().flatten();
    let files = files.filter(|f| f.path().is_file());
    let count = |all: Vec<u8>| {
        let found = all.windows(text.len()).filter(|w| *w == text.as_bytes());
        found.count()
    };
    files.map(|f| count(std::fs::read(f.path()).unwrap())).sum()
}
fn there(e: &Engine, page: u64) -> bool {
    let v = e.store.snapshot().unwrap();
    v.unchecked().get::<Page>(page, 0).unwrap().is_some()
}

#[test]
fn a_purge_is_not_finished_while_a_read_from_before_it_is_open() {
    let b = Brain::new("open-read");
    let files = b.dir.at("brain");
    for n in 0..200 {
        b.go(put(&format!("p{n}"), json!({})));
    }
    let id = b.go(page_with("gone", &format!("{SECRET} ").repeat(50)));
    b.e.checkpoint().unwrap();
    let old = b.now();
    let answer = b.save(&purge(id));
    assert_eq!(answer["finished"], false);
    let short = Duration::from_millis(50);
    assert!(!b.e.finish_purges(short).unwrap());
    // Asked again, with a newer read open as well: still not.
    let new = b.now();
    assert!(!b.e.finish_purges(short).unwrap() && !b.e.store.purges_finished().unwrap());
    assert!(times_in(&files, SECRET) > 0);
    assert!(old.read_page(&Caller::local(), id).unwrap().is_none());
    drop((old, new));
    assert!(b.e.finish_purges(Duration::from_secs(5)).unwrap());
    assert!(b.e.store.purges_finished().unwrap());
    assert_eq!(times_in(&files, SECRET), 0);
    assert!(times_in(&files, "the text of p7") > 0, "control");
}

#[test]
fn saves_and_reads_beside_the_end_of_a_purge_go_on_and_leave_no_text() {
    for round in 0..3 {
        let b = Brain::new(&format!("beside-{round}"));
        for n in 0..2000 {
            b.go(put_text(
                &format!("p{n}"),
                json!({}),
                &format!("filler {n} ").repeat(50),
            ));
        }
        let mut saves = 0;
        // On a busy machine a purge can end before ten saves had their turn. Then the next one counts too.
        for _ in 0..5 {
            if saves > 10 {
                break;
            }
            let id = b.go(page_with("gone", &format!("{SECRET} ").repeat(50)));
            b.e.checkpoint().unwrap();
            assert!(times_in(&b.dir.at("brain"), SECRET) > 0);
            b.save(&purge(id));
            let stop = AtomicBool::new(false);
            saves += std::thread::scope(|s| {
                let saving = s.spawn(|| {
                    let mut n = 0;
                    while !stop.load(Relaxed) {
                        n += 1;
                        b.go(put_text(
                            &format!("new{n}"),
                            json!({}),
                            &"new text ".repeat(300),
                        ));
                    }
                    n
                });
                s.spawn(|| {
                    while !stop.load(Relaxed) {
                        let v = b.now();
                        std::thread::sleep(Duration::from_millis(3));
                        v.unchecked().page_at("s", "p1").unwrap();
                    }
                });
                std::thread::sleep(Duration::from_millis(20));
                assert!(b.e.finish_purges(Duration::from_secs(20)).unwrap());
                stop.store(true, Relaxed);
                saving.join().unwrap()
            });
            assert_eq!(times_in(&b.dir.at("brain"), SECRET), 0, "round {round}");
        }
        println!("{saves} saves beside it");
        assert!(saves > 10);
    }
}

/// The text of a page, of its older versions, chunks, links, entries, takes and facts, of any size and between any others, saved alone or together with
/// others, and purged alone or together with others. Nothing of it stays in any part of a disk page, also not in a brain restored from a backup.
#[test]
fn a_finished_purge_leaves_no_trace_in_the_files() {
    let env = |name: &str, d: u64| std::env::var(name).map_or(d, |v| v.parse().unwrap());
    let (mut was_there, mut from_backups, mut kills) = (0, 0, 0);
    for seed in 0..env("SEEDS", 150) {
        let b = Brain::new(&format!("trace-{seed}"));
        let r = &mut Random::new(seed);
        b.go(put("target", json!({})));
        b.go(put("from", json!({})));
        let mut n = 0;
        let mut others = |r: &mut Random| {
            for _ in 0..*r.pick(&[0, 1, 3, 25]) {
                n += 1;
                b.go(match r.below(3) {
                    0 => fact(Some("target"), None, &format!("fact {n}")),
                    _ => put_text(
                        &format!("p{n}"),
                        json!({}),
                        &"text ".repeat(1 + r.below(60)),
                    ),
                });
            }
        };
        let words = |r: &mut Random| format!("{SECRET} ").repeat(*r.pick(&[1, 1, 3, 20, 120]));
        let doomed = |r: &mut Random, slug: &str| -> Vec<Change> {
            let from = |r: &mut Random| {
                if r.one_in(2) {
                    vec![origin("from")]
                } else {
                    vec![]
                }
            };
            let mut c = page_with(slug, &words(r));
            if let Change::PutPage {
                page,
                chunks,
                links,
                entries,
                ..
            } = &mut c
            {
                page.title = words(r);
                *chunks = (0..r.below(5))
                    .map(|_| Chunk {
                        text: words(r),
                        ..Chunk::default()
                    })
                    .collect();
                for _ in 0..r.below(4) {
                    let link = Link {
                        context: words(r),
                        ..Link::default()
                    };
                    links.push(("target".into(), link));
                    entries.push(TimelineEntry {
                        summary: words(r),
                        taken_from: from(r),
                        ..TimelineEntry::default()
                    });
                }
            }
            let takes = (0..r.below(4))
                .map(|_| Take {
                    claim: words(r),
                    taken_from: from(r),
                    ..Take::default()
                })
                .collect();
            let takes = Change::PutTakes {
                source: "s".into(),
                slug: slug.into(),
                takes,
            };
            let mut all = vec![c, takes];
            for _ in 0..r.below(3) {
                all.push(fact(Some(slug), None, &words(r)));
            }
            all
        };
        let slugs: Vec<String> = (0..1 + r.below(3)).map(|n| format!("m{n}")).collect();
        others(r);
        for _ in 0..1 + r.below(3) {
            // One thread for each page, so that saves share a transaction.
            let all: Vec<_> = slugs.iter().map(|s| doomed(r, s)).collect();
            std::thread::scope(|s| {
                for changes in &all {
                    s.spawn(|| changes.iter().for_each(|c| drop(b.save(c))));
                }
            });
            others(r);
            if r.one_in(2) {
                b.e.checkpoint().unwrap();
            }
        }
        // A fact that is purged by its words, with others in the same words.
        let purged_words = words(r);
        for _ in 0..r.below(4) {
            b.go(fact(Some("target"), None, &purged_words));
        }
        others(r);
        b.e.checkpoint().unwrap();
        was_there += times_in(&b.dir.at("brain"), SECRET);
        let backup = b.dir.at("backup.redb");
        let has_backup = r.one_in(2);
        if has_backup {
            b.e.store.backup(&backup).unwrap();
        }
        let purges = slugs.iter().map(|s| purge(page_of(&b.e, s)));
        let purges: Vec<_> = purges
            .chain([Change::PurgeFact {
                source: "s".into(),
                subject: String::new(),
                text: purged_words,
            }])
            .collect();
        std::thread::scope(|s| {
            for c in &purges {
                s.spawn(|| b.save(c));
            }
        });
        others(r);
        // Killed anywhere on the way, also after the store took in some of it.
        let killed = b.dir.at("killed");
        for step in 0..2 {
            if step == 1 {
                b.e.checkpoint().unwrap();
            }
            if r.one_in(2) {
                copy_files(&b.dir.at("brain"), &killed);
                let e = open(&killed);
                assert!(e.finish_purges(Duration::from_secs(5)).unwrap());
                assert_eq!(times_in(&killed, SECRET), 0, "seed {seed}, step {step}");
                kills += 1;
            }
        }
        assert!(b.e.finish_purges(Duration::from_secs(5)).unwrap());
        assert_eq!(times_in(&b.dir.at("brain"), SECRET), 0, "seed {seed}");
        if has_backup {
            let to = b.dir.at("restored");
            restored(&b, &backup, &to);
            assert_eq!(times_in(&to, SECRET), 0, "seed {seed}: restored");
            from_backups += 1;
        }
    }
    println!("{was_there} times in the files before, {from_backups} restores, {kills} kills");
    assert!(
        was_there > 1000 && from_backups > 30 && kills > 100,
        "control"
    );
}

/// A fact that is withdrawn can still be in a backup. Its purge finds none here, and it's still purged there. Nobody saves these words again.
#[test]
fn a_purge_of_a_fact_counts_in_a_backup_also_if_it_was_withdrawn_before() {
    for withdrawn in [false, true] {
        let b = Brain::new("withdrawn");
        b.go(put("p", json!({})));
        let f = b.go(fact(Some("p"), Some("p"), SECRET));
        let other = b.go(fact(Some("p"), Some("p"), "another"));
        let backup = b.dir.at("backup.redb");
        b.e.store.backup(&backup).unwrap();
        let (source, subject, text) = ("s".to_owned(), "p".to_owned(), SECRET.to_owned());
        if withdrawn {
            b.save(&Change::WithdrawFact {
                source: source.clone(),
                subject: subject.clone(),
                text: text.clone(),
            });
        }
        let done = b.save(&Change::PurgeFact {
            source,
            subject,
            text,
        });
        assert_eq!(done["facts"], usize::from(!withdrawn));
        assert!(b.e.finish_purges(Duration::from_secs(5)).unwrap());
        let to = b.dir.at("restored");
        let r = restored(&b, &backup, &to);
        assert_eq!(r.purged_again, 1);
        let e = open(&to);
        let v = e.store.snapshot().unwrap();
        let there = [f, other].map(|f| v.unchecked().get::<Fact>(f, 0).unwrap().is_some());
        assert_eq!(there, [false, true]);
        assert_eq!(times_in(&to, SECRET), 0);
        for e in [&b.e, &e] {
            let again = e.commit(&fact(Some("p"), Some("p"), SECRET), None);
            assert!(matches!(again, Err(Error::Refused(w)) if w == "fact_withdrawn"));
        }
    }
}

/// A person can be called by the page's name, by the last part of it, or by a name the page had. It's the same person.
#[test]
fn a_purge_of_a_fact_finds_it_whatever_the_person_is_called() {
    let names = ["people/carol", "carol", "people/carol-example"];
    for said in names {
        for purged in names {
            let b = Brain::new("called");
            b.go(put("people/carol", json!({})));
            b.go(put("people/dave", json!({})));
            if said == names[2] {
                b.go(rename(names[0], names[2]));
            }
            let f = b.go(fact(None, Some(said), SECRET));
            let of_dave = b.go(fact(None, Some("people/dave"), SECRET));
            let backup = b.dir.at("backup.redb");
            b.e.store.backup(&backup).unwrap();
            if said != names[2] && purged == names[2] {
                b.go(rename(names[0], names[2]));
            }
            let done = b.save(&Change::PurgeFact {
                source: "s".into(),
                subject: purged.into(),
                text: SECRET.to_uppercase(),
            });
            assert_eq!(done["facts"], 1, "{said}, {purged}");
            assert!(b.e.finish_purges(Duration::from_secs(5)).unwrap());
            let to = b.dir.at("restored");
            let r = restored(&b, &backup, &to);
            assert_eq!(r.purged_again, 1);
            let e = open(&to);
            for e in [&b.e, &e] {
                let v = e.store.snapshot().unwrap();
                let there =
                    [f, of_dave].map(|f| v.unchecked().get::<Fact>(f, 0).unwrap().is_some());
                assert_eq!(there, [false, true], "{said}, {purged}");
                // Nobody can say who a bare name without a page is.
                for again in [said, purged, "people/carol", "carol", "erin"] {
                    let again = e.commit(&fact(None, Some(again), SECRET), None);
                    assert!(matches!(again, Err(Error::Refused(w)) if w == "fact_withdrawn"));
                }
                let other = e.commit(&fact(None, Some("people/dave"), SECRET), None);
                assert!(other.is_ok());
            }
        }
    }
}

/// The person's page was deleted and made anew. What was said about the old one is about the same person.
#[test]
fn a_purge_of_a_fact_takes_it_from_the_deleted_page_of_that_name_too() {
    let b = Brain::with_people("anew");
    let old = b.go(put("people/carol", json!({})));
    let f = b.go(fact(None, Some("carol"), SECRET));
    let backup = b.dir.at("backup.redb");
    b.e.store.backup(&backup).unwrap();
    b.go(delete("people/carol"));
    b.go(put("people/carol", json!({})));
    let done = b.save(&Change::PurgeFact {
        source: "s".into(),
        subject: "carol".into(),
        text: SECRET.into(),
    });
    assert_eq!(done["facts"], 1);
    assert!(b.e.finish_purges(Duration::from_secs(5)).unwrap());
    let to = b.dir.at("restored");
    restored(&b, &backup, &to);
    let v = open(&to);
    let v = v.store.snapshot().unwrap();
    assert!(v.unchecked().get::<Fact>(f, 0).unwrap().is_none());
    assert!(v.unchecked().get::<Page>(old, 0).unwrap().is_some());
    assert_eq!(
        times_in(&b.dir.at("brain"), SECRET) + times_in(&to, SECRET),
        0
    );
}

/// Two people, and one has the name now that the other had. What is said about the other stays, here and in a restored brain.
#[test]
fn a_purge_of_a_fact_leaves_the_same_words_about_who_had_the_name_before() {
    for renamed_before_the_backup in [true, false] {
        let b = Brain::with_people("had-the-name");
        b.go(put("people/carol", json!({})));
        let first = b.go(fact(None, Some("carol"), SECRET));
        let rename_first = || {
            b.go(rename("people/carol", "people/carol-example"));
        };
        if renamed_before_the_backup {
            rename_first();
        }
        let backup = b.dir.at("backup.redb");
        b.e.store.backup(&backup).unwrap();
        if !renamed_before_the_backup {
            rename_first();
        }
        b.go(put("people/carol", json!({})));
        let second = b.go(fact(None, Some("carol"), SECRET));
        let done = b.save(&Change::PurgeFact {
            source: "s".into(),
            subject: "people/carol".into(),
            text: SECRET.into(),
        });
        assert_eq!(done["facts"], 1);
        assert!(b.e.finish_purges(Duration::from_secs(5)).unwrap());
        let to = b.dir.at("restored");
        restored(&b, &backup, &to);
        for e in [&b.e, &open(&to)] {
            let v = e.store.snapshot().unwrap();
            let there = [first, second].map(|f| v.unchecked().get::<Fact>(f, 0).unwrap().is_some());
            assert_eq!(there, [true, false], "{renamed_before_the_backup}");
        }
    }
}

/// Which facts a purge takes depends on the pages there were, so a restore repeats purges in their order.
#[test]
fn a_restore_repeats_purges_in_their_order() {
    for n in 0..8 {
        let b = Brain::new(&format!("in-order-{n}"));
        let page = b.go(put("people/carol", json!({})));
        let f = b.go(fact(None, Some("carol"), SECRET));
        let backup = b.dir.at("backup.redb");
        b.e.store.backup(&backup).unwrap();
        // From here on `carol` can be a company as well.
        b.save(&purge(page));
        let done = b.save(&Change::PurgeFact {
            source: "s".into(),
            subject: "companies/carol".into(),
            text: SECRET.into(),
        });
        assert_eq!(done["facts"], 1);
        assert!(b.e.finish_purges(Duration::from_secs(5)).unwrap());
        let to = b.dir.at("restored");
        restored(&b, &backup, &to);
        let e = open(&to);
        let left = e.store.snapshot().unwrap().unchecked().get::<Fact>(f, 0);
        assert!(left.unwrap().is_none(), "{n}");
    }
}

/// The copy reads the page from a snapshot, and what that can see isn't overwritten. The list has the purge by the time somebody restores.
#[test]
fn a_purge_while_a_backup_is_being_made_is_finished_after_that() {
    let b = Brain::new("meanwhile");
    let backup = b.dir.at("backup.redb");
    for n in 0..2000 {
        b.go(put_text(&format!("p{n}"), json!({}), &"filler ".repeat(40)));
    }
    let (mut waited, stop) = (0, Duration::from_millis(1));
    for round in 0..200 {
        // On a slow disk the backup can be finished before the purge is saved, each of the first twelve times. Then it goes on until one isn't.
        if round >= 12 && waited > 0 {
            break;
        }
        let m = b.go(page_with(&format!("m{round}"), SECRET));
        let made = AtomicBool::new(false);
        std::thread::scope(|s| {
            s.spawn(|| {
                b.e.store.backup(&backup).unwrap();
                made.store(true, Relaxed);
            });
            std::thread::sleep(Duration::from_millis(round % 12 * 3));
            b.save(&purge(m));
            while !b.e.finish_purges(stop).unwrap() {
                waited += u32::from(!made.load(Relaxed));
                std::thread::sleep(Duration::from_millis(2));
            }
        });
        let to = b.dir.at(&format!("restored-{round}"));
        restored(&b, &backup, &to);
        assert!(!there(&open(&to), m), "round {round}");
    }
    println!("{waited} times it waited for a backup");
    assert!(waited > 0, "control");
}

/// A page was made from the purged one, and facts, entries, takes and links on a third were made from that. They hold its words as well.
#[test]
fn what_was_made_from_a_page_made_from_the_purged_one_goes_too() {
    let b = Brain::new("two-steps");
    b.go(put("target", json!({})));
    let m = b.go(page_with("m", SECRET));
    let next = b.go(by_job(page_with("next", SECRET), &["m"]));
    let mut c = page_with("list", "a list");
    if let Change::PutPage { links, entries, .. } = &mut c {
        for from in ["next", "target"] {
            let link = Link {
                context: format!("from {from}"),
                stated_on: from.into(),
                ..Link::default()
            };
            links.push(("target".into(), link));
            entries.push(TimelineEntry {
                summary: format!("from {from}"),
                taken_from: vec![origin(from)],
                ..TimelineEntry::default()
            });
        }
    }
    let list = b.go(c);
    let from = |from: &str| Take {
        claim: format!("from {from}"),
        holder: "world".into(),
        active: true,
        taken_from: vec![origin(from)],
        ..Take::default()
    };
    b.go(Change::PutTakes {
        source: "s".into(),
        slug: "list".into(),
        takes: ["next", "target"].map(from).into(),
    });
    let facts = ["next", "target"].map(|o| {
        b.go(Change::PutFact {
            fact: Fact {
                source: "s".into(),
                text: format!("from {o}"),
                taken_from: vec![origin(o)],
                ..Fact::default()
            },
            page: Some("list".into()),
            about: None,
        })
    });
    let left = || {
        let (v, me) = (b.now(), Caller::local());
        let facts = facts.map(|f| v.unchecked().get::<Fact>(f, 0).unwrap().is_some());
        [
            v.read_links(&me, list, Way::From, &[], 9)
                .unwrap()
                .items
                .len(),
            v.read_entries(&me, list).unwrap().len(),
            v.read_takes(&me, list).unwrap().len(),
            facts.iter().filter(|there| **there).count(),
        ]
    };
    assert_eq!(left(), [2; 4]);
    assert_eq!(b.save(&purge(m))["deleted"], json!([next]));
    assert_eq!(left(), [1; 4]);
    assert!(
        b.now()
            .unchecked()
            .get::<Fact>(facts[1], 0)
            .unwrap()
            .is_some()
    );
}

/// Somebody may write the same again. But another copy of the notes, which still has it, doesn't bring it back, whatever became of its spaces.
#[test]
fn an_import_leaves_out_what_was_purged() {
    let text = "# Title\n\n  first line\nsecond  line\n";
    let other = [
        text.to_owned(),
        format!("   {text}"),
        format!("\t\t{text}"),
        format!("\n{text}\n\n"),
        text.replace("  first", "\tfirst"),
        text.replace("  first", "first"),
        text.replace('\n', "\r\n"),
        text.trim_end().to_owned(),
    ];
    let import = |slug: &str, text: &str| Change::Import(Box::new(put_text(slug, json!({}), text)));
    for older in [false, true] {
        for deleted in [false, true] {
            let b = Brain::new("import");
            b.save(&import("m", text));
            if older {
                b.go(put_text("m", json!({}), "later text"));
            }
            let m = page_of(&b.e, "m");
            if deleted {
                b.go(delete("m"));
            }
            b.save(&import("m", text));
            let m = if deleted {
                b.save(&purge(m));
                page_of(&b.e, "m")
            } else {
                m
            };
            b.save(&purge(m));
            for t in &other {
                assert_eq!(b.refused(&import("m", t)), "page_purged", "{t:?}");
            }
            b.save(&import("m", "another text"));
            b.save(&import("n", "first line"));
            b.save(&put_text("m", json!({}), text));
            assert!(there(&b.e, page_of(&b.e, "m")));
        }
    }
}

/// Only a save of a page can come from another copy of the notes.
#[test]
fn an_import_holds_a_page_and_nothing_else() {
    let b = Brain::new("wrapped");
    let import = |c: Change| Change::Import(Box::new(c));
    let m = b.go(put_text("m", json!({}), SECRET));
    for c in [delete("m"), purge(m), fact(Some("m"), None, "f")] {
        assert_eq!(b.refused(&import(c)), "not_a_page");
    }
    b.save(&purge(m));
    let c = import(put_text("m", json!({}), SECRET));
    assert_eq!(b.refused(&c), "page_purged");
    assert_eq!(b.refused(&import(c)), "page_purged");
}

/// The page that a job made from it is deleted along with it. Another copy of the notes, which still has that page or an older text of it, doesn't
/// bring it back either.
#[test]
fn an_import_leaves_out_what_was_deleted_along_with_a_purged_page() {
    let import = |slug: &str, text: &str| Change::Import(Box::new(put_text(slug, json!({}), text)));
    for deleted in [false, true] {
        let b = Brain::new("import-made");
        let m = b.go(put("m", json!({})));
        b.go(by_job(put_text("next", json!({}), "older words"), &["m"]));
        b.go(by_job(put_text("next", json!({}), "newer words"), &["m"]));
        if deleted {
            b.go(delete("next"));
        }
        b.save(&purge(m));
        for text in ["older words", " newer  words\n"] {
            assert_eq!(b.refused(&import("next", text)), "page_purged", "{text:?}");
        }
        b.save(&import("next", "other words"));
    }
}

/// A job once wrote into a person's page, from `m`. The purge of `m` deletes it, as it may hold words of `m`, but destroys nothing the person wrote: the
/// owner can read the text on the machine and save it as a new page. A fact on it stays with it, out of every answer.
#[test]
fn a_purge_destroys_nothing_a_person_wrote_on_a_page_a_job_wrote_into() {
    let b = Brain::with_people("own-words");
    let m = b.go(put("m", json!({})));
    b.go(put_text("diary", private(), "my own words, one"));
    b.go(by_job(
        put_text("diary", json!({}), "with a line from m"),
        &["m"],
    ));
    let diary = b.go(put_text("diary", json!({}), "my own words, two"));
    let own = b.go(fact(Some("diary"), None, "said by a person"));
    let mut c = fact(Some("diary"), None, "a line from m");
    if let Change::PutFact { fact, .. } = &mut c {
        fact.taken_from = vec![origin("m")];
    }
    let from_it = b.go(c);
    let who = each(|w| b.sees(w, diary));
    assert_eq!(who, [false, false, true], "control");
    assert_eq!(b.save(&purge(m))["deleted"], json!([diary]));
    assert_eq!(
        b.refused(&common::restore(diary)),
        "made_from_a_purged_page"
    );
    assert!(b.e.finish_purges(Duration::from_secs(5)).unwrap());
    let kept = |f: u64| b.now().unchecked().get::<Fact>(f, 0).unwrap().is_some();
    assert!(kept(own) && !kept(from_it));
    assert!(b.now().read_fact(&Caller::local(), own).unwrap().is_none());
    let text = b.now().unchecked().get::<Body>(diary, 0).unwrap().unwrap();
    assert_eq!(text.truth, "my own words, two");
    let new = b.go(put_text("diary", json!({}), &text.truth));
    assert_ne!(new, diary);
    assert_eq!(each(|w| b.sees(w, new)), who);
    let again = b.go(fact(Some("diary"), None, "said by a person"));
    assert_eq!(each(|w| b.reads_fact(w, again)), who);
}

/// An importer that knows no hash leaves it empty. That names no text.
#[test]
fn an_import_without_a_hash_is_refused_only_for_its_words() {
    let b = Brain::new("no-hash");
    let without = |slug: &str, text: &str| {
        let mut c = put_text(slug, json!({}), text);
        if let Change::PutPage { page, .. } = &mut c {
            page.content_hash = String::new();
        }
        Change::Import(Box::new(c))
    };
    let m = b.go(without("m", "one"));
    b.save(&purge(m));
    assert_eq!(b.refused(&without("m", " one ")), "page_purged");
    b.save(&without("n", "two"));
}

/// With the brain's list as it is now.
fn restored(b: &Brain, backup: &Path, to: &Path) -> Restored {
    let r = restore(backup, to, &b.e.store.purges().unwrap(), &Arc::default()).unwrap();
    assert!(r.list_was_whole);
    r
}

/// Through a link as well. The brain goes on as it was.
#[test]
fn a_backup_into_a_folder_that_holds_a_brain_is_refused() {
    let b = Brain::new("into-itself");
    let page = b.go(put("m", json!({})));
    let link = b.dir.at("link");
    std::os::unix::fs::symlink(b.dir.at("brain"), &link).unwrap();
    for folder in [b.dir.at("brain"), link] {
        for file in ["records.redb", "saves-a", "lock", "backup.redb"] {
            let e = b.e.store.backup(&folder.join(file)).unwrap_err();
            assert!(e.to_string().contains("backup_into_a_brain"), "{e}");
        }
    }
    drop(b.e);
    assert!(there(&open(&b.dir.at("brain")), page));
}

/// What was on the page or taken from it goes with it, also from a backup.
#[test]
fn facts_links_entries_and_takes_of_a_purged_page_do_not_come_back_from_a_backup() {
    let b = Brain::with_people("items");
    let full = |slug: &str, fields, taken_from: Vec<Origin>, words: &str| {
        let mut c = put_text(slug, fields, words);
        if let Change::PutPage {
            links,
            entries,
            page,
            ..
        } = &mut c
        {
            page.revision = "1".into();
            let link = Link {
                context: words.into(),
                stated_on: taken_from.first().map_or(String::new(), |o| o.slug.clone()),
                ..Link::default()
            };
            links.push(("target".into(), link));
            entries.push(TimelineEntry {
                summary: words.into(),
                taken_from: taken_from.clone(),
                ..TimelineEntry::default()
            });
        }
        let take = Take {
            claim: words.into(),
            holder: "world".into(),
            active: true,
            taken_from,
            ..Take::default()
        };
        let takes = Change::PutTakes {
            source: "s".into(),
            slug: slug.into(),
            takes: vec![take],
        };
        (b.go(c), b.go(takes)).0
    };
    let t = b.go(put("target", json!({})));
    let m = full("m", private(), vec![], SECRET);
    let on = b.go(fact(Some("m"), Some("target"), SECRET));
    let other = full("other", json!({}), vec![origin("m")], "taken from it");
    let both = b.go(Change::PutFact {
        fact: Fact {
            source: "s".into(),
            text: "in two places".into(),
            visibility: "world".into(),
            taken_from: vec![origin("m")],
            ..Fact::default()
        },
        page: Some("other".into()),
        about: None,
    });
    let own = full("own", json!({}), vec![], "its own");
    let count = |e: &Engine, who: &str| {
        let (v, c) = (e.store.snapshot().unwrap(), Caller::member(who));
        let links = v.read_links(&c, t, Way::To, &[], 9).unwrap().items.len();
        let of = |p| {
            let takes = v.read_takes(&c, p).unwrap().len();
            v.read_entries(&c, p).unwrap().len() + takes
        };
        let facts = [on, both].map(|f| v.read_fact(&c, f).unwrap().is_some());
        (links, [m, other, own].map(of), facts)
    };
    assert_eq!(count(&b.e, "owner"), (3, [2, 2, 2], [true, true]));
    assert_eq!(count(&b.e, "bob"), (1, [0, 2, 2], [false, true]));
    let backup = b.dir.at("backup.redb");
    b.e.store.backup(&backup).unwrap();
    assert!(times_in(&b.dir.0, SECRET) > 0, "a backup is a backup");
    b.save(&purge(m));
    assert!(b.e.finish_purges(Duration::from_secs(5)).unwrap());
    let to = b.dir.at("restored");
    assert_eq!(restored(&b, &backup, &to).purged_again, 1);
    let e = open(&to);
    for e in [&b.e, &e] {
        for who in ["owner", "bob"] {
            assert_eq!(count(e, who), (1, [0, 0, 2], [false, false]));
        }
    }
    drop(e);
    assert_eq!(
        times_in(&to, SECRET) + times_in(&b.dir.at("brain"), SECRET),
        0
    );
}

/// Where something is written doesn't matter, nor whether it was taken from another page as well.
#[test]
fn what_was_taken_from_a_purged_page_goes_wherever_it_is_written() {
    let from = |slugs: &[&str]| -> Vec<Origin> { slugs.iter().map(|s| origin(s)).collect() };
    let b = Brain::new("taken");
    let m = b.go(put("m", json!({})));
    b.go(put("n", json!({})));
    b.go(put("list", json!({})));
    let t = b.go(put("target", json!({})));
    let all: [(&str, &[&str]); 3] = [("m", &["m"]), ("both", &["n", "m"]), ("n", &["n"])];
    let words = |name: &str| format!("{SECRET}, {name}");
    let mut c = page_with("prices", "prices");
    if let Change::PutPage { links, entries, .. } = &mut c {
        for (name, o) in all {
            entries.push(TimelineEntry {
                summary: words(name),
                taken_from: from(o),
                ..TimelineEntry::default()
            });
            let link = Link {
                context: format!("a link, {name}"),
                stated_on: o[0].into(),
                ..Link::default()
            };
            links.push(("target".into(), link));
        }
    }
    let on = b.go(c);
    let takes = all.map(|(name, o)| Take {
        claim: words(name),
        holder: "world".into(),
        active: true,
        taken_from: from(o),
        ..Take::default()
    });
    b.go(Change::PutTakes {
        source: "s".into(),
        slug: "prices".into(),
        takes: takes.into(),
    });
    let facts = all.map(|(name, o)| {
        b.go(Change::PutFact {
            fact: Fact {
                source: "s".into(),
                text: words(name),
                visibility: "world".into(),
                taken_from: from(o),
                ..Fact::default()
            },
            page: Some("prices".into()),
            about: Some("target".into()),
        })
    });
    let left = |e: &Engine| {
        let (v, c) = (e.store.snapshot().unwrap(), Caller::local());
        let name = |s: String| s.rsplit(' ').next().unwrap().to_owned();
        let links = v.read_links(&c, t, Way::To, &[], 9).unwrap().items;
        [
            (v.read_facts(&c, t, 9).unwrap().items.into_iter())
                .map(|f| name(f.1.text))
                .collect::<Vec<_>>(),
            (v.read_entries(&c, on).unwrap().into_iter())
                .map(|e| name(e.summary))
                .collect(),
            (v.read_takes(&c, on).unwrap().into_iter())
                .map(|t| name(t.claim))
                .collect(),
            links.into_iter().map(|l| name(l.1.context)).collect(),
        ]
    };
    assert_eq!(left(&b.e), [["m", "both", "n"]; 4]);
    let backup = b.dir.at("backup.redb");
    b.e.store.backup(&backup).unwrap();
    assert!(times_in(&b.dir.at("brain"), &words("both")) > 0, "control");
    assert_eq!(b.save(&purge(m))["deleted"], json!([]));
    assert!(b.e.finish_purges(Duration::from_secs(5)).unwrap());
    let to = b.dir.at("restored");
    let again = restored(&b, &backup, &to);
    assert_eq!((again.purged_again, again.deleted), (1, vec![]));
    let e = open(&to);
    for (e, dir) in [(&b.e, b.dir.at("brain")), (&e, to)] {
        let [f, entries, takes, links] = left(e);
        assert_eq!([f, entries, takes], [["n"]; 3]);
        // A link names one page it's from.
        assert_eq!(links, ["both", "n"]);
        assert!(!there(e, m) && there(e, on));
        let v = e.store.snapshot().unwrap();
        let gone = facts.map(|f| v.unchecked().get::<Fact>(f, 0).unwrap().is_none());
        assert_eq!(gone, [true, true, false]);
        assert_eq!(times_in(&dir, &words("m")), 0);
        assert!(times_in(&dir, &words("n")) > 0, "control");
    }
}

/// As in shipped GBrain, those that one of the brain's own jobs wrote, also if they were deleted before. Nothing brings their text back, and written
/// again they are new pages with the same readers. What a person wrote stays.
#[test]
fn pages_the_brain_made_from_a_purged_page_are_deleted_and_stay_deleted() {
    for closed in [false, true] {
        let b = Brain::with_people("made-from");
        let m = b.go(put("m", json!({})));
        b.go(put("n", json!({})));
        let plain = |slug: &str| put(slug, json!({}));
        let mine = |slug: &str| put(slug, if closed { private() } else { json!({}) });
        let next = b.go(by_job(mine("next"), &["m"]));
        let last = b.go(by_job(mine("last"), &["next"]));
        let both = b.go(by_job(mine("both"), &["n", "m"]));
        // Changed since, by a person and by another job.
        let edited = b.go(by_job(mine("edited"), &["m"]));
        b.go(put_text("edited", json!({}), "other words"));
        let anew = b.go(by_job(mine("anew"), &["m"]));
        b.go(by_job(put_text("anew", json!({}), "from n"), &["n"]));
        let made = [next, last, both, edited, anew];
        // Of these, a person wrote each, whatever it names.
        let names_it = put("names-it", json!({ "derived_from": "m" }));
        let mut links_to_it = plain("links-to-it");
        if let Change::PutPage { links, .. } = &mut links_to_it {
            links.push(("m".into(), Link::default()));
        }
        let same_words = put_text("same-words", json!({}), "the text of m");
        let kept = [
            names_it,
            links_to_it,
            same_words,
            by_job(plain("of-n"), &["n"]),
        ];
        let kept = kept.map(|c| b.go(c));
        // A new page under the name of a deleted one that was made from it.
        let before_it = b.go(by_job(plain("again"), &["m"]));
        b.go(delete("again"));
        let again = b.go(put_text("again", json!({}), "written by a person"));
        let there_now = |e: &Engine| {
            let v = e.store.snapshot().unwrap();
            let local = Caller::local();
            let reads = |p: &u64| v.read_page(&local, *p).unwrap().is_some();
            let all = made.iter().chain(&kept).chain([&again]);
            all.map(reads).collect::<Vec<_>>()
        };
        let who = |e: &Engine| made.map(|p| each(|w| sees(e, w, p)));
        let before = who(&b.e);
        assert_eq!(before, [[!closed, !closed, true]; 5]);
        let backup = b.dir.at("backup.redb");
        b.e.store.backup(&backup).unwrap();

        // Also the one that was deleted before, which nobody can restore from now on.
        let deleted = |mut all: Vec<u64>| {
            all.sort_unstable();
            assert_eq!(all, [&made[..], &[before_it]].concat());
        };
        deleted(numbers(&b.save(&purge(m))["deleted"]));
        assert!(b.e.finish_purges(Duration::from_secs(5)).unwrap());
        let to = b.dir.at("restored");
        let known = restored(&b, &backup, &to);
        deleted(known.deleted);
        for e in [&b.e, &open(&to)] {
            assert_eq!(there_now(e), [[false; 5], [true; 5]].concat());
            assert_eq!(who(e), [[false; 3]; 5]);
            e.commit(&delete("again"), None).unwrap();
            for p in made.into_iter().chain([before_it]) {
                let why = e.commit(&common::restore(p), None).unwrap_err();
                assert!(matches!(why, Error::Refused(w) if w == "made_from_a_purged_page"));
            }
            for (name, was) in ["next", "last", "both", "edited", "anew"]
                .iter()
                .zip(before)
            {
                let new = e.commit(&put(name, json!({})), None).unwrap();
                let new = new["page"].as_u64().unwrap();
                assert!(!made.contains(&new));
                assert_eq!(each(|w| sees(e, w, new)), was, "{name}");
            }
        }
    }
}

/// The purged page had a name that another page has now, or had before.
#[test]
fn a_purge_leaves_what_was_made_from_another_page_of_the_same_name() {
    for old_first in [true, false] {
        let b = Brain::new("same-name");
        let first = b.go(put("m", json!({})));
        let made = || by_job(put("made", json!({})), &["m"]);
        let of_first = b.go(made());
        let first_fact = b.go(fact(Some("m"), None, "from the first"));
        b.go(rename("made", "made-first"));
        b.go(delete("m"));
        let second = b.go(put("m", json!({})));
        let of_second = b.go(made());
        let second_fact = b.go(fact(Some("m"), None, "from the second"));
        let (page, from_it, others) = if old_first {
            (first, (of_first, first_fact), (of_second, second_fact))
        } else {
            (second, (of_second, second_fact), (of_first, first_fact))
        };
        assert_eq!(b.save(&purge(page))["deleted"], json!([from_it.0]));
        let v = b.now();
        let has = |f| v.unchecked().get::<Fact>(f, 0).unwrap().is_some();
        assert_eq!((has(from_it.1), has(others.1)), (false, true));
        assert!(b.reads(&Caller::local(), others.0));
    }
}

/// Somebody said it on their own, so the purge of the page it is about leaves it, private or not. Shipped GBrain does the same.
#[test]
fn a_fact_that_is_only_about_a_purged_page_stays_and_stays_as_closed() {
    for closed in [false, true] {
        let b = Brain::with_people("only-about");
        let m = b.go(put("people/m", json!({})));
        let mut c = fact(None, Some("m"), "a fact");
        if let Change::PutFact { fact, .. } = &mut c {
            fact.visibility = if closed { "private" } else { "world" }.into();
        }
        let f = b.go(c);
        let who = || each(|w| b.reads_fact(w, f));
        let about = |p| b.now().read_facts(&Caller::local(), p, 9).unwrap().items;
        assert_eq!((who(), about(m).len()), ([!closed, !closed, true], 1));
        b.save(&purge(m));
        assert_eq!(who(), [!closed, !closed, true]);
        let new = b.go(put("people/m", json!({})));
        assert_eq!(about(new).len(), 1, "it's about the next of that name");
    }
}

/// A fact that says where it was read, but not that it was made from that page: a purge there doesn't take it from the page it's kept on.
#[test]
fn a_fact_that_was_only_read_from_a_purged_page_stays() {
    let b = Brain::new("only-read");
    let (m, _) = (b.go(put("m", json!({}))), b.go(put("n", json!({}))));
    let [made, read] = [false, true].map(|stays| {
        let mut c = fact(Some("n"), None, "a fact");
        if let Change::PutFact { fact, .. } = &mut c {
            fact.taken_from = vec![Origin {
                stays,
                ..origin("m")
            }];
        }
        b.go(c)
    });
    let there = || [made, read].map(|f| b.now().read_fact(&Caller::local(), f).unwrap().is_some());
    assert_eq!(there(), [true, true]);
    b.go(delete("m"));
    assert_eq!(there(), [false, false], "hidden with the page");
    b.save(&purge(m));
    assert_eq!(there(), [false, true]);
}

/// Two brains, each in a process of its own, may be set to back up to one file. A backup that was made can be restored at once.
#[test]
fn two_brains_that_back_up_to_one_place_at_once_leave_a_whole_backup() {
    let (io, dir) = (Arc::default(), Dir::new("one-place"));
    let backup = dir.at("backup.redb");
    let brains = ["one", "two"].map(|name| open(&dir.at(name)));
    for (e, n) in brains.iter().zip([200, 300]) {
        for p in 0..n {
            e.commit(&put(&format!("p{p}"), json!({})), None).unwrap();
        }
    }
    let mut busy = 0;
    for round in 0..50 {
        let start = std::sync::Barrier::new(2);
        let made: usize = std::thread::scope(|s| {
            let one = |e| {
                let (start, backup) = (&start, &backup);
                s.spawn(move || {
                    let e: &Engine = e;
                    start.wait();
                    match e.store.backup(backup) {
                        Ok(()) => 1,
                        Err(e) => {
                            assert!(e.to_string().contains("backup_busy"), "{e}");
                            0
                        }
                    }
                })
            };
            let all = brains.each_ref().map(one);
            all.into_iter().map(|t| t.join().unwrap()).sum()
        });
        assert!(made > 0, "neither was made");
        busy += 2 - made;
        let to = dir.at(&format!("restored-{round}"));
        restore(&backup, &to, &[], &io).unwrap();
        let n = pages(&open(&to)).len();
        assert!(n == 200 || n == 300, "{n} pages");
    }
    println!("{busy} times one was refused");
    assert!(busy > 0, "control");
}

/// Every page by the name it has on lists.
fn pages(e: &Engine) -> BTreeMap<String, u64> {
    let mut all = BTreeMap::new();
    let v = e.store.snapshot().unwrap();
    let add = |id, _, p: Page| {
        all.insert(p.uid, id);
        Ok(true)
    };
    v.unchecked().scan((0, 0), None, add).unwrap();
    all
}

/// Brains made from the backups of others, with the list of the brain that made the backup, of another one, or an older one. The new brain has a list of
/// its own, which holds both, so what was purged once stays away from every brain that is made from it later.
#[test]
fn a_restore_leaves_out_what_its_list_says_and_nothing_else() {
    let env = |name: &str, d: u64| std::env::var(name).map_or(d, |v| v.parse().unwrap());
    let (mut restores, mut again, mut not_whole) = (0, 0, 0);
    for seed in 0..env("SEEDS", 40) {
        let (dir, r) = (
            Dir::new(&format!("restores-{seed}")),
            &mut Random::new(seed),
        );
        let mut brains = vec![open(&dir.at("brain0"))];
        let mut lists: Vec<Vec<Purge>> = vec![Vec::new()];
        // Who made the backup at each place, what is in it, and what had been purged by then.
        let mut made: BTreeMap<usize, (usize, BTreeSet<String>, Vec<Purge>)> = BTreeMap::new();
        for step in 0..60 {
            let (b, place) = (r.below(brains.len()), r.below(3));
            let backup = dir.at(&format!("backup{place}.redb"));
            match r.below(12) {
                0..=3 => {
                    let c = put(&format!("p{seed}-{step}"), json!({}));
                    brains[b].commit(&c, None).unwrap();
                }
                4..=6 => {
                    let all: Vec<(String, u64)> = pages(&brains[b]).into_iter().collect();
                    if !all.is_empty() {
                        let (uid, id) = r.pick(&all).clone();
                        brains[b].commit(&purge(id), None).unwrap();
                        let list = brains[b].store.purges().unwrap();
                        assert_eq!(list.last().unwrap().uid, uid);
                        lists.push(list);
                    }
                }
                7 | 8 => {
                    let has = pages(&brains[b]).into_keys().collect();
                    brains[b].store.backup(&backup).unwrap();
                    made.insert(place, (b, has, brains[b].store.purges().unwrap()));
                }
                _ => {
                    let Some((maker, has, had)) = made.get(&place) else {
                        continue;
                    };
                    let list = if r.one_in(2) {
                        brains[*maker].store.purges().unwrap()
                    } else {
                        r.pick(&lists).clone()
                    };
                    let to = dir.at(&format!("brain{step}"));
                    let how = restore(&backup, &to, &list, &Arc::default()).unwrap();
                    let what = format!("seed {seed} step {step}: {how:?}");
                    let e = open(&to);
                    let on_it: BTreeSet<&String> = list.iter().map(|p| &p.uid).collect();
                    let mut left = has.clone();
                    left.retain(|uid| !on_it.contains(uid));
                    let there: BTreeSet<String> = pages(&e).into_keys().collect();
                    assert_eq!(there, left, "{what}");
                    assert_eq!(how.purged_again, has.len() - left.len(), "{what}");
                    let whole = had.iter().all(|p| list.contains(p));
                    assert_eq!(how.list_was_whole, whole, "{what}");
                    let new = list.iter().filter(|p| !had.contains(p));
                    let both: Vec<Purge> = had.iter().chain(new).cloned().collect();
                    assert_eq!(e.store.purges().unwrap(), both, "{what}");
                    assert!(e.store.purges_finished().unwrap(), "{what}");
                    restores += 1;
                    again += how.purged_again;
                    not_whole += usize::from(!whole);
                    brains.push(e);
                }
            }
        }
    }
    println!(
        "{restores} restores, {again} pages purged again, {not_whole} with a list that lacked some"
    );
    assert!(restores > 100 && again > 50 && not_whole > 10, "control");
}
