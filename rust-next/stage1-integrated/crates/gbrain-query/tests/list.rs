//! "List every ..." says whether that is all, and why not.

use gbrain_query::brain::Brain;
use gbrain_query::{Answer, Ask, Mode, Step};
use gbrain_records::access::Caller;
use gbrain_records::rows::{Body, Change, Chunk, Member, Page, Rule};
use gbrain_steps::day::Day;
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
        for id in ["alice", "bob"] {
            brain.save(&Change::PutMember(Member { id: id.into(), ..Member::default() }), &[].into()).unwrap();
        }
        let test = Self { brain, dir };
        test.close("private/");
        test
    }

    /// Only Bob may read what is under `prefix`.
    fn close(&self, prefix: &str) {
        let (id, readable_by) = (prefix.trim_end_matches('/').into(), ["member:bob".into()].into());
        self.brain.save(&Change::PutRule(Rule { id, source: "s".into(), prefix: prefix.into(), readable_by, raw_only: false }), &[].into()).unwrap();
    }

    fn put(&self, slug: &str, kind: &str, fields: Value, chunks: &[&str]) {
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
            body: Body { truth: text, timeline: String::new() },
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

    fn ask(&self, text: &str, limit: usize) -> Answer {
        self.brain.search().query(&Caller::member("alice"), &ask(text, limit)).unwrap()
    }

    fn why(&self, text: &str, limit: usize) -> String {
        why(&self.ask(text, limit))
    }
}

fn ask(text: &str, limit: usize) -> Ask {
    Ask { text: text.into(), vector: Some(vec![1.0, 0.0]), column: "m".into(), limit, today: Day::parse("2026-12-22"), ..Ask::default() }
}

/// "complete", or what is missing.
fn why(a: &Answer) -> String {
    let list = a.list.as_ref().expect("no list");
    assert_eq!(a.complete, Some(list.why.is_empty()));
    if list.why.is_empty() { "complete".into() } else { list.why.iter().copied().collect::<Vec<_>>().join(" ") }
}

fn counts(a: &Answer) -> (Option<usize>, Option<usize>, usize) {
    let list = a.list.as_ref().unwrap();
    (list.total, list.shown, a.results.iter().filter(|r| r.listed).count())
}

#[test]
fn a_list_that_fits_is_complete_and_one_that_does_not_says_so() {
    let t = Test::new();
    t.many("food", "recipe", 12, "Stir the soup, pot");
    t.many("work", "project", 3, "Build the shed, part");
    let a = t.ask("List every recipe", 10);
    assert_eq!((why(&a).as_str(), counts(&a)), ("limit", (Some(12), Some(10), 10)));
    assert_eq!(a.list.unwrap().set.unwrap(), "readable pages of type recipe");
    let a = t.ask("List every recipe", 12);
    assert_eq!((why(&a).as_str(), counts(&a)), ("complete", (Some(12), Some(12), 12)));
    let a = t.ask("Show me all my projects", 10);
    assert_eq!((why(&a).as_str(), counts(&a), a.results[0].citation.slug.as_str()), ("complete", (Some(3), Some(3), 3), "work/project-03"));
    // The words say soup, and only the type counts.
    let a = t.ask("How many projects are there?", 10);
    assert_eq!(why(&a), "complete");
    let second = t.brain.search().query(&Caller::member("alice"), &Ask { offset: 10, ..ask("List every recipe", 10) }).unwrap();
    assert_eq!((why(&second).as_str(), counts(&second)), ("offset", (Some(12), Some(2), 2)));
    // A type that no page has proves nothing.
    assert!(t.why("List every invoice", 10).contains("no_checked_set"));
}

#[test]
fn a_time_makes_a_set_only_if_every_page_has_a_date() {
    let t = Test::new();
    t.many("met", "meeting", 5, "We spoke about the shed, talk");
    assert_eq!(t.why("List every meeting in March 2025", 10), "complete");
    assert_eq!(t.ask("List every meeting in March 2025", 10).list.unwrap().set.unwrap(), "readable pages of type meeting dated 2025-03-01 to 2025-03-31");
    // Nothing says which day "last year" is.
    let when = t.brain.search().query(&Caller::member("alice"), &Ask { today: None, ..ask("List every meeting last year", 10) }).unwrap();
    assert!(why(&when).contains("no_checked_set"));
    t.put("notes/porch", "note", json!({ "date": "2025-04-04" }), &["I met Carol Example on the porch."]);
    assert_eq!(t.why("List every meeting in March 2025", 10), "complete");
    t.put("notes/gate", "note", json!({ "date": "2025-03-09" }), &["I met Dan Example at the gate."]);
    assert_eq!(t.why("List every meeting in March 2025", 10), "meetings_in_other_pages");
    t.put("met/when", "meeting", json!({}), &["We spoke about the fence."]);
    assert_eq!(t.why("List every meeting in March 2025", 10), "meetings_in_other_pages undated_pages");
}

#[test]
fn search_alone_never_proves_a_list() {
    let t = Test::new();
    t.put("notes/rack", "note", json!({}), &["The green rack has tag A-1 and tag A-2."]);
    t.many("notes", "note", 11, "The kettle needs water, pot");
    let list = "List every tag on the green rack";
    assert_eq!(t.why(list, 5), "no_checked_set");
    // Nothing that is shown has these words, so what the limit left out may be just as good.
    assert_eq!(t.why("List every zither tune", 5), "limit no_checked_set");
    assert_eq!(t.why("List every zither tune", 20), "no_checked_set");
    t.put("notes/more", "note", json!({}), &["The green rack was painted.", "A new green rack tag is A-3.", "Another tag, A-4, fell off the green rack."]);
    assert_eq!(t.why(list, 5), "no_checked_set other_passages");
    t.many("racks", "note", 6, "The green rack has a tag, number");
    assert_eq!(t.why(list, 5), "limit no_checked_set other_passages");
    assert_eq!(t.why(list, 20), "no_checked_set other_passages");
}

#[test]
fn a_limit_inside_the_steps_is_a_reason_too() {
    let t = Test::new();
    let deals = |from: u32, to: u32| {
        for i in from..to {
            let slug = format!("companies/firm-{i}");
            t.put(&slug, "company", json!({}), &["Makes boats."]);
            t.put(&format!("notes/deal-{i}"), "note", json!({ "date": "2025-05-05" }), &[&format!("On 2025-05-05 we funded [firm-{i}](../{slug}.md).")]);
        }
    };
    deals(0, 8);
    let list = "Which companies did we fund in 2025?";
    let a = t.ask(list, 100);
    assert_eq!((a.steps.as_ref().unwrap().answers.len(), a.finished, why(&a).contains("not_finished")), (8, true, false));
    // More answers than are followed.
    deals(8, 60);
    let a = t.ask(list, 100);
    assert_eq!((a.steps.as_ref().unwrap().answers.len(), a.finished, why(&a).contains("not_finished")), (50, false, true));
}

#[test]
fn a_question_with_one_answer_claims_neither() {
    let t = Test::new();
    t.many("food", "recipe", 3, "Stir the soup, pot");
    let a = serde_json::to_value(t.ask("Which pot has the soup?", 2)).unwrap();
    assert_eq!((a.get("complete"), a.get("list"), &a["finished"]), (None, None, &json!(true)));
    assert!(!a.to_string().contains("listed"));
}

#[test]
fn hidden_pages_change_no_count_and_no_reason() {
    let (alone, among) = (Test::new(), Test::new());
    for t in [&alone, &among] {
        if std::ptr::eq(t, &among) {
            t.many("private", "recipe", 20, "Stir the soup, pot");
            t.many("private", "meeting", 20, "The green rack has a tag, number");
            t.put("private/when", "meeting", json!({}), &["We spoke about the fence."]);
            t.put("private/gate", "note", json!({ "date": "2025-03-09" }), &["I met Dan Example at the gate."]);
            t.put("private/held", "recipe", json!({ "quarantine": true }), &["Stir."]);
        }
        t.many("food", "recipe", 9, "Stir the soup, pot");
        t.many("met", "meeting", 3, "We spoke about the shed, talk");
        t.put("notes/rack", "note", json!({}), &["The green rack has tag A-1 and tag A-2."]);
    }
    let mut complete = 0;
    for text in ["List every recipe", "List every meeting in March 2025", "List every tag on the green rack", "Show me all pages"] {
        for mode in [Mode::Hybrid, Mode::Keyword, Mode::Vector] {
            for (stages, limit) in [(None, 10), (Some(vec![]), 10), (None, 2), (Some(vec!["time".to_owned()]), 5)] {
                let show = |t: &Test| {
                    let a = t.brain.search().query(&Caller::member("alice"), &Ask { mode, stages: stages.clone(), ..ask(text, limit) }).unwrap();
                    (a.complete, serde_json::to_string_pretty(&a).unwrap())
                };
                assert_eq!(show(&alone), show(&among), "{text} {mode:?} {stages:?} {limit}");
                complete += u32::from(show(&among).0 == Some(true));
            }
        }
    }
    assert!(complete > 5, "{complete}");
}

#[test]
fn a_page_with_nothing_to_show_is_still_listed_and_a_held_one_is_named_as_missing() {
    let t = Test::new();
    t.many("food", "recipe", 2, "Stir the soup, pot");
    t.put("food/blank", "recipe", json!({}), &["<!-- gbrain:facts:begin --> The pot is hers."]);
    let a = t.ask("List every recipe", 10);
    assert_eq!((why(&a).as_str(), counts(&a)), ("complete", (Some(3), Some(3), 3)));
    assert!(!serde_json::to_string(&a).unwrap().contains("hers"));
    t.put("food/held", "recipe", json!({ "quarantine": true }), &["Stir."]);
    let a = t.ask("List every recipe", 10);
    assert_eq!((why(&a).as_str(), counts(&a)), ("quarantined_pages", (Some(3), Some(3), 3)));
}

#[test]
fn a_page_closed_meanwhile_leaves_the_count() {
    let t = Test::new();
    t.many("food", "recipe", 3, "Stir the soup, pot");
    t.many("other", "recipe", 2, "Fry the fish, pan");
    let times = AtomicU32::new(0);
    let close = |step: Step| {
        if step == Step::Read && times.fetch_add(1, Relaxed) == 0 {
            t.close("other/");
        }
    };
    let search = gbrain_query::Search { watch: Some(&close), ..t.brain.search() };
    // The closed pages aren't among those shown, and still counted before.
    let a = search.query(&Caller::member("alice"), &ask("List every recipe", 1)).unwrap();
    assert_eq!((times.load(Relaxed), why(&a).as_str(), counts(&a)), (2, "limit", (Some(3), Some(1), 1)));
}
