//! A list must be reachable to its end: every matching page comes once, whatever its type, and paging doesn't lose any.

use common::*;
use gbrain_query::lookup::Lookup;
use gbrain_query::{Ask, Mode, Search};
use gbrain_records::access::Caller;
use gbrain_steps::day::Day;
use serde_json::json;
use std::collections::BTreeMap;

mod common;

/// How often each page came, over all pages of results.
fn paged(b: &Brain, lookup: Option<&Lookup>, asked: &Ask) -> BTreeMap<String, usize> {
    let mut came = BTreeMap::new();
    for offset in (0..).step_by(asked.limit) {
        let ask = Ask { offset, ..asked.clone() };
        let search = Search { lookup, ..b.search() };
        let answer = search.query(&Caller::member("bob"), &ask).unwrap();
        if answer.results.is_empty() {
            return came;
        }
        for slug in slugs(&answer) {
            *came.entry(slug.to_owned()).or_default() += 1;
        }
    }
    unreachable!()
}

#[test]
fn paging_through_a_list_shows_every_page_once() {
    let (b, lookup) = (Brain::new(), Lookup::default());
    // What a page's words say about its place and what its embedding says have nothing to do with each other.
    for i in 0..160_u32 {
        let slug = format!("notes/{i:03}");
        let text = format!("Robot part {i}{}", " robot".repeat((i * 37 % 160) as usize % 29));
        let chunks = [text.as_str()];
        let new = New::page(&slug, "Part", &chunks).near(&[toward(0.99 - (i * 71 % 160) as f32 * 0.005, 5)]);
        let page = b.put(new.field("date", json!(format!("2025-{:02}-01", i % 12 + 1))));
        lookup.put(page, &b.page(page));
    }
    let march = |ask: Ask| Ask { since: Day::parse("2025-03-01"), until: Day::parse("2025-03-31"), ..ask };
    for mode in [Mode::Keyword, Mode::Vector, Mode::Hybrid] {
        for (asked, lookup, least) in [
            (ask("robot part", mode), None, 160),
            (Ask { limit: 50, ..ask("robot part", mode) }, Some(&lookup), 160),
            (march(ask("robot part", mode)), Some(&lookup), 14),
            // Without words, the pages of the set, newest first.
            (Ask { limit: 7, kinds: vec!["note".into()], ..ask("", mode) }, Some(&lookup), 160),
            (march(Ask { limit: 5, ..ask("", mode) }), Some(&lookup), 14),
        ] {
            let came = paged(&b, lookup, &asked);
            let wrong: Vec<_> = came.iter().filter(|(_, n)| **n != 1).collect();
            assert!(wrong.is_empty() && came.len() == least, "{asked:?}: {} pages, {wrong:?}", came.len());
        }
    }
}

/// Most pages about somebody may use only his other name. Those come too, all of them, after what the first ten results are taken from.
#[test]
fn paging_reaches_every_page_that_uses_another_name() {
    let (b, lookup) = (Brain::new(), Lookup::default());
    let person = b.put(New { kind: "person", ..New::page("people/alice-example", "Alice Example", &["Founded things."]) }.near(&[toward(0.1, 5)]).field("aliases", json!(["Lix"])));
    lookup.put(person, &b.page(person));
    for i in 0..230_u32 {
        let slug = format!("notes/{i:03}");
        // Some say it twice, so that a search for passages is full before it has seen every page.
        let chunks = [format!("Alice Example spoke {i}."), format!("Alice Example left {}.", i + 1000)];
        let chunks: Vec<&str> = chunks.iter().map(String::as_str).take(1 + i as usize % 2).collect();
        let near: Vec<_> = chunks.iter().map(|_| toward(0.9, i as usize % 3 + 5)).collect();
        let page = b.put(New::page(&slug, "Talk", &chunks).near(&near));
        lookup.put(page, &b.page(page));
    }
    for mode in [Mode::Keyword, Mode::Vector, Mode::Hybrid] {
        for asked in [ask("Lix", mode), Ask { limit: 7, ..ask("What did Lix say?", mode) }] {
            let came = paged(&b, Some(&lookup), &asked);
            assert_eq!(came.keys().filter(|s| s.starts_with("notes/")).count(), 230, "{asked:?}");
        }
    }
}

#[test]
fn one_type_may_fill_the_whole_list() {
    let b = Brain::new();
    for i in 0..11 {
        let slug = format!("meetings/{i}");
        b.put(New { kind: "meeting", ..New::page(&slug, "Review", &["The arm was reviewed."]) }.near(&[toward(0.9, i % 5 + 2)]));
    }
    for i in 0..9 {
        let slug = format!("notes/{i}");
        b.put(New::page(&slug, "Lunch", &["Noodles again."]).near(&[toward(0.1, i % 5 + 2)]));
    }
    for mode in [Mode::Keyword, Mode::Vector, Mode::Hybrid] {
        let ask = Ask { limit: 20, ..ask("List every review of the arm", mode) };
        let answer = b.search().query(&Caller::member("bob"), &ask).unwrap();
        let meetings = slugs(&answer).iter().take_while(|s| s.starts_with("meetings/")).count();
        assert_eq!(meetings, 11, "{mode:?}");
    }
}
