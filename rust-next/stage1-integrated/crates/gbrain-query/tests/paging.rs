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
fn paged(b: &Brain, lookup: Option<&Lookup>, text: &str, mode: Mode, limit: usize) -> BTreeMap<String, usize> {
    let mut came = BTreeMap::new();
    for offset in (0..).step_by(limit) {
        let ask = Ask {
            limit,
            offset,
            today: Day::new(2026, 12, 22),
            ..ask(text, mode)
        };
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
    for mode in [Mode::Keyword, Mode::Vector, Mode::Hybrid] {
        for (text, limit, lookup) in [
            ("List every robot part", 10, None),
            ("robot part", 50, Some(&lookup)),
            ("Every robot part", 10, Some(&lookup)),
            // The steps move up what is from that month, and they mustn't move it past a page of results.
            ("robot part in March 2025", 10, Some(&lookup)),
            // Pages of a type that was looked through to its end come first, newest first.
            ("List every note in March 2025", 10, Some(&lookup)),
        ] {
            let came = paged(&b, lookup, text, mode, limit);
            let wrong: Vec<_> = came.iter().filter(|(_, n)| **n != 1).collect();
            let least = if text.contains("note") { 14 } else { 160 };
            assert!(wrong.is_empty() && came.len() >= least, "{text}, {mode:?}, limit {limit}: {} pages, {wrong:?}", came.len());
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
