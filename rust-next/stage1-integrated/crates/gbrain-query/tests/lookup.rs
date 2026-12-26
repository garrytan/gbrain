//! Names and days are held for every page, so what comes out must be cut to the pages the caller may read.

use gbrain_query::lookup::Lookup;
use gbrain_records::rows::Page;
use gbrain_search::Pages;
use gbrain_steps::day::{Day, Span, Zone};
use serde_json::json;

#[test]
fn names_and_days_of_other_pages_stay_inside() {
    let lookup = Lookup::default();
    let page = |slug: &str| Page { slug: slug.into(), title: "Lix Example".into(), frontmatter: json!({ "date": "2025-03-04" }), ..Page::default() };
    lookup.put(1, &page("people/lix"));
    lookup.put(2, &page("private/lix"));
    let day = Day::parse("2025-03-04").unwrap();
    let find = |within: &Pages| {
        let (named, dated) = (lookup.named("lix example", within), lookup.dated(&Span::of(day, day), &Zone::fixed(0), within));
        assert_eq!(named, dated);
        named
    };
    assert_eq!((find(&[1, 2].into()), find(&[1].into()), find(&Pages::new())), ([1, 2].into(), [1].into(), Pages::new()));
    lookup.forget(2);
    assert_eq!(find(&[1, 2].into()), [1].into());
}

#[test]
fn the_newest_come_first_and_those_without_a_day_last() {
    let lookup = Lookup::default();
    let dates = [None, Some("2025-03-04"), Some("2025-03-04T09:00:00Z"), Some("2026-01-01"), Some("2025-03-04"), None];
    for (n, date) in (1..).zip(dates) {
        let frontmatter = date.map_or(json!({}), |d| json!({ "date": d }));
        lookup.put(n, &Page { slug: format!("notes/{n}"), frontmatter, ..Page::default() });
    }
    let all: Pages = (1..=6).collect();
    assert_eq!(lookup.newest(&all, 10), [4, 3, 5, 2, 6, 1]);
    assert_eq!(lookup.newest(&all, 2), [4, 3]);
    assert_eq!(lookup.newest(&[1, 2, 6].into(), 2), [2, 6]);
}
