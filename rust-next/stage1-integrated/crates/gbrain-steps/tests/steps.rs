//! The steps on a small invented brain in memory. Each test fails without the protection it names.

mod brain;

use brain::Brain;
use gbrain_steps::day::{Day, Zone};
use gbrain_steps::{Asked, Limits, Outcome, Stages, Verdict, run};
use std::time::Duration;

const BATTERY: [f64; 3] = [1.0, 0.0, 0.0];
const CLOSE: [f64; 3] = [0.9, 0.4, 0.0];
const FAR: [f64; 3] = [0.0, 0.2, 1.0];

/// Two founders met in Lisbon in two different years, a meeting that didn't happen, and a company that was just funded.
fn lisbon() -> Brain {
    let mut b = Brain::default();
    let volt = b.page("companies/volt-example", "company", "Volt Example", &["Volt Example makes solid batteries for scooters."]);
    let cell = b.page("companies/cell-example", "company", "Cell Example", &["Cell Example packs safer power cells for bikes."]);
    let alice = b.page("people/alice-example", "person", "Alice Example", &["Alice Example founded [Cell Example](../companies/cell-example.md)."]);
    b.alias(alice, "Lix Example");
    let bob = b.page("people/bob-example", "person", "Bob Example", &["Bob Example founded [Amp Example](../companies/amp-example.md)."]);
    let amp = b.page("companies/amp-example", "company", "Amp Example", &["Amp Example builds battery packs."]);
    for (page, v) in [(volt, BATTERY), (cell, CLOSE), (amp, CLOSE), (alice, FAR), (bob, FAR)] {
        b.vector(page, &v);
    }
    let deal = b.page("notes/deal", "note", "Deal", &["On 2026-12-01 we funded [Volt Example](../companies/volt-example.md), a battery company."]);
    b.on(deal, "2026-12-01");
    let lunch = b.page("notes/lunch", "meeting", "Lunch", &["In Lisbon I met Lix Example over lunch."]);
    b.on(lunch, "2025-03-04");
    let older = b.page("notes/older", "meeting", "Older lunch", &["In Lisbon I met [Bob Example](../people/bob-example.md)."]);
    b.on(older, "2024-03-04");
    b
}

const QUESTION: &str = "Which founder did I meet in Lisbon last year working on something like the battery company we recently funded?";

fn ask_with(b: &Brain, text: &str, change: impl Fn(&mut Asked, &mut Limits)) -> Outcome {
    let mut asked = Asked {
        text: text.into(),
        today: Day::parse("2026-12-22").unwrap(),
        zone: Zone::default(),
        me: None,
        us: vec![],
        found: vec![],
        count: 10,
        stages: Stages::default(),
    };
    let mut limits = Limits { time: Duration::from_secs(30), ..Limits::default() };
    change(&mut asked, &mut limits);
    run(&b.seen_by("alice"), &asked, &limits).unwrap()
}

fn ask(b: &Brain, text: &str) -> Outcome {
    ask_with(b, text, |_, _| {})
}

fn names(o: &Outcome) -> Vec<&str> {
    o.answers.iter().map(|a| a.name.as_str()).collect()
}

fn missing(o: &Outcome) -> &str {
    match &o.verdict {
        Verdict::Unsupported { missing } => missing,
        other => panic!("{other:?}"),
    }
}

fn why(o: &Outcome) -> String {
    o.nearly.iter().map(|s| s.why.as_str()).collect::<Vec<_>>().join("\n")
}

#[test]
fn every_part_of_the_answer_is_supported_and_says_where() {
    let b = lisbon();
    let o = ask(&b, QUESTION);
    assert_eq!((names(&o), &o.verdict, o.finished), (vec!["Alice Example"], &Verdict::Supported, true));
    let cited: Vec<&str> = o.answers[0].because.iter().flat_map(|s| &s.used).map(|c| c.slug.as_str()).collect();
    for slug in ["notes/lunch", "notes/deal", "companies/volt-example", "companies/cell-example", "people/alice-example"] {
        assert!(cited.contains(&slug), "{slug} isn't in {cited:?}");
    }
    assert!(why(&o).contains("notes/older says this of people/bob-example, but for 2024-03-04"), "{}", why(&o));
    let depends: Vec<&str> = o.depends().iter().map(|(n, _)| b.slug(*n)).collect();
    assert!(depends.contains(&"people/alice-example") && depends.contains(&"notes/lunch"), "{depends:?}");
    assert_eq!(o, ask(&b, QUESTION), "asked twice");
}

#[test]
fn without_support_for_one_part_there_is_no_answer() {
    for (slug, part) in
        [("notes/lunch", "met you in lisbon"), ("notes/deal", "invested_in"), ("companies/cell-example", "similar to companies/volt-example")]
    {
        let mut b = lisbon();
        b.purge(b.number(slug));
        let o = ask(&b, QUESTION);
        assert!(o.answers.is_empty(), "{slug}: {:?}", names(&o));
        assert!(missing(&o).to_lowercase().contains(part), "{slug}: {}", missing(&o));
    }
}

#[test]
fn a_page_the_caller_cannot_read_changes_nothing() {
    let before = lisbon();
    let mut after = lisbon();
    after.skip_number();
    // A second person who fits, a second page with the same name, and another date for the same meeting.
    let secret = after.page("private/supper", "meeting", "Supper", &["In Lisbon I met founder Carol Example, who builds batteries."]);
    let twin = after.page("private/lix-example", "person", "Lix Example", &["Lix Example is someone else."]);
    let no = after.page("private/no", "note", "No", &["My meeting with Lix Example in Lisbon was cancelled."]);
    for (page, date) in [(secret, "2025-06-01"), (twin, "2025-06-01"), (no, "2025-06-01")] {
        after.on(page, date);
        after.vector(page, &BATTERY);
        after.only(page, &["bob"]);
    }
    for tight in [false, true] {
        let ask = |b: &Brain| {
            ask_with(b, QUESTION, |_, limits| {
                if tight {
                    // The most a limit can be without cutting off what the caller may read.
                    limits.passages = 2;
                    limits.pages = 2;
                }
            })
        };
        let (a, b) = (ask(&before), ask(&after));
        assert_eq!(serde_json::to_string(&a).unwrap(), serde_json::to_string(&b).unwrap());
        assert_eq!(a.depends(), b.depends());
    }
    // The same pages do matter once the caller may read them.
    for page in [secret, twin, no] {
        after.only(page, &["alice"]);
    }
    assert_eq!((names(&ask(&before, QUESTION)), names(&ask(&after, QUESTION))), (vec!["Alice Example"], vec!["Carol Example"]));
}

#[test]
fn a_meeting_that_was_cancelled_is_not_one() {
    let mut b = lisbon();
    let no = b.page("notes/no", "note", "Correction", &["My 2025 meeting with Lix Example in Lisbon was cancelled."]);
    b.on(no, "2025-03-05");
    let o = ask(&b, QUESTION);
    assert!(missing(&o).contains("met you"), "{}", missing(&o));
    assert!(why(&o).contains("notes/no says this didn't happen"), "{}", why(&o));
    let o = ask_with(&b, QUESTION, |asked, _| asked.stages.beliefs = false);
    assert_eq!(names(&o), ["Alice Example"]);
    // The note can use another of the person's names.
    let mut b = lisbon();
    let no = b.page("notes/no", "note", "Correction", &["My 2025 meeting with Alice Example in Lisbon was cancelled."]);
    b.on(no, "2025-03-05");
    assert!(ask(&b, QUESTION).answers.is_empty());
}

#[test]
fn a_name_that_two_pages_share_is_unclear() {
    let mut b = lisbon();
    let twin = b.page("people/alice-example-2", "person", "Alice Example", &["Another Alice."]);
    let o = ask(&b, "Which companies did Alice Example found?");
    let Verdict::Unclear { choices, .. } = &o.verdict else { panic!("{:?}", o.verdict) };
    assert_eq!(choices, &["people/alice-example", "people/alice-example-2"]);
    b.purge(twin);
    assert_eq!(names(&ask(&b, "Which companies did Alice Example found?")), ["Cell Example"]);
    assert_eq!(names(&ask(&b, "Which companies did Lix Example found?")), ["Cell Example"]);
    let o = ask_with(&b, "Which companies did Lix Example found?", |asked, _| asked.stages.names = false);
    assert!(missing(&o).contains("no page is called"), "{}", missing(&o));
}

#[test]
fn a_job_that_ended_is_not_the_job_now() {
    let mut b = Brain::default();
    let dana = b.page("people/dana-example", "person", "Dana Example", &["A profile."]);
    let [old, new] = ["widget-example", "acme-example"].map(|c| b.page(&format!("companies/{c}"), "company", c, &["A company."]));
    b.link(dana, "works_at", old, dana, "joined widget-example", Some("2020-01-01"));
    b.link(dana, "works_at", old, dana, "left widget-example", None).end = Day::parse("2023-01-01").map(|d| gbrain_steps::day::Span::of(d, d));
    b.link(dana, "works_at", new, dana, "joined acme-example", Some("2023-02-01"));
    assert_eq!(names(&ask(&b, "Where does Dana Example work now?")), ["acme-example"]);
    assert_eq!(names(&ask(&b, "Where did Dana Example work in 2021?")), ["widget-example"]);
}

#[test]
fn what_was_replaced_is_shown_as_replaced_and_what_was_withdrawn_is_not_shown() {
    let mut b = Brain::default();
    let acme = b.page("companies/acme-example", "company", "Acme Example", &["Notes."]);
    let old = b.fact(acme, "Acme Example charges 10 dollars as its price", Some("2025-01-01"));
    let new = b.fact(acme, "Acme Example charges 20 dollars as its price", Some("2026-01-01"));
    b.replace(old, new);
    let said = |o: &Outcome| o.trace.iter().filter(|s| s.stage == "beliefs").map(|s| (s.used[0].quote.clone(), s.why.clone())).collect::<Vec<_>>();
    let now = said(&ask(&b, "What price does Acme Example charge?"));
    assert!(now.len() == 1 && now[0].0.contains("20 dollars"), "{now:?}");
    let then = said(&ask(&b, "What price did Acme Example charge in 2025?"));
    assert!(then.len() == 1 && then[0].0.contains("10 dollars") && then[0].1.contains("now: \"Acme Example charges 20"), "{then:?}");
    b.withdraw(new);
    assert_eq!(said(&ask(&b, "What price does Acme Example charge?")), []);
}

#[test]
fn a_limit_that_cuts_something_off_is_reported() {
    let mut b = Brain::default();
    let fund = b.page("companies/fund-a", "company", "Fund A", &["A fund."]);
    for n in 0..5 {
        let company = b.page(&format!("companies/c{n}-example"), "company", &format!("C{n} Example"), &["A company."]);
        b.link(fund, "invested_in", company, fund, "invested", None);
    }
    let text = "Which companies did Fund A invest in?";
    let o = ask(&b, text);
    assert_eq!((names(&o).len(), o.finished), (5, true), "{:?}", o.verdict);
    let o = ask_with(&b, text, |_, limits| limits.links = 3);
    assert_eq!((names(&o).len(), o.finished), (3, false));
    let o = ask_with(&b, text, |_, limits| limits.pages = 3);
    assert_eq!((names(&o).len(), o.finished), (3, false));
    let o = ask_with(&b, text, |_, limits| limits.time = Duration::ZERO);
    assert!(!o.finished);
    for n in 0..5 {
        b.page(&format!("notes/deal-{n}"), "note", "Deal", &[&format!("We funded [C{n} Example](../companies/c{n}-example.md).")]);
    }
    assert_eq!((names(&ask(&b, "Which companies did we fund?")).len(), ask(&b, "Which companies did we fund?").finished), (5, true));
    let o = ask_with(&b, "Which companies did we fund?", |_, limits| limits.passages = 3);
    assert!(names(&o).len() < 5 && !o.finished);
}
