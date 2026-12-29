//! What there is to say about somebody at a glance, what happened to him and what was changed lately, for whoever asks.

mod team;

use gbrain_query::cards::{Cards, History, Salient};
use gbrain_query::links::{Ask, Told};
use gbrain_records::store::Error;
use serde_json::{Value, json};
use std::time::UNIX_EPOCH;
use team::{Test, caller};

impl Test {
    fn asks(&self, who: &str, ask: &Ask) -> Told {
        let brain = self.brain();
        brain.links(|| caller(brain, who), ask).unwrap().1
    }
    fn refused(&self, ask: &Ask) -> String {
        match self.brain().links(|| caller(self.brain(), "olga"), ask) {
            Err(Error::Refused(why)) => why,
            other => panic!("{other:?}"),
        }
    }
    fn card(&self, who: &str, name: &str) -> Value {
        self.asks(who, &Ask::Cards(Cards { first: Some(first(who)), ..card(name) })).rows.remove(0)
    }
    fn history(&self, who: &str, slug: &str) -> Vec<Value> {
        self.asks(who, &Ask::History(History { first: Some(first(who)), ..history(slug) })).rows
    }
    fn lately(&self, who: &str, prefixes: &[&str]) -> Vec<String> {
        let ask = Salient { since: 0, prefixes: prefixes.iter().map(|p| (*p).into()).collect(), limit: 50 };
        self.asks(who, &Ask::Salient(ask)).rows.iter().map(|r| r["slug"].as_str().unwrap().into()).collect()
    }
}
fn first(who: &str) -> String {
    if ["alice", "bob"].contains(&who) { who } else { "team" }.into()
}
fn card(name: &str) -> Cards {
    Cards { names: vec![name.into()], linked: true, facts: 5, ..Cards::default() }
}
fn history(slug: &str) -> History {
    History { slug: slug.into(), limit: 50, ..History::default() }
}
fn all(rows: &Value, fields: &[&str]) -> Vec<String> {
    let of = |r: &Value| fields.iter().map(|f| r[f].as_str().map_or_else(|| r[f].to_string(), Into::into)).collect::<Vec<String>>().join(" ");
    rows.as_array().unwrap().iter().map(of).collect()
}
fn today(days: i32) -> String {
    let now = gbrain_save::time::today(UNIX_EPOCH.elapsed().unwrap().as_secs());
    gbrain_steps::day::Day::parse(&now).unwrap().plus(days).to_string()
}
fn timeline(lines: &[(&str, &str)]) -> String {
    let lines: String = lines.iter().map(|(day, what)| format!("- **{day}** | notes — {what}\n")).collect();
    format!("\n---\n\n## Timeline\n\n{lines}")
}

/// Bob was at Acme until 2025 and is at Widget Co now.
fn small(name: &str) -> Test {
    let t = Test::new(name);
    t.write("team", "companies/acme-example", "---\ntype: company\ntitle: Acme Example\naliases: [Acme, ACME Inc]\nsummary: Makes widgets for everybody.\n---\n# Acme Example\n\nSomething else.\n");
    t.write("team", "companies/widget-co", "---\ntype: company\ntitle: Widget Co\n---\n# Widget Co\n\nSells widgets.\n");
    let links = "\n## Links\n\n<!--- gbrain:links:begin -->\n| to | type | source | valid_from | valid_until | context |\n|---|---|---|---|---|---|\n| companies/acme-example | works_at | manual | 2020-02-01 | 2025-06-30 | was its engineer |\n| companies/widget-co | works_at | manual | 2025-07-01 | | leads design |\n<!--- gbrain:links:end -->\n";
    let events = timeline(&[("2020-02-01", "Started at Acme"), (&today(-10), "Gave a talk"), (&today(20), "Will move")]);
    t.write("team", "people/bob-example", &format!("---\ntype: person\ntitle: Bob Example\nstatus: active\n---\n# Bob Example\n\nBob builds things at Acme Example. He also sails.\n{links}{events}"));
    let kickoff = "---\ntype: meeting\ntitle: Kickoff\ndate: 2026-03-01\nattendees: [people/bob-example]\n---\n# Kickoff\n\nWith [[people/bob-example]].\n";
    t.write("team", "meetings/kickoff", &format!("{kickoff}{}", timeline(&[("2026-03-01", "Bob Example showed the plan"), ("2026-03-02", "The others went home")])));
    t.write("team", "meetings/retro", "---\ntype: meeting\ntitle: Retro\ndate: 2026-04-01\nattendees: [people/bob-example]\n---\n# Retro\n\n---\n\n## Timeline\n\n- **2026-04-01** | notes — Bob example was late\n");
    t
}

#[test]
fn a_card_says_who_it_is_and_how_he_stands() {
    let t = small("card");
    t.remember("olga", "Bob sends the plan by Friday", json!({ "entity": "people/bob-example", "kind": "commitment", "visibility": "world" }));
    let old = t.remember("olga", "Bob lives in Lisbon", json!({ "entity": "people/bob-example", "visibility": "world", "valid_from": "2020-01-01" }));
    t.remember("olga", "Bob lives in Porto", json!({ "entity": "people/bob-example", "visibility": "world", "valid_from": "2025-01-01", "replaces": old }));
    let c = t.card("nobody", "Bob Example");
    assert_eq!((&c["slug"], &c["source_id"], &c["type"], &c["title"], &c["page_status"]), (&json!("people/bob-example"), &json!("team"), &json!("person"), &json!("Bob Example"), &json!("active")));
    assert_eq!(c["summary"], "Bob builds things at Acme Example.");
    assert_eq!((&c["last_timeline_date"], c["updated_at"].as_str().is_some()), (&json!(today(20)), true));
    assert_eq!(all(&c["open_threads"], &["kind", "text"]), ["commitment Bob sends the plan by Friday", "recent_event Will move", "recent_event Gave a talk"]);
    assert_eq!((&c["active_fact_count"], all(&c["facts"], &["fact"])), (&json!(2), vec!["Bob sends the plan by Friday".into(), "Bob lives in Porto".into()]));
    let edges = all(&c["edges"], &["direction", "type", "slug", "status", "since", "until"]);
    assert_eq!(edges, [
        "out works_at companies/widget-co live 2025-07-01 null",
        "out attended meetings/kickoff event null null",
        "out attended meetings/retro event null null",
        "out works_at companies/acme-example ended 2020-02-01 2025-06-30",
        "in mentions meetings/kickoff reference null null",
    ]);
    assert_eq!(all(&c["ties"], &["slug", "status", "untilUpperBound"]), ["companies/acme-example ended false", "companies/widget-co live false"]);
    assert_eq!((&c["backlink_count"], &c["referenced_by_count"]), (&json!(1), &json!(1)));
    let acme = t.card("bob", "acme inc");
    assert_eq!((&acme["slug"], &acme["summary"], &acme["aka"]), (&json!("companies/acme-example"), &json!("Makes widgets for everybody."), &json!(["ACME Inc", "Acme"])));
    assert_eq!((&acme["ties"], all(&acme["edges"], &["direction", "slug", "status"])), (&json!([]), vec!["in people/bob-example ended".to_owned()]));

    let brief = t.asks("bob", &Ask::Cards(Cards { names: vec!["Bob Example".into(), "Bobb Exampel".into(), "zzzz".into()], brief: true, ..Cards::default() })).rows;
    assert_eq!((&brief[0]["lead"], &brief[0]["edges"]), (&json!("Bob builds things at Acme Example. He also sails."), &Value::Null));
    assert_eq!((&brief[1]["found"], &brief[1]["others"][0]["slug"]), (&json!(false), &json!("people/bob-example")));
    assert_eq!(brief[2], json!({ "found": false, "name": "zzzz", "others": [] }));
}

#[test]
fn a_name_means_the_likeliest_page_of_the_first_source() {
    let t = Test::new("means");
    t.write("team", "people/sam", "---\ntype: person\ntitle: Samuel Example\n---\nOf the team.\n");
    t.write("team", "notes/about-sam", "---\ntype: note\ntitle: Sam\n---\nA note.\n");
    t.write("team", "dogs/rex", "---\ntype: animal\ntitle: Rex\naliases: [Sam]\n---\nA dog.\n");
    t.write("bob", "people/sam", "---\ntype: person\ntitle: Sam\n---\nBob's friend.\n");
    let who = |who: &str| {
        let c = t.card(who, "sam");
        (format!("{} {}", c["source_id"].as_str().unwrap(), c["slug"].as_str().unwrap()), all(&c["others"], &["source_id", "slug"]))
    };
    // An alias comes first, then a title, then the end of a slug.
    let team = ["team notes/about-sam", "team people/sam"];
    assert_eq!(who("alice"), ("team dogs/rex".into(), team.map(Into::into).to_vec()));
    assert_eq!(who("bob"), ("bob people/sam".into(), vec!["team dogs/rex".into(), team[0].into(), team[1].into()]));
    let slug = t.card("alice", "people/sam");
    assert_eq!((&slug["title"], &slug["others"]), (&json!("Samuel Example"), &json!([])));
}

#[test]
fn the_pages_that_link_to_it_are_told_by_type() {
    let t = Test::new("linking");
    t.write("team", "people/hub", "---\ntype: person\ntitle: Hub\n---\nKnown by all.\n");
    for n in 1..=12 {
        t.write("team", &format!("meetings/m{n:02}"), &format!("---\ntype: meeting\ntitle: M{n}\ndate: 2026-01-{n:02}\n---\n[[people/hub]]\n"));
    }
    t.write("team", "notes/one", "---\ntype: note\ntitle: One\ndate: 2026-02-01\n---\n[[people/hub]]\n");
    let c = t.card("bob", "hub");
    assert_eq!(all(&c["referenced_by"], &["type", "total"]), ["note 1", "meeting 12"]);
    let meetings = &c["referenced_by"][1];
    assert_eq!((meetings["rows"].as_array().unwrap().len(), &meetings["rows"][0]["slug"]), (10, &json!("meetings/m12")));
    assert_eq!((&meetings["after"], &c["referenced_by"][0]["after"]), (&json!(["2026-01-03", "team", "meetings/m03"]), &Value::Null));
    assert_eq!((&c["referenced_by_count"], c["edges"].as_array().unwrap().len()), (&json!(13), 10));
}

#[test]
fn a_history_is_told_from_the_first_day_to_the_last() {
    let t = small("history");
    let porto = json!({ "entity": "people/bob-example", "visibility": "world", "valid_from": "2021-05-05" });
    let old = t.remember("olga", "Bob lives in Porto", porto);
    t.remember("olga", "Bob lives in Lisbon", json!({ "entity": "people/bob-example", "visibility": "world", "valid_from": "2023-05-05", "replaces": old }));
    let gone = t.remember("olga", "Bob is a pilot", json!({ "entity": "people/bob-example", "visibility": "world", "valid_from": "2022-05-05" }));
    t.ok("olga", "forget", &json!({ "id": gone, "reason": "wrong" }));
    t.remember("olga", "Bob likes tea", json!({ "entity": "people/bob-example", "visibility": "world" }));
    let rows = t.history("nobody", "people/bob-example");
    assert_eq!(rows[0], json!({ "slug": "people/bob-example", "source_id": "team", "title": "Bob Example", "page": true }));
    let said = all(&json!(rows[1..]), &["text", "status", "page_slug"]);
    let kickoff = "Bob Example showed the plan active meetings/kickoff";
    assert_eq!(said[..4], ["Started at Acme active people/bob-example", "Bob lives in Porto superseded people/bob-example", "Bob lives in Lisbon active people/bob-example", kickoff]);
    assert_eq!(said[4..], ["Bob example was late active meetings/retro", "Gave a talk active people/bob-example", "Will move active people/bob-example"]);
    // The newest stay.
    let some = |h: History| t.asks("bob", &Ask::History(h));
    let two = some(History { limit: 2, ..history("people/bob-example") });
    assert_eq!((two.rows.len(), &two.rows[1..], two.cut), (3, &rows[6..], true));
    let within = some(History { from: Some("2021-05-05".into()), to: Some("2026-03-01".into()), ..history("people/bob-example") });
    assert_eq!((&within.rows[1..], within.cut), (&rows[2..5], false));
    // Somebody without a page.
    t.remember("olga", "Zoe moved to Rome", json!({ "entity": "people/zoe-example", "visibility": "world", "valid_from": "2026-02-02" }));
    let zoe = t.history("bob", "people/zoe-example");
    assert_eq!((&zoe[0]["page"], &zoe[1]["text"], zoe.len()), (&json!(false), &json!("Zoe moved to Rome"), 2));
    assert_eq!(t.history("bob", "people/nobody"), [Value::Null; 0]);
}

#[test]
fn what_he_cannot_read_changes_nothing_that_he_is_told() {
    let t = small("hidden");
    let bob = |fact: &str, more: Value| {
        let mut all = json!({ "entity": "people/bob-example", "source_id": "team" });
        all.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        t.remember("olga", fact, all)
    };
    bob("Bob lives in Porto", json!({ "visibility": "world", "valid_from": "2021-05-05" }));
    let of = |who: &str| (t.history(who, "people/bob-example"), t.card(who, "Bob Example")["updated_at"].clone());
    let before = of("bob");
    assert!(before.0.iter().any(|r| r["text"] == "Bob lives in Porto" && r["status"] == "active"));
    std::thread::sleep(std::time::Duration::from_millis(1100));
    bob("Bob has an illness", json!({ "visibility": "private", "valid_from": "2022-05-05" }));
    assert_eq!(of("bob"), before);
    assert_eq!(of("olga").0.len(), before.0.len() + 1);
    bob("Bob likes tea", json!({ "visibility": "world" }));
    assert_ne!(of("bob").1, before.1);
    // `remember` refuses that a private fact replaces an open one, but a file can say so.
    let rows = "| 1 | ~~Ada lives in Oslo~~ | fact | 0.9 | world | medium | 2023-01-01 | | chat | superseded by #2 |\n| 2 | Ada hides in Bergen | fact | 1.0 | private | medium | 2024-05-01 | | chat | |\n";
    let head = "| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|";
    let ada = |rows: &str| t.write("team", "people/ada-moss", &format!("---\ntype: person\ntitle: Ada Moss\n---\n# Ada Moss\n\n## Facts\n\n<!--- gbrain:facts:begin -->\n{head}\n{rows}<!--- gbrain:facts:end -->\n"));
    ada(rows);
    let oslo = |who: &str| all(&json!(t.history(who, "people/ada-moss")[1..]), &["text", "status"]);
    assert_eq!(oslo("olga"), ["Ada lives in Oslo superseded", "Ada hides in Bergen active"]);
    let told = |who: &str| (t.history(who, "people/ada-moss"), t.card(who, "Ada Moss")["updated_at"].clone());
    let before = told("bob");
    std::thread::sleep(std::time::Duration::from_millis(1100));
    ada(&format!("{rows}| 3 | Ada is ill | fact | 1.0 | private | medium | 2025-05-01 | | chat | |\n"));
    assert_eq!((told("bob"), oslo("olga").len()), (before.clone(), 3));
    // What was saved as private stays it, also if a file calls it open, and whatever else its row says then.
    for (bergen, more) in [("private", ""), ("world", ""), ("world", "from her sister")] {
        std::thread::sleep(std::time::Duration::from_millis(1100));
        ada(&format!("{}| 3 | Ada is ill | fact | 1.0 | world | medium | 2025-05-01 | | chat | {more} |\n", rows.replace("private", bergen)));
        assert_eq!((told("bob"), oslo("olga").len()), (before.clone(), 3), "{bergen} {more}");
    }
    assert!(!oslo("bob").iter().any(|r| r.contains("superseded") || r.contains("Bergen")), "{:?}", oslo("bob"));
}

#[test]
fn what_was_changed_lately_is_told() {
    let t = small("lately");
    t.write("team", "briefings/today", "---\ntype: note\n---\nWhat was changed.\n");
    assert_eq!(t.lately("bob", &["meetings/"]).len(), 2);
    assert_eq!((t.lately("bob", &[]).len(), t.lately("bob", &["briefings/"])), (5, vec!["briefings/today".into()]));
    let none = Salient { since: i64::MAX, prefixes: vec![], limit: 50 };
    assert_eq!(t.asks("bob", &Ask::Salient(none)), Told::default());
}

#[test]
fn nobody_hears_of_what_he_may_not_read() {
    let t = small("private");
    t.remember("olga", "Bob likes tea", json!({ "entity": "people/bob-example", "visibility": "world", "valid_from": "2024-01-01" }));
    let before = ["bob", "nobody"].map(|who| everything(&t, who));
    let events = timeline(&[("2026-05-01", "Bob Example sold it all")]);
    let hidden = "---\ntype: secretplan\ntitle: Bob\naliases: [Bob Example, Hidden]\nvisibility: private\ndate: 2026-05-05\n---\n# Bob\n\nTo let [[people/bob-example]] go, see [[companies/acme-example]].\n";
    t.write("team", "deals/bob-example", &format!("{hidden}{events}"));
    t.write("team", "companies/hidden-example", "---\ntype: company\nvisibility: private\nkey_people: [people/bob-example]\n---\n# Hidden Example\n");
    t.write("alice", "people/bob-example", &format!("---\ntype: person\ntitle: Bob Example\n---\nAlice's notes on [[team:people/bob-example]].\n{events}"));
    t.remember("olga", "Bob Example is ill", json!({ "entity": "people/bob-example", "visibility": "private", "kind": "commitment", "valid_from": "2026-05-02" }));
    t.remember("olga", "Yan is a spy", json!({ "entity": "people/yan-example", "visibility": "private", "valid_from": "2026-05-02" }));
    t.remember("alice", "Bob owes me ten", json!({ "entity": "people/bob-example", "visibility": "private", "kind": "commitment", "valid_from": "2026-05-02" }));
    assert_eq!(["bob", "nobody"].map(|who| everything(&t, who)), before);

    let owner = t.card("olga", "people/bob-example");
    assert_eq!((&owner["active_fact_count"], &owner["open_threads"][0]["text"], &owner["source_id"]), (&json!(2), &json!("Bob Example is ill"), &json!("team")));
    assert_eq!(all(&owner["referenced_by"], &["type"])[0], "secretplan");
    assert_eq!(t.card("olga", "hidden")["slug"], "deals/bob-example");
    assert!(all(&json!(t.history("olga", "people/bob-example")[1..]), &["text"]).contains(&"Bob Example sold it all".into()));
    assert_eq!(t.history("local", "people/yan-example").len(), 2);
    // What she has of her own about him is hers.
    let own = t.card("alice", "people/bob-example");
    assert_eq!((&own["source_id"], all(&own["facts"], &["fact"])), (&json!("alice"), vec!["Bob owes me ten".into(), "Bob likes tea".into()]));
}
/// All that somebody hears about these names.
fn everything(t: &Test, who: &str) -> Vec<Told> {
    let names = ["bob", "Bob Example", "people/bob-example", "deals/bob-example", "Hidden", "hidden example", "acme", "people/yan-example", "yan"];
    let names: Vec<String> = names.map(Into::into).to_vec();
    let mut out = Vec::new();
    for brief in [false, true] {
        out.push(t.asks(who, &Ask::Cards(Cards { names: names.clone(), brief, ..card("") })));
    }
    out.extend(names.iter().map(|n| t.asks(who, &Ask::History(history(n)))));
    out.extend(["", "deals/", "people/"].map(|p| {
        let mut told = t.asks(who, &Ask::Salient(Salient { since: 0, prefixes: vec![p.into()], limit: 50 }));
        // It falls with every second that goes by.
        told.rows.iter_mut().for_each(|r| r["score"] = Value::Null);
        told
    }));
    out
}

#[test]
fn what_cannot_be_asked_is_refused() {
    let t = Test::new("refuse");
    let many = Cards { names: vec!["x".into(); 51], ..Cards::default() };
    assert!(t.refused(&Ask::Cards(many)).starts_with("too_many_names"));
    assert!(t.refused(&Ask::History(History { limit: 0, ..history("x") })).starts_with("limit_out_of_range"));
    assert!(t.refused(&Ask::Salient(Salient::default())).starts_with("limit_out_of_range"));
}
