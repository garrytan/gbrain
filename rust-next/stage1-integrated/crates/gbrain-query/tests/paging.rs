//! A list must be reachable to its end: every matching page comes once, whatever its type, and paging doesn't lose any.

use common::*;
use gbrain_query::{Ask, Mode};
use gbrain_records::access::Caller;
use std::collections::BTreeMap;

mod common;

/// How often each page came, over all pages of results.
fn paged(b: &Brain, text: &str, mode: Mode, limit: usize) -> BTreeMap<String, usize> {
    let mut came = BTreeMap::new();
    for offset in (0..).step_by(limit) {
        let ask = Ask {
            limit,
            offset,
            ..ask(text, mode)
        };
        let answer = b.search().query(&Caller::member("bob"), &ask).unwrap();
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
    let b = Brain::new();
    // What a page's words say about its place and what its embedding says have nothing to do with each other.
    for i in 0..160_u32 {
        let slug = format!("notes/{i:03}");
        let text = format!("Robot part {i}{}", " robot".repeat((i * 37 % 160) as usize % 29));
        b.put(New::page(&slug, "Part", &[&text]).near(&[toward(0.99 - (i * 71 % 160) as f32 * 0.005, 5)]));
    }
    for mode in [Mode::Keyword, Mode::Vector, Mode::Hybrid] {
        for limit in [10, 50] {
            let came = paged(&b, "List every robot part", mode, limit);
            let wrong: Vec<_> = came.iter().filter(|(_, n)| **n != 1).collect();
            assert_eq!((came.len(), wrong), (160, vec![]), "{mode:?}, limit {limit}");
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
