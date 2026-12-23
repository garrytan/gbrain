//! Real pages, with facts, takes, a timeline and links: what the store has of them is the same after saves, after commits of others, and after the
//! store was deleted and made again.

use common::*;
use gbrain_records::rows::{Body, Chunk, Fact, Link, Page, Take, TimelineEntry};
use gbrain_sources::{Brain, State};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

mod common;

const ALICE: &str = "---
title: Alice Example
type: person
company: acme-example
tags: [founder, tea]
visibility: world
---
Alice runs [[companies/acme-example]] and knows [Bob](bob-example.md).

## Facts

<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|---|---|---|---|---|---|---|---|---|
| 1 | ~~Lives in Oslo~~ | fact | 0.9 | world | medium | 2023-01-01 |  | chat | superseded by #2 |
| 2 | Lives in Bergen | fact | 1.0 | world | medium | 2024-05-01 |  | chat |  |
| 3 | Looks for a new job | fact | 0.8 | private | high |  |  | chat |  |
<!--- gbrain:facts:end -->

## Takes

<!--- gbrain:takes:begin -->
| # | claim | kind | who | weight | since | source |
|---|---|---|---|---|---|---|
| 1 | She will move again | bet | people/bob-example | 0.65 | 2024-06 | lunch |
<!--- gbrain:takes:end -->

<!-- timeline -->

- **2024-05-01** | chat — Moved to Bergen
";
const ACME: &str = "---
title: Acme Example
type: company
investors: [Fund A, \"[[people/bob-example]]\"]
---
Makes widgets.

<!--- gbrain:links:begin -->
| to | type | source | valid_from | valid_until | context |
|---|---|---|---|---|---|
| people/alice-example | founded_by | manual | 2020-01-01 |  | from the register |
<!--- gbrain:links:end -->
";
const MEETING: &str = "---
type: meeting
date: 2024-05-03
attendees: [Alice Example, bob-example]
---
# Pricing

- agreed on the price, see [[companies/acme-example#Pricing|Acme]]
";

fn start(name: &str) -> Test {
    let mut t = Test::new(name);
    t.b = None;
    t.options.engine.pages = Some(Arc::new(gbrain_pages::Files));
    t.made_again();
    for (path, text) in [
        ("people/alice-example.md", ALICE),
        ("people/bob-example.md", "Bob.\n"),
        ("companies/acme-example.md", ACME),
        ("meetings/2024-05-03 pricing.md", MEETING),
        ("meetings/README.md", "How to write meetings down.\n"),
    ] {
        t.by_hand(path, Some(text));
    }
    t.commits();
    t
}
/// All rows of all pages, with names instead of numbers, which a new store gives anew.
fn rows(b: &Brain) -> Vec<Value> {
    let v = b.engine().store.snapshot().unwrap();
    let r = v.unchecked();
    let name = |id: u64| r.get::<Page>(id, 0).unwrap().map(|p| p.slug);
    fn plain(row: &impl Serialize) -> Value {
        let mut v = serde_json::to_value(row).unwrap();
        let o = v.as_object_mut().unwrap();
        for f in [
            "uid",
            "updated_lsn",
            "text_lsn",
            "versions",
            "waits",
            "to",
            "to_slug",
            "page",
            "about",
            "event_page",
            "superseded_by",
        ] {
            o.remove(f);
        }
        v
    }
    let mut pages = Vec::new();
    r.scan((0, 0), None, |id, _, p: Page| {
        pages.push((id, p));
        Ok(true)
    })
    .unwrap();
    let mut out = Vec::new();
    for (id, p) in pages {
        let on = |kind: &str, v: Value| json!([p.slug, kind, v]);
        out.push(on("page", plain(&p)));
        out.push(on("text", plain(&r.get::<Body>(id, 0).unwrap().unwrap())));
        for (n, c) in r.children::<Chunk>(id).unwrap() {
            out.push(on("passage", json!([n, plain(&c)])));
        }
        for (_, l) in r.children::<Link>(id).unwrap() {
            out.push(on(
                "link",
                json!([name(l.to).unwrap_or(l.to_slug.clone()), plain(&l)]),
            ));
        }
        for (_, e) in r.children::<TimelineEntry>(id).unwrap() {
            out.push(on("entry", plain(&e)));
        }
        for (_, t) in r.children::<Take>(id).unwrap() {
            out.push(on("take", plain(&t)));
        }
        for f in r.facts_of(id).unwrap() {
            let f = r.get::<Fact>(f, 0).unwrap().unwrap();
            let by = r.get::<Fact>(f.superseded_by, 0).unwrap().map(|f| f.text);
            out.push(on(
                "fact",
                json!([name(f.page), name(f.about), by, plain(&f)]),
            ));
        }
    }
    out.sort_by_key(ToString::to_string);
    out
}
fn same_again(t: &mut Test) -> Vec<Value> {
    let was = rows(t);
    t.made_again();
    t.commits();
    let is = rows(t);
    for (a, b) in was.iter().zip(&is) {
        assert_eq!(a, b);
    }
    assert_eq!(was.len(), is.len());
    was
}
fn of<'a>(rows: &'a [Value], slug: &str, kind: &str) -> Vec<&'a Value> {
    let ours = rows.iter().filter(|r| r[0] == slug && r[1] == kind);
    ours.map(|r| &r[2]).collect()
}

#[test]
fn everything_on_a_page_comes_back() {
    let mut t = start("pages");
    let all = same_again(&mut t);
    let mut n = BTreeMap::new();
    for r in &all {
        *n.entry(r[1].as_str().unwrap()).or_insert(0) += 1;
    }
    println!("{n:?}");
    // Three facts, each on Alice's page and about her. The first says what came instead.
    let facts = of(&all, "people/alice-example", "fact");
    assert_eq!(facts.len(), 3);
    let oslo = facts
        .iter()
        .find(|f| f[3]["text"] == "Lives in Oslo")
        .unwrap();
    assert_eq!(
        (&oslo[2], &oslo[3]["expired_at"]),
        (&json!("Lives in Bergen"), &json!("2024-05-01"))
    );
    // What isn't for everybody is in no passage.
    let passages = of(&all, "people/alice-example", "passage");
    let text = format!("{passages:?}");
    assert!(
        text.contains("Lives in Bergen")
            && !text.contains("new job")
            && !text.contains("move again")
    );
    let links = |slug| -> Vec<(String, String)> {
        let all = of(&all, slug, "link").into_iter();
        let text = |v: &Value| v.as_str().unwrap_or_default().to_string();
        all.map(|l| (text(&l[1]["kind"]), text(&l[0]))).collect()
    };
    let has = |slug, kind: &str, to: &str| {
        assert!(
            links(slug).contains(&(kind.into(), to.into())),
            "{slug} {kind} {to}: {:?}",
            links(slug)
        )
    };
    has("people/alice-example", "works_at", "companies/acme-example");
    has("people/alice-example", "mentions", "people/bob-example");
    has(
        "companies/acme-example",
        "founded_by",
        "people/alice-example",
    );
    has("companies/acme-example", "investors", "people/bob-example");
    has(
        "meetings/2024-05-03-pricing",
        "attendees",
        "people/alice-example",
    );
    has(
        "meetings/2024-05-03-pricing",
        "mentions",
        "companies/acme-example",
    );
    assert!(of(&all, "meetings/readme", "page").is_empty());
}

#[test]
fn saves_and_edits_of_others_leave_the_store_as_a_new_one_would_be() {
    let mut t = start("pages-edits");
    let moved = ALICE.replace("| 2 | Lives in Bergen |", "| 2 | ~~Lives in Bergen~~ |").replace("<!--- gbrain:facts:end", "| 4 | Lives in Tromsø | fact | 1.0 | world | medium | 2025-02-01 |  | chat |  |\n<!--- gbrain:facts:end");
    t.put("s1", "people/alice-example.md", Some(&moved));
    // It counts before Git has it, and the same when the store is lost meanwhile.
    assert_eq!(of(&rows(&t), "people/alice-example", "fact").len(), 4);
    same_again(&mut t);
    assert!(matches!(t.state("s1"), State::InGit { .. }));
    t.by_hand(
        "companies/acme-example.md",
        Some(&ACME.replace("Fund A", "Fund B")),
    );
    t.by_hand("people/bob-example.md", None);
    t.commits();
    let all = rows(&t);
    // A new store has never heard of the page that is gone.
    let live: Vec<Value> = all
        .into_iter()
        .filter(|r| r[0] != "people/bob-example")
        .collect();
    t.made_again();
    let again = rows(&t);
    assert_eq!(live.len(), again.len());
    for (a, b) in live.iter().zip(&again) {
        assert_eq!(a, b);
    }
}
