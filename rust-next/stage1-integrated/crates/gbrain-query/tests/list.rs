//! Types and dates are arguments. The answer says how many pages they name, and whether all of them are there.

use gbrain_query::brain::Brain;
use gbrain_query::{Answer, Ask, Mode, Step};
use gbrain_records::access::Caller;
use gbrain_records::rows::{Body, Change, Chunk, Member, Page, Settings, Source};
use gbrain_steps::day::{Day, Zone};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering::Relaxed};

struct Test {
    brain: Brain,
    dir: PathBuf,
}

impl Drop for Test {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

impl Test {
    fn new() -> Self {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let dir = std::env::temp_dir().join(format!("gbrain-list-{}-{}", std::process::id(), NEXT.fetch_add(1, Relaxed)));
        let _ = std::fs::remove_dir_all(&dir);
        let brain = Brain::create(&dir, &[("m".to_owned(), 2)].into()).unwrap();
        brain.save(&Change::PutSource(Source { id: "s".into(), ..Source::default() }), &[].into()).unwrap();
        for id in ["alice", "bob"] {
            brain.save(&Change::PutMember(Member { id: id.into(), ..Member::default() }), &[].into()).unwrap();
        }
        // What is private is bob's.
        brain.save(&Change::PutSettings(Settings { owner: "bob".into() }), &[].into()).unwrap();
        Self { brain, dir }
    }

    /// Only bob reads what is in this folder from now on.
    fn hide(&self, folder: &str) {
        let mut there = Vec::new();
        self.brain.records.now().unwrap().each_page(|_, p| {
            if p.deleted_at.is_none() && p.slug.starts_with(folder) {
                there.push(p.slug);
            }
            Ok(())
        }).unwrap();
        for slug in there {
            let fields = [("visibility".to_owned(), json!("private"))].into_iter().collect();
            self.brain.save(&Change::SetFields { source: "s".into(), slug, fields }, &[].into()).unwrap();
        }
    }

    fn put(&self, slug: &str, kind: &str, mut fields: Value, chunks: &[&str]) {
        if slug.starts_with("private/") {
            fields["visibility"] = json!("private");
        }
        let text = chunks.join("\n\n");
        let change = Change::PutPage {
            page: Page {
                source: "s".into(),
                slug: slug.into(),
                kind: kind.into(),
                title: slug.rsplit('/').next().unwrap().into(),
                content_hash: text.len().to_string(),
                revision: text.len().to_string(),
                frontmatter: fields,
                ..Page::default()
            },
            body: Body { truth: text, ..Body::default() },
            chunks: chunks.iter().map(|t| Chunk { text: (*t).into(), ..Chunk::default() }).collect(),
            links: vec![],
            entries: vec![],
            expected_revision: None,
            at: "2026-01-01T00:00:00Z".into(),
        };
        let vectors = (0..chunks.len() as u32).map(|n| (n, vec![1.0, 0.5])).collect();
        self.brain.save(&change, &[("m".to_owned(), vectors)].into()).unwrap();
    }

    fn many(&self, folder: &str, kind: &str, n: u32, text: &str) {
        for i in 1..=n {
            self.put(&format!("{folder}/{kind}-{i:02}"), kind, json!({ "date": format!("2025-03-{i:02}") }), &[&format!("{text} {i}")]);
        }
    }

    fn ask(&self, ask: &Ask) -> Answer {
        self.brain.search().query(&Caller::member("alice"), ask).unwrap()
    }
}

/// No words: every page of the type.
fn every(kind: &str, limit: usize) -> Ask {
    Ask { kinds: vec![kind.into()], ..ask("", limit) }
}

fn march(ask: Ask) -> Ask {
    Ask { since: Day::parse("2025-03-01"), until: Day::parse("2025-03-31"), ..ask }
}

fn ask(text: &str, limit: usize) -> Ask {
    Ask { text: text.into(), vector: Some(vec![1.0, 0.0]), column: "m".into(), limit, ..Ask::default() }
}

/// "complete", or what is missing, with how many pages there are and how many are shown.
fn state(a: &Answer) -> (String, usize, usize) {
    let list = a.list.as_ref().expect("no list");
    assert_eq!(a.complete, Some(list.why.is_empty()));
    let why = if list.why.is_empty() { "complete".into() } else { list.why.iter().copied().collect::<Vec<_>>().join(" ") };
    (why, list.total, list.shown)
}

fn is(why: &str, total: usize, shown: usize) -> (String, usize, usize) {
    (why.into(), total, shown)
}

fn slugs(a: &Answer) -> Vec<&str> {
    a.results.iter().map(|r| r.citation.slug.as_str()).collect()
}

#[test]
fn every_page_of_a_type_comes_newest_first_and_is_counted() {
    let t = Test::new();
    t.many("food", "recipe", 12, "Stir the soup, pot");
    t.many("work", "project", 3, "Build the shed, part");
    let a = t.ask(&every("recipe", 10));
    assert_eq!((state(&a), a.list.as_ref().unwrap().set.as_str()), (is("limit", 12, 10), "readable pages of type recipe"));
    assert_eq!(state(&t.ask(&every("recipe", 12))), is("complete", 12, 12));
    assert_eq!(state(&t.ask(&Ask { offset: 10, ..every("recipe", 10) })), is("offset", 12, 2));
    let a = t.ask(&every("project", 10));
    assert_eq!((state(&a), slugs(&a)), (is("complete", 3, 3), vec!["work/project-03", "work/project-02", "work/project-01"]));
    assert_eq!((a.mode, a.finished, a.results[0].date.as_deref(), a.results[0].text.as_str()), (Mode::None, true, Some("2025-03-03"), "Build the shed, part 3"));
    let both = Ask { kinds: vec!["project".into(), "recipe".into()], ..ask("", 20) };
    assert_eq!(state(&t.ask(&both)), is("complete", 15, 15));
    // A misspelled type isn't an empty one.
    assert_eq!(state(&t.ask(&every("recipes", 10))), is("no_such_type", 0, 0));
    assert!(t.brain.search().query(&Caller::member("alice"), &ask(" ", 10)).is_err(), "nothing was asked for");
}

#[test]
fn dates_are_days_in_the_callers_zone_and_both_ends_count() {
    let t = Test::new();
    t.many("met", "meeting", 5, "We spoke about the shed, talk");
    t.put("met/late", "meeting", json!({ "date": "2025-04-01T01:00:00Z" }), &["We spoke about the fence."]);
    let days = |since: &str, until: &str, zone: i32| {
        let a = t.ask(&Ask { since: Day::parse(since), until: Day::parse(until), zone: Zone::fixed(zone), ..every("meeting", 10) });
        (a.list.unwrap().set, a.results.len())
    };
    assert_eq!(days("2025-03-02", "2025-03-04", 0), ("readable pages of type meeting dated 2025-03-02 to 2025-03-04".into(), 3));
    assert_eq!(days("2025-03-04", "", 0), ("readable pages of type meeting dated 2025-03-04 or later".into(), 3));
    assert_eq!(days("", "2025-03-01", 0), ("readable pages of type meeting dated 2025-03-01 or earlier".into(), 1));
    // One in the morning in Greenwich is still March on the American west coast.
    assert_eq!((days("2025-03-05", "2025-03-31", 0).1, days("2025-03-05", "2025-03-31", -480).1), (1, 2));
    assert_eq!(days("2025-03-04", "2025-03-01", 0).1, 0);
    // Any type, and a page that doesn't say its day: it counts by the day it was made, which is this one's first of January 2026.
    t.put("notes/when", "note", json!({}), &["No day."]);
    assert_eq!(state(&t.ask(&march(ask("", 10)))), is("complete", 5, 5));
    let a = t.ask(&Ask { since: Day::parse("2025-04-02"), ..ask("", 10) });
    assert_eq!((state(&a), slugs(&a), a.results[0].date.as_deref()), (is("complete", 1, 1), vec!["notes/when"], None));
    assert!(a.results[0].made.as_deref().is_some_and(|m| m == "2026-01-01T00:00:00Z"), "{:?}", a.results[0].made);
    assert!(a.list.unwrap().set.ends_with(" dated 2025-04-02 or later (1 without a date of their own, by the day they were made)"));
    let a = t.ask(&Ask { since: Day::parse("2025-03-05"), ..ask("", 10) });
    assert_eq!(slugs(&a), ["met/late", "met/meeting-05", "notes/when"], "those about the days asked for come first");
    assert_eq!(state(&t.ask(&march(every("meeting", 10)))), is("complete", 5, 5));
}

#[test]
fn a_search_keeps_to_the_types_and_dates_in_every_mode_and_says_what_it_left_out() {
    let t = Test::new();
    t.many("met", "meeting", 20, "We spoke about the shed, talk");
    t.many("notes", "note", 20, "The shed shed shed, note");
    t.put("met/old", "meeting", json!({ "date": "2024-03-01" }), &["The shed, the shed, the shed."]);
    for mode in [Mode::Hybrid, Mode::Keyword, Mode::Vector] {
        let a = t.ask(&march(Ask { mode, kinds: vec!["meeting".into()], ..ask("shed", 6) }));
        assert_eq!((state(&a), a.mode), (is("best_only", 20, 6), mode));
        assert!(slugs(&a).iter().all(|s| s.starts_with("met/meeting-")), "{:?}", slugs(&a));
        // Neither the words of the question nor its form ask for a type, a date or a list.
        for text in ["List every meeting about the shed in March 2025", "shed"] {
            let a = t.ask(&Ask { mode, ..ask(text, 50) });
            assert!(a.list.is_none() && a.complete.is_none() && slugs(&a).iter().any(|s| s.starts_with("notes/")), "{text}: {:?}", slugs(&a));
        }
    }
}

#[test]
fn types_and_dates_that_fit_no_page_give_an_empty_answer_that_is_finished() {
    let t = Test::new();
    t.many("met", "meeting", 5, "We spoke about the shed, talk");
    let later = |ask: Ask| Ask { since: Day::parse("2025-05-01"), ..ask };
    for mode in [Mode::Hybrid, Mode::Keyword, Mode::Vector] {
        // Without an embedding of the question nothing is missed either.
        for vector in [Some(vec![1.0, 0.0]), None] {
            let shed = || Ask { mode, vector: vector.clone(), ..ask("shed", 10) };
            let of = |kind: &str| Ask { kinds: vec![kind.into()], ..shed() };
            for (ask, why) in [(later(shed()), "complete"), (later(of("meeting")), "complete"), (of("recipe"), "no_such_type")] {
                let a = t.ask(&ask);
                assert_eq!((state(&a), a.mode, a.finished, a.degraded.len()), (is(why, 0, 0), mode, true, 0), "{ask:?}");
            }
        }
    }
}

#[test]
fn hidden_pages_change_no_count_and_no_reason() {
    let (alone, among) = (Test::new(), Test::new());
    for t in [&alone, &among] {
        if std::ptr::eq(t, &among) {
            t.many("private", "recipe", 20, "Stir the soup, pot");
            t.many("private", "meeting", 20, "The green rack has a tag, number");
            // It counts by when it was made, which is in the span without an end.
            t.put("private/when", "meeting", json!({}), &["We spoke about the fence."]);
            t.put("private/invoice", "invoice", json!({ "date": "2025-03-09" }), &["One soup."]);
            t.put("private/held", "recipe", json!({ "quarantine": true }), &["Stir."]);
        }
        t.many("food", "recipe", 9, "Stir the soup, pot");
        t.many("met", "meeting", 3, "We spoke about the shed, talk");
        t.put("notes/rack", "note", json!({ "date": "2025-03-05" }), &["The green rack has tag A-1 and tag A-2."]);
    }
    let mut complete = 0;
    for text in ["", "soup", "green rack"] {
        for kinds in [vec![], vec!["recipe"], vec!["meeting", "note"], vec!["invoice"]] {
            for mode in [Mode::Hybrid, Mode::Keyword, Mode::Vector] {
                for limit in [2, 20] {
                    for until in [Day::parse("2025-03-31"), None] {
                        let ask = Ask { until, ..march(Ask { mode, kinds: kinds.iter().map(|k| (*k).into()).collect(), ..ask(text, limit) }) };
                        let show = |t: &Test| {
                            let a = t.ask(&ask);
                            (a.complete, serde_json::to_string_pretty(&a).unwrap())
                        };
                        assert_eq!(show(&alone), show(&among), "{ask:?}");
                        complete += u32::from(show(&among).0 == Some(true));
                    }
                }
            }
        }
    }
    assert!(complete > 5, "{complete}");
}

#[test]
fn a_page_without_text_is_still_listed_and_one_in_quarantine_is_not() {
    let t = Test::new();
    t.many("food", "recipe", 2, "Stir the soup, pot");
    t.put("food/blank", "recipe", json!({}), &[]);
    let a = t.ask(&every("recipe", 10));
    assert_eq!((state(&a), slugs(&a)[2], a.results[2].text.as_str()), (is("complete", 3, 3), "food/blank", ""));
    t.put("food/held", "recipe", json!({ "quarantine": true }), &["Stir."]);
    assert_eq!(state(&t.ask(&every("recipe", 10))), is("complete", 3, 3));
    t.put("food/held", "recipe", json!({}), &["Stir."]);
    assert_eq!(state(&t.ask(&every("recipe", 10))), is("complete", 4, 4));
}

#[test]
fn a_page_closed_meanwhile_leaves_the_count() {
    let t = Test::new();
    t.many("food", "recipe", 3, "Stir the soup, pot");
    t.many("other", "recipe", 2, "Fry the fish, pan");
    let times = AtomicU32::new(0);
    let close = |step: Step| {
        if step == Step::Read && times.fetch_add(1, Relaxed) == 0 {
            t.hide("other/");
        }
    };
    let search = gbrain_query::Search { watch: Some(&close), ..t.brain.search() };
    // The closed pages aren't among those shown, and were still counted before.
    let a = search.query(&Caller::member("alice"), &every("recipe", 1)).unwrap();
    assert_eq!((times.load(Relaxed), state(&a)), (2, is("limit", 3, 1)));
}
