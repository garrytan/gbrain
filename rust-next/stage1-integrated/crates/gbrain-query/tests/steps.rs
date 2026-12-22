//! Questions that need links, names and dates, on the real store and the real indexes.

use gbrain_query::brain::Brain;
use gbrain_query::{Answer, Ask, Mode, Step};
use gbrain_records::access::Caller;
use gbrain_records::rows::{Body, Change, Chunk, Member, Page, Rule};
use gbrain_steps::Verdict;
use gbrain_steps::day::{Day, Zone};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering::Relaxed};

const BATTERY: [f32; 4] = [1.0, 0.0, 0.0, 0.0];
const CLOSE: [f32; 4] = [0.9, 0.4, 0.0, 0.0];
const FAR: [f32; 4] = [0.0, 0.2, 1.0, 0.0];
const QUESTION: &str = "Which founder did I meet in Lisbon last year working on something like the battery company we recently funded?";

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
        let dir = std::env::temp_dir().join(format!("gbrain-steps-{}-{}", std::process::id(), NEXT.fetch_add(1, Relaxed)));
        let _ = std::fs::remove_dir_all(&dir);
        let brain = Brain::create(&dir, &[("m".to_owned(), 4)].into()).unwrap();
        for id in ["alice", "bob"] {
            brain.save(&Change::PutMember(Member { id: id.into(), ..Member::default() }), &[].into()).unwrap();
        }
        let test = Self { brain, dir };
        test.rule("private/", &["bob"]);
        test
    }

    fn rule(&self, prefix: &str, readers: &[&str]) {
        let rule = Rule {
            id: prefix.trim_end_matches('/').into(),
            source: "s".into(),
            prefix: prefix.into(),
            readable_by: readers.iter().map(|r| format!("member:{r}")).collect(),
            raw_only: false,
        };
        self.brain.save(&Change::PutRule(rule), &[].into()).unwrap();
    }

    fn put(&self, slug: &str, kind: &str, title: &str, text: &str, vector: [f32; 4], fields: Value) -> u32 {
        let change = Change::PutPage {
            page: Page {
                source: "s".into(),
                slug: slug.into(),
                kind: kind.into(),
                title: title.into(),
                content_hash: text.into(),
                revision: text.into(),
                frontmatter: fields,
                ..Page::default()
            },
            body: Body { truth: text.into(), timeline: String::new() },
            chunks: vec![Chunk { text: text.into(), ..Chunk::default() }],
            links: vec![],
            entries: vec![],
            expected_revision: None,
            at: "2026-01-01T00:00:00Z".into(),
        };
        let done = self.brain.save(&change, &[("m".to_owned(), vec![(0, vector.to_vec())])].into()).unwrap();
        done["page"].as_u64().unwrap() as u32
    }

    fn lisbon(&self) {
        self.put("companies/volt-example", "company", "Volt Example", "Volt Example makes solid batteries for scooters.", BATTERY, json!({}));
        self.put("companies/cell-example", "company", "Cell Example", "Cell Example packs safer power cells for bikes.", CLOSE, json!({}));
        let founded = "Alice Example founded [Cell Example](../companies/cell-example.md).";
        self.put("people/alice-example", "person", "Alice Example", founded, FAR, json!({ "aliases": ["Lix Example"] }));
        let deal = "On 2026-12-01 we funded [Volt Example](../companies/volt-example.md), a battery company.";
        self.put("notes/deal", "note", "Deal", deal, FAR, json!({ "date": "2026-12-01" }));
        self.put("notes/lunch", "meeting", "Lunch", "In Lisbon I met Lix Example over lunch.", FAR, json!({ "date": "2025-03-04" }));
    }

    fn secrets(&self) {
        let date = json!({ "date": "2025-06-01" });
        self.put("private/supper", "meeting", "Supper", "In Lisbon I met founder Carol Example, who builds batteries.", BATTERY, date.clone());
        self.put("private/lix-example", "person", "Lix Example", "Lix Example is someone else.", BATTERY, date.clone());
        self.put("private/no", "note", "No", "My meeting with Lix Example in Lisbon was cancelled.", BATTERY, date.clone());
        // More than a step reads, so they would push out what the caller may read.
        for n in 0..210 {
            self.put(&format!("private/more-{n}"), "meeting", "More", "In Lisbon we met, and met again, in Lisbon.", BATTERY, date.clone());
        }
    }

    fn ask(&self, who: &str, mode: Mode, stages: Option<&[&str]>) -> Answer {
        self.brain.search().query(&Caller::member(who), &ask(mode, stages)).unwrap()
    }
}

fn ask(mode: Mode, stages: Option<&[&str]>) -> Ask {
    Ask {
        text: QUESTION.into(),
        vector: (mode != Mode::Keyword).then(|| BATTERY.to_vec()),
        column: "m".into(),
        mode,
        limit: 10,
        today: Day::parse("2026-12-22"),
        stages: stages.map(|s| s.iter().map(|n| (*n).to_owned()).collect()),
        ..Ask::default()
    }
}

fn names(a: &Answer) -> Vec<&str> {
    a.steps.iter().flat_map(|s| &s.answers).map(|a| a.name.as_str()).collect()
}

fn slugs(a: &Answer) -> Vec<&str> {
    a.results.iter().map(|r| r.citation.slug.as_str()).collect()
}

#[test]
fn the_answer_comes_first_and_then_what_supports_it() {
    let t = Test::new();
    t.lisbon();
    let a = t.ask("alice", Mode::Hybrid, None);
    assert_eq!((names(&a), a.finished), (vec!["Alice Example"], true), "{:?}", a.steps);
    let mut first = slugs(&a)[..5].to_vec();
    assert_eq!(first[0], "people/alice-example");
    first.sort_unstable();
    assert_eq!(first, ["companies/cell-example", "companies/volt-example", "notes/deal", "notes/lunch", "people/alice-example"]);
    assert!(a.results.is_sorted_by(|a, b| a.score >= b.score));
    // Every quote stands in the result that is shown for it.
    for cite in a.steps.iter().flat_map(|s| &s.answers).flat_map(|a| &a.because).flat_map(|s| &s.used) {
        assert!(a.results.iter().any(|r| r.citation.slug == cite.slug && r.text.contains(&cite.quote)), "{cite:?}");
    }
    let off = t.ask("alice", Mode::Hybrid, Some(&[]));
    assert!(matches!(off.steps.unwrap().verdict, Verdict::NotNeeded { .. }));
    let wrong = t.brain.search().query(&Caller::member("alice"), &ask(Mode::Hybrid, Some(&["link"])));
    assert!(wrong.is_err());
}

#[test]
fn links_are_followed_without_the_keyword_arm() {
    let t = Test::new();
    t.lisbon();
    let a = t.ask("alice", Mode::Vector, None);
    assert_eq!((names(&a), a.mode), (vec!["Alice Example"], Mode::Vector), "{:?}", a.steps);
    let voted = |a: &Answer| serde_json::to_value(&a.results).unwrap().to_string();
    assert!(!voted(&a).contains("keyword"), "{}", voted(&a));
    let off = t.ask("alice", Mode::Vector, Some(&["names", "time", "beliefs"]));
    assert_eq!((names(&off), off.steps.as_ref().unwrap().ran.contains(&"links")), (vec![], false));
}

#[test]
fn hidden_pages_change_nothing_in_any_stage() {
    let (alone, among) = (Test::new(), Test::new());
    among.secrets();
    alone.lisbon();
    among.lisbon();
    for mode in [Mode::Hybrid, Mode::Keyword, Mode::Vector] {
        for stages in [None, Some(&["links"][..]), Some(&["links", "names"]), Some(&["links", "time"]), Some(&["names", "time", "beliefs"])] {
            let show = |t: &Test| serde_json::to_string_pretty(&t.ask("alice", mode, stages)).unwrap();
            assert_eq!(show(&alone), show(&among), "{mode:?} {stages:?}");
        }
    }
    // The same pages matter to someone who may read them.
    let (alice, bob) = (among.ask("alice", Mode::Hybrid, None), among.ask("bob", Mode::Hybrid, None));
    assert_eq!((names(&alice), alice.finished, bob.finished), (vec!["Alice Example"], true, false));
    assert_ne!(slugs(&alice), slugs(&bob));
}

#[test]
fn a_page_closed_while_the_question_is_answered_leaves_the_answer() {
    let t = Test::new();
    t.lisbon();
    let times = AtomicU32::new(0);
    let close = |step: Step| {
        if step == Step::Read && times.fetch_add(1, Relaxed) == 0 {
            t.rule("notes/", &["bob"]);
        }
    };
    let search = gbrain_query::Search { watch: Some(&close), ..t.brain.search() };
    // Only the answer's own page is shown, and that one stays open.
    let a = search.query(&Caller::member("alice"), &Ask { limit: 1, ..ask(Mode::Hybrid, None) }).unwrap();
    assert_eq!((times.load(Relaxed), names(&a)), (2, vec![]));
    let Verdict::Unsupported { missing } = a.steps.as_ref().unwrap().verdict.clone() else { panic!("{:?}", a.steps) };
    assert!(missing.contains("met you in Lisbon"), "{missing}");
    assert!(!serde_json::to_string(&a).unwrap().contains("lunch"));
}

#[test]
fn a_change_that_a_caller_asks_for_reaches_the_indexes_too() {
    let t = Test::new();
    t.lisbon();
    let by = |change| Change::By { caller: Caller::local(), change: Box::new(change) };
    let page = t.put("notes/zebra", "note", "Zebra", "A zebra.", FAR, json!({}));
    let held = || {
        let words = t.brain.indexes.text().with_all("zebra", &[page].into()).unwrap().len();
        (words, t.brain.indexes.column("m").unwrap().pages().contains(page))
    };
    assert_eq!(held(), (1, true));
    t.brain.save(&by(Change::PurgePage { page: page.into() }), &[].into()).unwrap();
    assert_eq!(held(), (0, false));
}

#[test]
fn names_and_dates_follow_every_change_and_a_restart() {
    let mut t = Test::new();
    t.lisbon();
    let fields = |fields: Value| Change::SetFields { source: "s".into(), slug: "people/alice-example".into(), fields: fields.as_object().unwrap().clone() };
    t.brain.save(&fields(json!({ "aliases": ["Lex Example"] })), &[].into()).unwrap();
    let found = |t: &Test| names(&t.ask("alice", Mode::Hybrid, None)).join(",");
    assert_eq!(found(&t), "");
    t.brain.save(&fields(json!({ "aliases": ["Lix Example"] })), &[].into()).unwrap();
    assert_eq!(found(&t), "Alice Example");
    t.brain.flush().unwrap();
    let elsewhere = std::env::temp_dir().join(format!("gbrain-steps-{}-restart", std::process::id()));
    let _ = std::fs::remove_dir_all(&elsewhere);
    std::fs::create_dir_all(&elsewhere).unwrap();
    drop(std::mem::replace(&mut t.brain, Brain::create(&elsewhere, &[("m".to_owned(), 4)].into()).unwrap()));
    t.brain = Brain::open(&t.dir).unwrap();
    std::fs::remove_dir_all(&elsewhere).unwrap();
    assert_eq!(found(&t), "Alice Example");
}

#[test]
fn the_callers_time_zone_decides_the_day_of_a_moment() {
    let t = Test::new();
    t.lisbon();
    // Half past six in the morning of New Year's Day in Greenwich, still New Year's Eve on the American west coast.
    t.put("notes/lunch", "meeting", "Lunch", "In Lisbon I met Lix Example over lunch.", FAR, json!({ "date": "2026-01-01T06:30:00Z" }));
    let found = |minutes| {
        let zone = Zone::fixed(minutes);
        let a = t.brain.search().query(&Caller::member("alice"), &Ask { zone, ..ask(Mode::Hybrid, None) }).unwrap();
        names(&a).join(",")
    };
    assert_eq!((found(-480), found(0)), ("Alice Example".into(), String::new()));
}
