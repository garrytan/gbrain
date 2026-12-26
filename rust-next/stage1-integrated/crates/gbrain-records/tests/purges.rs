//! What is purged is gone from the brain's rows, doesn't come back with a restart or an import.

use common::*;
use gbrain_records::access::Caller;
use gbrain_records::engine::Engine;
use gbrain_records::rows::*;
use gbrain_records::store::{Error, Way};
use serde_json::json;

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
fn there(e: &Engine, page: u64) -> bool {
    let v = e.store.snapshot().unwrap();
    v.unchecked().get::<Page>(page, 0).unwrap().is_some()
}

/// The answer also says where the text still is, each time it's asked for.
#[test]
fn a_read_that_began_before_a_purge_does_not_give_the_page_either() {
    let b = Brain::new("open-read");
    let id = b.go(page_with("gone", SECRET));
    let old = b.now();
    assert!(old.read_page(&Caller::local(), id).unwrap().is_some());
    let still_in = json!(["git_history", "older_backups", "free_space"]);
    for _ in 0..2 {
        let answer = b.e.commit(&purge(id), Some("one purge")).unwrap();
        assert_eq!(answer["still_in"], still_in);
        assert!(old.read_page(&Caller::local(), id).unwrap().is_none());
    }
}

/// The text of a page, of its older versions, chunks, links, entries, takes and facts, of any size and between any others, saved alone or together with
/// others, and purged alone or together with others. No row holds any of it afterwards.
#[test]
fn a_purge_leaves_the_text_in_no_row() {
    let env = |name: &str, d: u64| std::env::var(name).map_or(d, |v| v.parse().unwrap());
    let (mut was_there, mut kills) = (0, 0);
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
        was_there += times_in_rows(&b.dir.at("brain"), SECRET);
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
                drop(open(&killed));
                assert_eq!(
                    times_in_rows(&killed, SECRET),
                    0,
                    "seed {seed}, step {step}"
                );
                kills += 1;
            }
        }
        assert_eq!(times_in_rows(&b.dir.at("brain"), SECRET), 0, "seed {seed}");
    }
    println!("{was_there} times in the rows before, {kills} kills");
    assert!(was_there > 1000 && kills > 100, "control");
}

/// Its purge finds none then. Nobody saves these words again either way.
#[test]
fn a_fact_can_be_purged_also_if_it_was_withdrawn_before() {
    for withdrawn in [false, true] {
        let b = Brain::new("withdrawn");
        b.go(put("p", json!({})));
        let f = b.go(fact(Some("p"), Some("p"), SECRET));
        let other = b.go(fact(Some("p"), Some("p"), "another"));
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
        let v = b.now();
        let there = [f, other].map(|f| v.unchecked().get::<Fact>(f, 0).unwrap().is_some());
        assert_eq!(there, [false, true]);
        assert_eq!(times_in_rows(&b.dir.at("brain"), SECRET), 0);
        let again = b.refused(&fact(Some("p"), Some("p"), SECRET));
        assert_eq!(again, "fact_withdrawn");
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
            if said != names[2] && purged == names[2] {
                b.go(rename(names[0], names[2]));
            }
            let done = b.save(&Change::PurgeFact {
                source: "s".into(),
                subject: purged.into(),
                text: SECRET.to_uppercase(),
            });
            assert_eq!(done["facts"], 1, "{said}, {purged}");
            let v = b.now();
            let there = [f, of_dave].map(|f| v.unchecked().get::<Fact>(f, 0).unwrap().is_some());
            assert_eq!(there, [false, true], "{said}, {purged}");
            // Nobody can say who a bare name without a page is.
            for again in [said, purged, "people/carol", "carol", "erin"] {
                let again = b.refused(&fact(None, Some(again), SECRET));
                assert_eq!(again, "fact_withdrawn");
            }
            b.go(fact(None, Some("people/dave"), SECRET));
        }
    }
}

/// The person's page was deleted and made anew. What was said about the old one is about the same person.
#[test]
fn a_purge_of_a_fact_takes_it_from_the_deleted_page_of_that_name_too() {
    let b = Brain::with_people("anew");
    let old = b.go(put("people/carol", json!({})));
    let f = b.go(fact(None, Some("carol"), SECRET));
    b.go(delete("people/carol"));
    b.go(put("people/carol", json!({})));
    let done = b.save(&Change::PurgeFact {
        source: "s".into(),
        subject: "carol".into(),
        text: SECRET.into(),
    });
    assert_eq!(done["facts"], 1);
    let v = b.now();
    assert!(v.unchecked().get::<Fact>(f, 0).unwrap().is_none());
    assert!(v.unchecked().get::<Page>(old, 0).unwrap().is_some());
    assert_eq!(times_in_rows(&b.dir.at("brain"), SECRET), 0);
}

/// Two people, and one has the name now that the other had. What is said about the other stays.
#[test]
fn a_purge_of_a_fact_leaves_the_same_words_about_who_had_the_name_before() {
    let b = Brain::with_people("had-the-name");
    b.go(put("people/carol", json!({})));
    let first = b.go(fact(None, Some("carol"), SECRET));
    b.go(rename("people/carol", "people/carol-example"));
    b.go(put("people/carol", json!({})));
    let second = b.go(fact(None, Some("carol"), SECRET));
    let done = b.save(&Change::PurgeFact {
        source: "s".into(),
        subject: "people/carol".into(),
        text: SECRET.into(),
    });
    assert_eq!(done["facts"], 1);
    let v = b.now();
    let there = [first, second].map(|f| v.unchecked().get::<Fact>(f, 0).unwrap().is_some());
    assert_eq!(there, [true, false]);
}

/// Then `carol` can be a company as well.
#[test]
fn a_short_name_can_mean_another_page_once_the_first_is_purged() {
    let b = Brain::new("in-order");
    let page = b.go(put("people/carol", json!({})));
    let f = b.go(fact(None, Some("carol"), SECRET));
    b.save(&purge(page));
    let done = b.save(&Change::PurgeFact {
        source: "s".into(),
        subject: "companies/carol".into(),
        text: SECRET.into(),
    });
    assert_eq!(done["facts"], 1);
    let left = b.now().unchecked().get::<Fact>(f, 0).unwrap();
    assert!(left.is_none());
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

/// What was on the page or taken from it goes with it.
#[test]
fn facts_links_entries_and_takes_of_a_purged_page_go_with_it() {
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
    assert!(times_in_rows(&b.dir.at("brain"), SECRET) > 0, "control");
    b.save(&purge(m));
    for who in ["owner", "bob"] {
        assert_eq!(count(&b.e, who), (1, [0, 0, 2], [false, false]));
    }
    assert_eq!(times_in_rows(&b.dir.at("brain"), SECRET), 0);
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
    let in_rows = |name: &str| times_in_rows(&b.dir.at("brain"), &words(name));
    assert!(in_rows("both") > 0, "control");
    assert_eq!(b.save(&purge(m))["deleted"], json!([]));
    let [f, entries, takes, links] = left(&b.e);
    assert_eq!([f, entries, takes], [["n"]; 3]);
    // A link names one page it's from.
    assert_eq!(links, ["both", "n"]);
    assert!(!there(&b.e, m) && there(&b.e, on));
    let v = b.now();
    let gone = facts.map(|f| v.unchecked().get::<Fact>(f, 0).unwrap().is_none());
    assert_eq!(gone, [true, true, false]);
    assert_eq!(in_rows("m"), 0);
    assert!(in_rows("n") > 0, "control");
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
        // Also the one that was deleted before, which nobody can restore from now on.
        let deleted = |mut all: Vec<u64>| {
            all.sort_unstable();
            assert_eq!(all, [&made[..], &[before_it]].concat());
        };
        deleted(numbers(&b.save(&purge(m))["deleted"]));
        let killed = b.dir.at("killed");
        copy_files(&b.dir.at("brain"), &killed);
        for e in [&b.e, &open(&killed)] {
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
