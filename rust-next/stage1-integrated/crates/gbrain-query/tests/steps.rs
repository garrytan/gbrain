//! Other names, and what changes while a question is answered, on the real store and the real indexes.

use gbrain_query::brain::Brain;
use gbrain_query::{Answer, Ask, Mode, Step};
use gbrain_records::access::Caller;
use gbrain_records::rows::{Body, Change, Chunk, Fact, Link, Member, Origin, Page, Settings, Source};
use gbrain_steps::day::Day;
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering::Relaxed};

const BATTERY: [f32; 4] = [1.0, 0.0, 0.0, 0.0];
const CLOSE: [f32; 4] = [0.9, 0.4, 0.0, 0.0];
const FAR: [f32; 4] = [0.0, 0.2, 1.0, 0.0];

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

    fn put(&self, slug: &str, kind: &str, title: &str, text: &str, vector: [f32; 4], fields: Value) -> u32 {
        self.put_in("s", slug, kind, title, text, vector, fields)
    }

    #[allow(clippy::too_many_arguments)]
    fn put_in(&self, source: &str, slug: &str, kind: &str, title: &str, text: &str, vector: [f32; 4], fields: Value) -> u32 {
        self.put_with(source, slug, kind, title, text, vector, fields, vec![])
    }

    /// A page that says it replaces `people/it`.
    fn replace(&self, slug: &str, title: &str) {
        let link = Link { kind: "supersedes".into(), ..Link::default() };
        self.put_with("s", slug, "person", title, "Other.", FAR, json!({}), vec![("people/it".into(), link)]);
    }

    #[allow(clippy::too_many_arguments)]
    fn put_with(&self, source: &str, slug: &str, kind: &str, title: &str, text: &str, vector: [f32; 4], mut fields: Value, links: Vec<(String, Link)>) -> u32 {
        if slug.starts_with("private/") {
            fields["visibility"] = json!("private");
        }
        let change = Change::PutPage {
            page: Page {
                source: source.into(),
                slug: slug.into(),
                kind: kind.into(),
                title: title.into(),
                content_hash: text.into(),
                revision: text.into(),
                frontmatter: fields,
                ..Page::default()
            },
            body: Body { truth: text.into(), ..Body::default() },
            chunks: vec![Chunk { text: text.into(), ..Chunk::default() }],
            links,
            entries: vec![],
            expected_revision: None,
            at: "2026-01-01T00:00:00Z".into(),
        };
        let done = self.brain.save(&change, &[("m".to_owned(), vec![(0, vector.to_vec())])].into()).unwrap();
        done["page"].as_u64().unwrap() as u32
    }

    fn change(&self, change: &Change) -> Value {
        self.brain.save(change, &[].into()).unwrap()
    }

    fn fact(&self, page: &str, about: &str, text: &str, replaces: &[u64]) -> u64 {
        self.fact_in("s", page, about, text, replaces)
    }

    fn fact_in(&self, source: &str, page: &str, about: &str, text: &str, replaces: &[u64]) -> u64 {
        let fact = Fact { source: source.into(), text: text.into(), visibility: "world".into(), ..Fact::default() };
        let (page, about, at) = (Some(page.into()), Some(about.into()), "2026-02-03T10:00:00Z".into());
        self.change(&Change::ReplaceFact { fact, page, about, replaces: replaces.to_vec(), at })["fact"].as_u64().unwrap()
    }

    fn told(&self, who: &str) -> Vec<(String, String)> {
        self.asked(who, "boat").results.into_iter().flat_map(|r| r.replaced).map(|f| (f.fact, f.superseded_by.fact)).collect()
    }

    fn asked(&self, who: &str, text: &str) -> Answer {
        self.brain.search().query(&Caller::member(who), &ask(text, Mode::Hybrid, None)).unwrap()
    }
}

fn ask(text: &str, mode: Mode, stages: Option<&[&str]>) -> Ask {
    Ask {
        text: text.into(),
        vector: (mode != Mode::Keyword).then(|| BATTERY.to_vec()),
        column: "m".into(),
        mode,
        limit: 10,
        stages: stages.map(|s| s.iter().map(|n| (*n).to_owned()).collect()),
        ..Ask::default()
    }
}

fn slugs(a: &Answer) -> Vec<&str> {
    a.results.iter().map(|r| r.citation.slug.as_str()).collect()
}

#[test]
fn a_page_that_is_imported_reaches_the_indexes_too() {
    let t = Test::new();
    let page = t.put("notes/zebra", "note", "Zebra", "A zebra.", FAR, json!({}));
    let held = |word: &str| t.brain.indexes.text().with_all(word, &[page].into()).unwrap().len();
    assert_eq!((held("zebra"), held("yak")), (1, 0));
    let row = Page { source: "s".into(), slug: "notes/zebra".into(), kind: "note".into(), title: "Animal".into(), content_hash: "yak".into(), revision: "yak".into(), ..Page::default() };
    let chunks = vec![Chunk { text: "One yak.".into(), ..Chunk::default() }];
    t.change(&Change::Import(Box::new(Change::PutPage { page: row, body: Body::default(), chunks, links: vec![], entries: vec![], expected_revision: None, at: "2026-01-02T00:00:00Z".into() })));
    assert_eq!((held("zebra"), held("yak")), (0, 1));
}

#[test]
fn names_and_dates_follow_every_change_and_a_restart() {
    let mut t = Test::new();
    t.put("people/alice-example", "person", "Alice Example", "Founded things.", FAR, json!({ "aliases": ["Lix Example"], "date": "2025-03-04" }));
    let fields = |fields: Value| Change::SetFields { source: "s".into(), slug: "people/alice-example".into(), fields: fields.as_object().unwrap().clone() };
    let found = |t: &Test| {
        let day = Ask { since: Day::parse("2025-03-04"), until: Day::parse("2025-03-04"), ..ask("", Mode::Hybrid, None) };
        let count = |a: Answer| a.results.len();
        (t.asked("alice", "Lix Example").names.len(), count(t.brain.search().query(&Caller::member("alice"), &day).unwrap()))
    };
    assert_eq!(found(&t), (1, 1));
    t.change(&fields(json!({ "aliases": ["Lex Example"], "date": "2025-03-05" })));
    assert_eq!(found(&t), (0, 0));
    t.change(&fields(json!({ "aliases": ["Lix Example"], "date": "2025-03-04" })));
    assert_eq!(found(&t), (1, 1));
    t.brain.flush().unwrap();
    let elsewhere = std::env::temp_dir().join(format!("gbrain-steps-{}-restart", std::process::id()));
    let _ = std::fs::remove_dir_all(&elsewhere);
    std::fs::create_dir_all(&elsewhere).unwrap();
    drop(std::mem::replace(&mut t.brain, Brain::create(&elsewhere, &[("m".to_owned(), 4)].into()).unwrap()));
    t.brain = Brain::open(&t.dir).unwrap();
    std::fs::remove_dir_all(&elsewhere).unwrap();
    assert_eq!(found(&t), (1, 1));
}

#[test]
fn what_is_closed_while_a_question_is_answered_leaves_no_trace() {
    let every = |kind: &str| Ask { kinds: vec![kind.into()], limit: 1, ..ask("", Mode::Hybrid, None) };
    let one = |text: &str| Ask { limit: 1, ..ask(text, Mode::Hybrid, None) };
    // What is asked, and what fills the brain and gives the page to close.
    type Case<'a> = (&'a str, Ask, &'a dyn Fn(&Test) -> u32);
    let cases: [Case; 9] = [
        ("one of two pages with a name", Ask { limit: 10, ..one("Lix") }, &|t| {
            t.put("people/alice", "person", "Alice", "A person.", FAR, json!({ "aliases": ["Lix"] }));
            t.put("open/carol", "person", "Carol", "A person.", FAR, json!({ "aliases": ["Lix"] }))
        }),
        ("a page that says what another name stands for", one("What did Zed plant?"), &|t| {
            t.put("notes/garden", "note", "Garden", "Alice planted a tree.", CLOSE, json!({}));
            t.put("open/alice", "person", "Alice", "A person.", FAR, json!({ "aliases": ["Zed"] }))
        }),
        ("a page with the fact that replaced one", one("boat"), &|t| {
            t.put("notes/boat", "note", "Boat", "A boat.", BATTERY, json!({}));
            let page = t.put("open/harbor", "note", "Harbor", "Sheds.", FAR, json!({}));
            let old = t.fact("notes/boat", "notes/boat", "It is blue", &[]);
            t.fact("open/harbor", "notes/boat", "It is green", &[old]);
            page
        }),
        ("a page with the fact that was replaced", one("boat"), &|t| {
            t.put("notes/boat", "note", "Boat", "A boat.", BATTERY, json!({}));
            let page = t.put("open/harbor", "note", "Harbor", "Sheds.", FAR, json!({}));
            let old = t.fact("open/harbor", "notes/boat", "It is blue", &[]);
            t.fact("notes/boat", "notes/boat", "It is green", &[old]);
            page
        }),
        ("a page before the first result shown", Ask { offset: 1, ..one("kettle") }, &|t| {
            t.put("notes/second", "note", "Second", "A kettle of iron.", CLOSE, json!({}));
            t.put("notes/third", "note", "Third", "One more thing, and a kettle.", FAR, json!({}));
            t.put("open/top", "note", "Kettle", "Kettle, kettle.", BATTERY, json!({}))
        }),
        ("a page that is only counted", every("meeting"), &|t| {
            t.put("met/new", "meeting", "Talk", "We planned the garden.", FAR, json!({ "date": "2025-03-03" }));
            t.put("open/old", "meeting", "Talk", "We planned the garden.", FAR, json!({ "date": "2025-03-02" }))
        }),
        ("a page without a date", Ask { since: Day::parse("2025-03-01"), ..every("meeting") }, &|t| {
            t.put("met/m", "meeting", "Talk", "We planned the garden.", FAR, json!({ "date": "2025-03-02" }));
            t.put("open/m", "meeting", "Talk", "We planned the garden.", FAR, json!({}))
        }),
        ("the only page of a type", every("recipe"), &|t| t.put("open/soup", "recipe", "Soup", "Stir.", FAR, json!({}))),
        ("a page without an embedding", Ask { limit: 10, ..one("kettle") }, &|t| {
            t.put("notes/second", "note", "Second", "A kettle of iron.", CLOSE, json!({}));
            let page = Page { source: "s".into(), slug: "open/bare".into(), kind: "note".into(), title: "Bare".into(), content_hash: "b".into(), revision: "b".into(), ..Page::default() };
            let chunks = vec![Chunk { text: "Bare is a page.".into(), ..Chunk::default() }];
            t.change(&Change::PutPage { page, body: Body::default(), chunks, links: vec![], entries: vec![], expected_revision: None, at: "2026-01-01T00:00:00Z".into() })["page"].as_u64().unwrap() as u32
        }),
    ];
    let mut traces = Vec::new();
    for (what, ask, fill) in cases {
        let show = |a: Answer| serde_json::to_string_pretty(&a).unwrap();
        for step in [Step::Admitted, Step::Read] {
            for purge in [false, true] {
                let t = Test::new();
                let page = fill(&t);
                let before = show(t.brain.search().query(&Caller::member("alice"), &ask).unwrap());
                let times = AtomicU32::new(0);
                let close = |at: Step| {
                    if at == step && times.fetch_add(1, Relaxed) == 0 {
                        if purge {
                            t.change(&Change::PurgePage { page: page.into() });
                        } else {
                            t.hide("open/");
                        }
                    }
                };
                let search = gbrain_query::Search { watch: Some(&close), ..t.brain.search() };
                let during = show(search.query(&Caller::member("alice"), &ask).unwrap());
                let after = show(t.brain.search().query(&Caller::member("alice"), &ask).unwrap());
                assert_ne!(before, after, "{what}: the page doesn't matter");
                if during != after {
                    traces.push(format!("{what}, at {step:?}, purged: {purge}"));
                }
            }
        }
    }
    assert!(traces.is_empty(), "{traces:#?}");
}

#[test]
fn nothing_of_a_purged_page_is_left_in_any_answer() {
    let t = Test::new();
    t.put("companies/cell-example", "company", "Cell Example", "Cell Example packs safer power cells for bikes.", CLOSE, json!({}));
    let secret = t.put("notes/secret", "meeting", "Secret", "In Lisbon I met Zed Example over dinner.", BATTERY, json!({ "date": "2025-04-05" }));
    let zed = t.put("people/zed-example", "person", "Zed Example", "Zed Example founded [Cell Example](../companies/cell-example.md).", BATTERY, json!({ "aliases": ["Zeta Example"] }));
    let asks = ["Zeta Example", "What did Zeta Example found?", "Who did I meet in Lisbon?", ""].map(|text| Ask { kinds: if text.is_empty() { vec!["person".into(), "meeting".into()] } else { vec![] }, ..ask(text, Mode::Hybrid, None) });
    let told = |t: &Test| asks.clone().map(|ask| ["alice", "bob"].map(|who| serde_json::to_string(&t.brain.search().query(&Caller::member(who), &ask).unwrap()).unwrap()).concat().to_lowercase());
    let says = |text: &String| ["zed-example", "notes/secret", "zed example"].iter().any(|w| text.contains(w));
    assert_eq!(told(&t).iter().filter(|a| says(a)).count(), asks.len(), "each finds something that will be purged");
    for page in [secret, zed] {
        t.change(&Change::PurgePage { page: page.into() });
    }
    for (ask, a) in asks.iter().zip(told(&t)) {
        assert!(!says(&a), "{ask:?}: {a}");
    }
}

#[test]
fn a_page_the_brain_made_from_a_purged_one_is_in_no_answer_and_cannot_be_restored() {
    let t = Test::new();
    t.put("notes/plan", "note", "Plan", "The zebra plan.", BATTERY, json!({}));
    let origin = t.put("notes/zebra", "note", "Zebra", "Zebra Example wants a zebra.", BATTERY, json!({}));
    let row = Page { source: "s".into(), slug: "concepts/zebra".into(), kind: "concept".into(), title: "Zebra concept".into(), content_hash: "c".into(), revision: "c".into(), frontmatter: json!({ "aliases": ["Stripes"] }), taken_from: vec![Origin { source: "s".into(), slug: "notes/zebra".into(), stays: false }], ..Page::default() };
    let chunks = vec![Chunk { text: "Somebody wants a zebra.".into(), ..Chunk::default() }];
    let made = t.change(&Change::PutPage { page: row, body: Body::default(), chunks, links: vec![], entries: vec![], expected_revision: None, at: "2026-01-01T00:00:00Z".into() })["page"].as_u64().unwrap();
    let shown = |t: &Test| {
        ["zebra", "stripes"].map(|q| {
            let a = t.asked("alice", q);
            let named = slugs(&a).contains(&"concepts/zebra");
            assert_eq!(serde_json::to_string(&a).unwrap().contains("concepts/zebra"), named, "{q}");
            named
        })
    };
    assert_eq!(shown(&t), [true, true]);
    assert_eq!(t.change(&Change::PurgePage { page: origin.into() })["deleted"], json!([made]));
    assert_eq!(shown(&t), [false, false]);
    assert!(slugs(&t.asked("alice", "zebra")).contains(&"notes/plan"));
    let refused = t.brain.save(&Change::RestorePage { page: made }, &[].into()).unwrap_err();
    assert!(refused.to_string().contains("made_from_a_purged_page"), "{refused}");
    assert_eq!(shown(&t), [false, false]);
}

fn called() -> Test {
    let t = Test::new();
    t.put("people/alice-example", "person", "Alice Example", "Founded things.", FAR, json!({ "aliases": ["Lix Quill", "Zed"] }));
    for n in 0..4 {
        t.put(&format!("notes/n{n}"), "note", "Other", "What Zed or Lix Quill decided about the budget today.", BATTERY, json!({}));
    }
    t
}

#[test]
fn another_name_alone_finds_its_page_in_any_capitals() {
    let t = called();
    for name in ["Lix Quill", "lix quill", "LIX QUILL", "lIx qUiLL", "Zed", "zed", "ZED", "zed?"] {
        for mode in [Mode::Hybrid, Mode::Keyword, Mode::Vector] {
            let a = t.brain.search().query(&Caller::member("alice"), &ask(name, mode, None)).unwrap();
            assert_eq!(slugs(&a)[0], "people/alice-example", "{name}, {mode:?}");
        }
    }
    t.hide("people/");
    assert!(!slugs(&t.asked("alice", "zed")).contains(&"people/alice-example"));
}

/// A page that says its title once, among thirty that say it three times.
fn titled(title: &str) -> Test {
    let t = Test::new();
    t.put("people/it", "person", title, "Runs the front desk.", FAR, json!({}));
    for n in 0..30 {
        t.put(&format!("meetings/{n}"), "meeting", &format!("Meeting {n}"), &format!("{title} opened. {title} asked. {title} will call."), BATTERY, json!({}));
    }
    t
}

#[test]
fn a_title_alone_puts_its_page_first() {
    let t = titled("Alice Example");
    for text in ["Alice Example", "alice example", "ALICE EXAMPLE", "  Alice   Example ", "\"Alice Example\"", "Alice\u{a0}Example"] {
        for mode in [Mode::Hybrid, Mode::Keyword, Mode::Vector] {
            let query = |stages: Option<&[&str]>| t.brain.search().query(&Caller::member("alice"), &ask(text, mode, stages)).unwrap();
            assert_eq!(slugs(&query(None))[0], "people/it", "{text}, {mode:?}");
            assert_ne!(slugs(&query(Some(&[])))[0], "people/it", "{text}, {mode:?}");
        }
    }
    for text in ["Alice", "Who is Alice Example", "Alice Example front desk", "people/it"] {
        let query = |stages: Option<&[&str]>| t.brain.search().query(&Caller::member("alice"), &ask(text, Mode::Hybrid, stages)).unwrap();
        assert_eq!(slugs(&query(None)), slugs(&query(Some(&[]))), "{text}");
    }
}

#[test]
fn accents_and_signs_are_part_of_a_title() {
    for (title, same, other) in [
        ("José Example", vec!["josé example", "JOSE\u{301} EXAMPLE"], "jose example"),
        ("C++", vec!["c++", "(C++)"], "C"),
        ("ΑΛΕΞΗΣ", vec!["αλεξης"], "αλεξη"),
        ("Ｅｘａｍｐｌｅ One", vec!["example one"], "example-one"),
    ] {
        let t = titled(title);
        for text in same {
            assert_eq!(slugs(&t.asked("alice", text))[0], "people/it", "{text}");
        }
        assert_ne!(slugs(&t.asked("alice", other)).first(), Some(&"people/it"), "{other}");
    }
}

#[test]
fn a_title_of_more_than_three_pages_puts_none_first() {
    let t = titled("Weekly Sync");
    for n in 2..=3 {
        t.put(&format!("people/it{n}"), "person", "Weekly Sync", "Runs the front desk.", FAR, json!({}));
    }
    let first = |who: &str| slugs(&t.asked(who, "weekly sync"))[..3].iter().filter(|s| s.starts_with("people/")).count();
    assert_eq!(first("alice"), 3);
    // One that she can't read counts for its owner alone.
    let before = t.asked("alice", "weekly sync");
    t.put("private/it", "person", "Weekly Sync", "Runs the front desk.", FAR, json!({}));
    assert_eq!(slugs(&t.asked("alice", "weekly sync")), slugs(&before));
    assert_eq!(first("bob"), 0);
    // Nor does one that the question leaves out.
    let ask = Ask { kinds: vec!["meeting".into()], ..ask("weekly sync", Mode::Hybrid, None) };
    t.put("meetings/it", "meeting", "Weekly Sync", "Runs the front desk.", FAR, json!({}));
    assert_eq!(slugs(&t.brain.search().query(&Caller::member("bob"), &ask).unwrap())[0], "meetings/it");
}

#[test]
fn a_page_that_a_newer_one_replaced_is_not_put_first() {
    let t = titled("Fee Schedule");
    // Whoever can't read the newer page can't tell that there is one.
    let before = t.asked("alice", "fee schedule");
    t.replace("private/new", "Fees from May");
    assert_eq!(slugs(&t.asked("alice", "fee schedule")), slugs(&before));
    assert_eq!(slugs(&before)[0], "people/it");
    assert_ne!(slugs(&t.asked("bob", "fee schedule"))[0], "people/it");
    t.replace("people/new", "Fee Schedule");
    assert_eq!(slugs(&t.asked("alice", "fee schedule"))[0], "people/new");
}

#[test]
fn a_page_that_is_replaced_while_a_question_is_answered_is_not_put_first() {
    let t = titled("Fee Schedule");
    let done = std::cell::Cell::new(false);
    let watch = |step: Step| {
        if step == Step::Read && !done.replace(true) {
            t.replace("people/new", "Fees from May");
        }
    };
    let mut search = t.brain.search();
    search.watch = Some(&watch);
    let a = search.query(&Caller::member("alice"), &ask("fee schedule", Mode::Hybrid, None)).unwrap();
    assert_ne!(slugs(&a)[0], "people/it");
}

#[test]
fn another_name_inside_a_longer_question_moves_nothing() {
    let t = called();
    for text in ["What did Zed decide about the budget?", "What did zed decide about the budget?", "Budget Lix Quill decided today", "What did \"Lix Quill\" decide?"] {
        for mode in [Mode::Hybrid, Mode::Keyword, Mode::Vector] {
            let query = |stages: Option<&[&str]>| t.brain.search().query(&Caller::member("alice"), &ask(text, mode, stages)).unwrap();
            let (with, without) = (query(None), query(Some(&[])));
            assert!(!slugs(&with).is_empty());
            assert_eq!(slugs(&with), slugs(&without), "{text}, {mode:?}");
        }
    }
}

#[test]
fn a_name_that_two_pages_share_brings_both_and_only_alone() {
    let t = called();
    t.put("people/bob-example", "person", "Bob Example", "Sold things.", FAR, json!({ "aliases": ["Zed"] }));
    for mode in [Mode::Hybrid, Mode::Keyword, Mode::Vector] {
        let query = |text: &str, kinds: Vec<String>| t.brain.search().query(&Caller::member("alice"), &Ask { kinds, ..ask(text, mode, None) }).unwrap();
        assert_eq!(slugs(&query("zed", vec![]))[..2], ["people/alice-example", "people/bob-example"]);
        assert!(!slugs(&query("zed", vec!["note".into()])).iter().any(|s| s.starts_with("people/")), "a type is kept to");
        assert!(slugs(&query("What did Zed decide about the budget?", vec![]))[0].starts_with("notes/"));
    }
    let wrong = t.brain.search().query(&Caller::member("alice"), &ask("zed", Mode::Hybrid, Some(&["links"])));
    assert!(wrong.is_err());
}

const EAT: &str = "What can't Lix Quill eat?";

fn allergy(hidden: bool) -> Test {
    let t = Test::new();
    t.put("people/alice-example", "person", "Alice Example", "Alice Example is a person.", FAR, json!({ "aliases": ["Lix Quill"] }));
    if hidden {
        t.put("private/names", "note", "Copper Kettle", "Copper Kettle can't eat rye.", BATTERY, json!({ "aliases": ["Lix Quill"] }));
        t.put("private/zed", "person", "Zed", "Zed can't eat rye.", BATTERY, json!({ "aliases": ["Alice Example", "Lix Quill"] }));
    }
    t.put("notes/tray", "note", "Tray", "Alice Example is allergic to walnuts.", CLOSE, json!({}));
    t.put("notes/zed", "note", "Zed", "Zed and Copper Kettle don't eat celery.", CLOSE, json!({}));
    for n in 0..60 {
        t.put(&format!("notes/lunch-{n}"), "note", "Lunch", &format!("Lix Quill can eat at noon {n}."), BATTERY, json!({}));
    }
    t
}

#[test]
fn a_page_that_uses_only_another_name_is_found() {
    let t = allergy(false);
    for mode in [Mode::Hybrid, Mode::Keyword, Mode::Vector] {
        let query = |stages: Option<&[&str]>| t.brain.search().query(&Caller::member("alice"), &ask(EAT, mode, stages)).unwrap();
        let (with, without) = (query(None), query(Some(&[])));
        assert!(!slugs(&without).contains(&"notes/tray"), "{mode:?}: ordinary search misses it");
        let row = with.results.iter().find(|r| r.citation.slug == "notes/tray").unwrap_or_else(|| panic!("{mode:?}: {:?}", slugs(&with)));
        assert!(row.votes.iter().all(|v| v.called.as_deref() == Some("Alice Example")));
        assert!(with.finished && !slugs(&with).contains(&"notes/zed"));
        let [c] = &with.names[..] else { panic!("{:?}", with.names) };
        assert_eq!((c.said.as_str(), c.name.as_str(), c.slug.as_str()), ("Lix Quill", "Alice Example", "people/alice-example"));
        assert!(without.names.is_empty());
    }
}

/// Many notes have the other name, and most of them are nearer to the question as it was asked. The one that also has its words comes first.
#[test]
fn among_pages_with_another_name_the_one_with_the_words_of_the_question_leads() {
    let t = allergy(false);
    for n in 0..12 {
        t.put(&format!("notes/seen-{n}"), "note", "Seen", &format!("Saw Alice Example at the station, day {n}."), BATTERY, json!({}));
    }
    t.put("notes/kitchen", "note", "Kitchen", "Alice Example can't eat rye.", CLOSE, json!({}));
    for mode in [Mode::Hybrid, Mode::Keyword] {
        let a = t.brain.search().query(&Caller::member("alice"), &ask(EAT, mode, None)).unwrap();
        let place = slugs(&a).iter().position(|s| *s == "notes/kitchen");
        assert!(place.is_some_and(|p| p < 6), "{mode:?}: {:?}", slugs(&a));
        // The other half is what search finds for the name that was asked.
        assert_eq!(slugs(&a).iter().filter(|s| s.starts_with("notes/lunch")).count(), 5, "{mode:?}: {:?}", slugs(&a));
    }
}

/// Alice has the handle `@lixq`, and one note uses only that. Another note uses only her name.
#[test]
fn a_handle_is_another_name_both_ways() {
    let t = Test::new();
    t.put("people/alice-example", "person", "Alice Example", "Alice Example is a person.", FAR, json!({ "aliases": ["@lixq"] }));
    t.put("notes/tray", "note", "Tray", "@lixq is allergic to walnuts.", CLOSE, json!({}));
    t.put("notes/desk", "note", "Desk", "Alice Example chose desk 40.", BATTERY, json!({}));
    t.put("notes/mail", "note", "Mail", "Orders go to lixq@acme-example.com.", BATTERY, json!({}));
    for n in 0..60 {
        t.put(&format!("notes/lunch-{n}"), "note", "Lunch", &format!("Alice Example can eat at noon {n}."), CLOSE, json!({}));
        t.put(&format!("notes/place-{n}"), "note", "Place", &format!("Is @lixq on the desk list {n}?"), BATTERY, json!({}));
    }
    for mode in [Mode::Hybrid, Mode::Keyword, Mode::Vector] {
        let query = |text: &str| t.brain.search().query(&Caller::member("alice"), &ask(text, mode, None)).unwrap();
        let a = query("What can't Alice Example eat?");
        let first = a.results.iter().find_map(|r| r.votes[0].called.as_deref());
        assert_eq!((first, a.names[0].name.as_str()), (Some("@lixq"), "@lixq"), "{mode:?}: {:?}", slugs(&a));
        assert!(!a.results.iter().any(|r| r.citation.slug == "notes/mail" && r.votes[0].called.is_some()));
        for text in ["Which desk did @lixq choose?", "Which desk did @LixQ choose?", "Which desk did lixq choose?", "Is @lixq's desk 40?"] {
            let a = query(text);
            assert_eq!(a.names[0].name, "Alice Example", "{text}");
            assert!(slugs(&a).contains(&"notes/desk"), "{text}, {mode:?}: {:?}", slugs(&a));
        }
        assert!(query("Which desk has lixq@acme-example.com?").names.is_empty());
        assert_eq!(slugs(&query("@lixq"))[0], "people/alice-example", "{mode:?}");
    }
    // Of two people with one handle, neither is meant.
    t.put("people/bob-example", "person", "Bob Example", "Sold things.", FAR, json!({ "aliases": ["@LIXQ"] }));
    assert!(t.asked("alice", "Which desk did @lixq choose?").names.is_empty());
    t.hide("people/bob");
    assert_eq!(t.asked("alice", "Which desk did @lixq choose?").names.len(), 1);
    // Who can't read her page learns nothing from it.
    t.hide("people/alice");
    assert!(t.asked("alice", "Which desk did @lixq choose?").names.is_empty() && t.asked("alice", "What can't Alice Example eat?").names.is_empty());
}

#[test]
fn a_hidden_page_that_gives_or_uses_another_name_changes_nothing() {
    let (alone, among) = (allergy(false), allergy(true));
    for text in [EAT, "What can't Alice Example eat?", "What can't Zed eat?", "Copper Kettle", "Lix Quill"] {
        for mode in [Mode::Hybrid, Mode::Keyword, Mode::Vector] {
            let show = |t: &Test, who: &str| serde_json::to_string_pretty(&t.brain.search().query(&Caller::member(who), &ask(text, mode, None)).unwrap()).unwrap();
            assert_eq!(show(&alone, "alice"), show(&among, "alice"), "{text}, {mode:?}");
            if text == EAT {
                assert_ne!(show(&among, "alice"), show(&among, "bob"), "{mode:?}: bob may read more");
            }
        }
    }
}

#[test]
fn a_page_found_by_another_name_goes_if_the_page_that_gives_the_name_is_closed_meanwhile() {
    // The last pass isn't started over, so its last look is all that keeps the page out of the reply. Each one before finds the page changed.
    const PASSES: u32 = 4;
    for closed in [false, true] {
        let t = allergy(false);
        let times = AtomicU32::new(0);
        let change = |step: Step| {
            if step == Step::Read {
                match times.fetch_add(1, Relaxed) + 1 {
                    PASSES if closed => t.hide("people/"),
                    PASSES => {}
                    n => {
                        t.put("people/alice-example", "person", "Alice Example", &format!("Alice Example is a person. Edit {n}."), FAR, json!({ "aliases": ["Lix Quill"] }));
                    }
                }
            }
        };
        let search = gbrain_query::Search { watch: Some(&change), ..t.brain.search() };
        let a = search.query(&Caller::member("alice"), &ask(EAT, Mode::Hybrid, None)).unwrap();
        assert_eq!(times.load(Relaxed), PASSES);
        let said = serde_json::to_string(&a).unwrap();
        assert_eq!((said.contains("walnuts"), said.contains("Alice Example")), (!closed, !closed), "{said}");
        assert_eq!((a.results.is_empty(), a.finished), (closed, !closed));
    }
}

#[test]
fn replaced_facts_of_the_results_come_with_what_holds_now() {
    let t = Test::new();
    t.put("notes/boat", "note", "Boat", "A boat.", BATTERY, json!({}));
    t.put("notes/harbor", "note", "Harbor", "A boat in a harbor.", CLOSE, json!({}));
    let mut last = t.fact("notes/harbor", "notes/boat", "It is blue", &[]);
    t.fact("notes/boat", "notes/boat", "It is old", &[]);
    for color in ["green", "red"] {
        last = t.fact("notes/boat", "notes/boat", &format!("It is {color}"), &[last]);
    }
    let told = |a: &Answer| a.results.iter().map(|r| (r.citation.slug.clone(), r.replaced.iter().map(|f| f.fact.clone()).collect::<Vec<_>>(), r.more_replaced)).collect::<Vec<_>>();
    let a = t.asked("alice", "boat");
    let both = vec!["It is green".to_owned(), "It is blue".to_owned()];
    assert_eq!(told(&a), [("notes/boat".into(), both.clone(), false), ("notes/harbor".into(), vec![], false)], "each is told once");
    for f in &a.results[0].replaced {
        assert_eq!((f.superseded_by.fact.as_str(), f.superseded_by.valid_from.as_str()), ("It is red", "2026-02-03T10:00:00Z"));
    }
    let list = Ask { kinds: vec!["note".into()], ..ask("", Mode::Hybrid, None) };
    let listed = t.brain.search().query(&Caller::member("alice"), &list).unwrap();
    assert_eq!(listed.results.iter().map(|r| r.replaced.len()).sum::<usize>(), 2);
    assert!(listed.passages.is_empty());
    assert!(!serde_json::to_string(&a).unwrap().contains("It is old"));

    for n in 0..5 {
        let old = t.fact("notes/boat", "notes/boat", &format!("Berth {n}"), &[]);
        t.fact("notes/boat", "notes/boat", &format!("Berth {n} was sold"), &[old]);
    }
    let a = t.asked("alice", "boat");
    let (_, facts, more) = &told(&a)[0];
    assert_eq!((facts.len(), facts[0].as_str(), *more), (5, "Berth 4", true));
}

fn told(all: &[(&str, &str)]) -> Vec<(String, String)> {
    all.iter().map(|(old, new)| ((*old).to_owned(), (*new).to_owned())).collect()
}

#[test]
fn a_private_fact_is_told_to_its_owner_alone() {
    let t = Test::new();
    t.put("notes/boat", "note", "Boat", "A boat.", BATTERY, json!({}));
    let secret = |text: &str, replaces: Vec<u64>| {
        let fact = Fact { source: "s".into(), text: text.into(), visibility: "private".into(), ..Fact::default() };
        t.change(&Change::ReplaceFact { fact, page: Some("notes/boat".into()), about: None, replaces, at: "2026-02-03T10:00:00Z".into() })["fact"].as_u64().unwrap()
    };
    let old = t.fact("notes/boat", "notes/boat", "It is blue", &[]);
    t.fact("notes/boat", "notes/boat", "It is green", &[old]);
    secret("The debt is 20", vec![secret("The debt is 10", vec![])]);
    assert_eq!(t.told("alice"), told(&[("It is blue", "It is green")]));
    assert_eq!(t.told("bob"), told(&[("The debt is 10", "The debt is 20"), ("It is blue", "It is green")]));
}

#[test]
fn a_person_with_a_page_in_two_sources_is_found_in_each_that_the_caller_may_read() {
    let t = Test::new();
    // The same names in both, as the same person's pages have. The second source is bob's.
    t.change(&Change::PutSource(Source { id: "bobs".into(), owners: vec!["bob".into()], ..Source::default() }));
    let fill = |source: &str, eats: &str| {
        t.put_in(source, "people/dana-example", "person", "Dana Example", &format!("Dana Example eats {eats}."), FAR, json!({ "aliases": ["Lix Quill"] }));
        let old = t.fact_in(source, "people/dana-example", "people/dana-example", "Dana moved to Oslo", &[]);
        t.fact_in(source, "people/dana-example", "people/dana-example", &format!("Dana moved to a town with {eats}"), &[old]);
    };
    fill("s", "rye");
    let answers = |who: &str| ["Dana Example", "lix quill", "What does Dana Example eat?", "What does Lix Quill eat?"].map(|text| {
        let mut a = t.asked(who, text);
        a.took = Default::default();
        a
    });
    let before = answers("alice");
    fill("bobs", "plums");
    let found = |a: &Answer| {
        let mut all: Vec<_> = a.results.iter().map(|r| (r.citation.source.clone(), r.replaced.iter().map(|f| f.superseded_by.fact.clone()).collect::<Vec<_>>())).collect();
        all.sort();
        all
    };
    let (open, own) = (("s".to_owned(), vec!["Dana moved to a town with rye".to_owned()]), ("bobs".to_owned(), vec!["Dana moved to a town with plums".to_owned()]));
    for (before, after) in before.iter().zip(answers("alice")) {
        assert_eq!(found(&after), std::slice::from_ref(&open));
        assert_eq!(serde_json::to_string(before).unwrap(), serde_json::to_string(&after).unwrap(), "nothing hints at the other page");
    }
    for a in answers("bob") {
        assert_eq!(found(&a), [own.clone(), open.clone()]);
    }
}

#[test]
fn whom_nobody_named_loses_a_source_that_becomes_somebodys_while_a_question_is_answered() {
    let t = Test::new();
    t.put("notes/boat", "note", "Boat", "A boat.", BATTERY, json!({}));
    let ask = ask("boat", Mode::Keyword, None);
    let put = |id: &str, owners: Vec<String>| t.change(&Change::PutSource(Source { id: id.into(), owners, ..Source::default() }));
    let asked = |change: &dyn Fn(u32)| {
        let times = AtomicU32::new(0);
        let who = || {
            change(times.fetch_add(1, Relaxed));
            t.brain.unnamed()
        };
        let answer = t.brain.search().query_as(who, &ask).unwrap().1;
        (answer.results.len(), answer.finished, times.into_inner())
    };
    // One more source to read voids nothing.
    assert_eq!(asked(&|n| { t.put_in(&format!("more-{n}"), "notes/tea", "note", "Tea", "A cup.", FAR, json!({})); }), (1, true, 2));
    assert_eq!(asked(&|n| if n == 1 { put("s", vec!["bob".into()]); }), (0, true, 4));
    // If it never stops changing, the answer says so.
    assert_eq!(asked(&|n| drop(put("s", if n % 2 == 0 { vec![] } else { vec!["bob".into()] }))), (0, false, 8));
}

#[test]
fn a_fact_that_changes_while_a_question_is_answered_is_told_as_it_is_afterwards() {
    let t = Test::new();
    t.put("notes/boat", "note", "Boat", "A boat.", BATTERY, json!({}));
    let old = t.fact("notes/boat", "notes/boat", "It is blue", &[]);
    let green = t.fact("notes/boat", "notes/boat", "It is green", &[old]);
    let times = AtomicU32::new(0);
    let change = |step: Step| {
        if step == Step::Read && times.fetch_add(1, Relaxed) == 0 {
            t.fact("notes/boat", "notes/boat", "It is red", &[green]);
        }
    };
    let search = gbrain_query::Search { watch: Some(&change), ..t.brain.search() };
    let a = search.query(&Caller::member("alice"), &ask("boat", Mode::Hybrid, None)).unwrap();
    let said: Vec<(String, String)> = a.results.into_iter().flat_map(|r| r.replaced).map(|f| (f.fact, f.superseded_by.fact)).collect();
    assert_eq!(said, told(&[("It is green", "It is red"), ("It is blue", "It is red")]));
}
