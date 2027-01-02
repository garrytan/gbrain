//! A reranker can only change the order, and what the caller can't read never reaches it.

use gbrain_query::brain::Brain;
use gbrain_query::rerank::Rerank;
use gbrain_query::{Answer, Ask};
use gbrain_records::access::Caller;
use gbrain_records::rows::{Body, Change, Chunk, Member, Page, Settings, Source};
use serde_json::json;
use std::path::PathBuf;

struct Test(Brain, PathBuf);

impl Drop for Test {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.1);
    }
}

fn put(brain: &Brain, slug: &str, text: &str, frontmatter: serde_json::Value, revision: &str) {
    let change = Change::PutPage {
        page: Page { frontmatter, source: "s".into(), slug: slug.into(), kind: "note".into(), title: "Note".into(), content_hash: "h".into(), revision: revision.into(), ..Page::default() },
        body: Body { truth: text.into(), ..Body::default() },
        chunks: vec![Chunk { text: text.into(), ..Chunk::default() }],
        links: vec![],
        entries: vec![],
        expected_revision: None,
        at: "2026-01-01T00:00:00Z".into(),
    };
    brain.save(&change, &[].into()).unwrap();
}

fn brain(name: &str, hidden: bool) -> Test {
    let dir = std::env::temp_dir().join(format!("gbrain-rerank-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let brain = Brain::create(&dir, &[].into()).unwrap();
    let save = |change: &Change| drop(brain.save(change, &[].into()).unwrap());
    save(&Change::PutSource(Source { id: "s".into(), ..Source::default() }));
    save(&Change::PutMember(Member { id: "alice".into(), ..Member::default() }));
    save(&Change::PutSettings(Settings { owner: "bob".into() }));
    for i in 0..30 {
        if hidden {
            put(&brain, &format!("private/n-{i}"), &format!("The kettle kettle secret {i}"), json!({ "visibility": "private" }), "r");
        }
        put(&brain, &format!("notes/n-{i:02}"), &format!("The kettle number {i} whistles{}", " softly".repeat(i)), json!({}), "r");
    }
    Test(brain, dir)
}

fn ask(t: &Test, rerank: Option<Rerank>, limit: usize, offset: usize) -> Answer {
    let ask = Ask { text: "kettle".into(), mode: gbrain_query::Mode::Keyword, limit, offset, rerank, ..Ask::default() };
    t.0.search().query(&Caller::member("alice"), &ask).unwrap()
}

fn first(first: usize) -> Option<Rerank> {
    Some(Rerank { first, order: None })
}

/// The host's two questions, with a model that likes the last passage best.
fn backwards(t: &Test, limit: usize, offset: usize) -> Answer {
    let asked = ask(t, first(25), limit, offset);
    let order: Vec<String> = asked.passages.iter().rev().map(|p| p.id.clone()).collect();
    if order.is_empty() { asked } else { ask(t, Some(Rerank { first: 25, order: Some(order) }), limit, offset) }
}

fn slugs(a: &Answer) -> Vec<&str> {
    a.results.iter().map(|r| r.citation.slug.as_str()).collect()
}

#[test]
fn the_first_passages_change_places_and_nothing_else_does() {
    let t = brain("order", false);
    let plain = ask(&t, None, 40, 0);
    assert!(plain.passages.is_empty());
    let asked = ask(&t, first(25), 40, 0);
    assert_eq!(slugs(&asked), slugs(&plain));
    let read: Vec<(&str, &str)> = plain.results[..25].iter().map(|r| (r.title.as_str(), r.text.as_str())).collect();
    assert_eq!(asked.passages.iter().map(|p| (p.title.as_str(), p.text.as_str())).collect::<Vec<_>>(), read);
    let better = backwards(&t, 40, 0);
    let mut want = slugs(&plain);
    want[..25].reverse();
    assert_eq!(slugs(&better), want);
    assert!(better.passages.is_empty() && better.finished);
    assert!(better.results.is_sorted_by(|a, b| a.score >= b.score));
    // What is shown first comes from all 25, however few are asked for.
    assert_eq!(slugs(&backwards(&t, 3, 0)), want[..3]);
    assert_eq!(ask(&t, first(3), 3, 0).passages.len(), 3);
}

#[test]
fn paging_shows_every_page_once_and_no_model_is_asked_for_nothing() {
    let t = brain("paging", false);
    let pages: Vec<Answer> = [0, 10, 20, 25].map(|offset| backwards(&t, if offset == 20 { 5 } else { 10 }, offset)).into();
    let mut found: Vec<&str> = pages.iter().flat_map(slugs).collect();
    assert_eq!(found, slugs(&backwards(&t, 40, 0)));
    found.sort_unstable();
    found.dedup();
    assert_eq!(found.len(), 30);
    assert_eq!((ask(&t, first(25), 10, 24).passages.len(), ask(&t, first(25), 10, 25).passages.len()), (25, 0));
}

#[test]
fn a_model_never_gets_what_the_caller_cannot_read() {
    let (alone, among) = (brain("alone", false), brain("among", true));
    let show = |t: &Test| serde_json::to_string_pretty(&(ask(t, first(25), 10, 0), backwards(t, 10, 0))).unwrap();
    assert_eq!(show(&alone), show(&among));
    assert!(!show(&among).contains("secret"));
}

#[test]
fn a_page_that_its_owner_keeps_from_embedding_models_goes_to_no_reranker_and_keeps_its_place() {
    let t = brain("stays", false);
    let place = |slug: &str, a: &Answer| slugs(a).iter().position(|s| *s == slug);
    let before = ask(&t, None, 40, 0);
    put(&t.0, "notes/n-02", "The kettle number 2 whistles softly softly", json!({ "embed_skip": true }), "r2");
    put(&t.0, "notes/n-03", "The kettle number 3 whistles softly softly softly", json!({ "embed_skip": { "reason": "oversized" } }), "r2");
    let asked = ask(&t, first(25), 40, 0);
    assert_eq!(asked.passages.len(), 25);
    let sent = |n: &str| asked.passages.iter().any(|p| p.text.contains(n));
    assert!(!sent("number 2 ") && sent("number 3 "));
    let better = backwards(&t, 40, 0);
    assert_eq!(place("notes/n-02", &better), place("notes/n-02", &before));
    assert_ne!(place("notes/n-03", &better), place("notes/n-03", &before));
    assert_eq!(better.results.len(), 30);
}

#[test]
fn a_page_that_was_closed_or_changed_while_the_model_read_it_takes_no_place_by_the_order() {
    let t = brain("meanwhile", false);
    let asked = ask(&t, first(25), 10, 0);
    let order: Vec<String> = asked.passages.iter().rev().map(|p| p.id.clone()).collect();
    let (closed, changed) = (asked.passages[24].id.split('\n').nth(1).unwrap().to_owned(), asked.passages[23].id.split('\n').nth(1).unwrap().to_owned());
    put(&t.0, &closed, "The kettle is mine alone", json!({ "visibility": "private" }), "r2");
    put(&t.0, &changed, "Nothing about it any more", json!({}), "r2");
    let better = ask(&t, Some(Rerank { first: 25, order: Some(order.clone()) }), 40, 0);
    assert!(!slugs(&better).contains(&closed.as_str()) && !slugs(&better).contains(&changed.as_str()));
    let left: Vec<&str> = order[2..].iter().map(|id| id.split('\n').nth(1).unwrap()).collect();
    assert_eq!(slugs(&better)[..23], left);
    assert_eq!(better.results.len(), 28);
    // An order of nothing that is there changes nothing.
    let odd = ask(&t, Some(Rerank { first: 25, order: Some(vec!["x".into(), order[0].clone()]) }), 40, 0);
    assert_eq!(slugs(&odd), slugs(&ask(&t, None, 40, 0)));
}
