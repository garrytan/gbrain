//! Names and days are held for every page, so what comes out must be cut to the pages the caller may read.

use gbrain_query::lookup::{self, Lookup};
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

/// Which of these pages somebody finds who asks for a day.
fn on(lookup: &Lookup, day: &str, zone: i32) -> Vec<u32> {
    let day = Day::parse(day).unwrap();
    lookup.dated(&Span::of(day, day), &Zone::fixed(zone), &(1..100).collect()).into_iter().collect()
}

#[test]
fn a_page_without_a_date_counts_by_the_day_it_was_made() {
    let lookup = Lookup::default();
    let page = |made: &str, changed: &str, kept: &str| {
        let kept = if kept.is_empty() { json!(null) } else { json!({ "postgres": kept }) };
        Page { slug: "notes/x".into(), created_at: made.into(), updated_at: changed.into(), kept, ..Page::default() }
    };
    let (may, june, july) = ("2026-05-01T03:00:00.5Z", "2026-06-01T10:00:00Z", "2026-07-01T10:00:00Z");
    let row = |day: &str, source: &str, changed: &str| json!({ "effective_date": day, "effective_date_source": source, "updated_at": changed, "title": "a \"b\"" }).to_string();
    let null = json!({ "effective_date": null, "updated_at": "2026-06-01T12:00:00+02:00" }).to_string();
    let pages = [
        page(may, june, ""),
        // The row that came with a copy knows better: a file that was older than the brain.
        page(may, june, &row("2025-11-01T00:00:00+00:00", "fallback", june)),
        // It had a date, and somebody took it out of the page since.
        page(may, june, &row("2025-11-01T00:00:00+00:00", "date", june)),
        // Nobody ever gave it a day there, so the last change counts, until the page is saved again.
        page(may, june, &null),
        page(may, july, &null),
        page("", june, ""),
        page("", "", ""),
        page("1970-01-01T00:00:00Z", "", "no row"),
    ];
    (1..).zip(&pages).for_each(|(n, p)| lookup.put(n, p));
    assert_eq!((on(&lookup, "2026-05-01", 0), on(&lookup, "2026-06-01", 0), on(&lookup, "2025-11-01", 0)), (vec![1, 3, 5], vec![4, 6], vec![2]));
    assert_eq!((on(&lookup, "2026-04-30", -480), on(&lookup, "2026-07-01", 0)), (vec![1, 3, 5], vec![]), "in the caller's time zone");
    assert_eq!((lookup.when_made(1).as_deref(), lookup.when_made(7), lookup.when_made(99)), (Some("2026-05-01T03:00:00Z"), None, None));

    lookup.put(9, &Page { frontmatter: json!({ "date": "2020-01-01" }), ..page(july, july, "") });
    assert_eq!((on(&lookup, "2026-07-01", 0), lookup.when_made(9)), (vec![], None), "its own day is the only one");
    assert_eq!(lookup.newest(&(1..=9).collect(), 9), [9, 6, 4, 5, 3, 1, 2, 8, 7]);
    assert_eq!(lookup.newest(&(1..=9).collect(), 2), [9, 6]);
    assert_eq!(lookup.by_when_made(&[1, 7, 9].into()), [1].into());
    lookup.forget(1);
    assert_eq!(on(&lookup, "2026-05-01", 0), [3, 5]);
}

#[test]
fn a_page_says_its_day_in_the_fields_and_the_name_in_the_other_engines_order() {
    let is = |slug: &str, fields: serde_json::Value| lookup::dated(&Page { slug: slug.into(), frontmatter: fields, ..Page::default() }).map(|(of, day)| format!("{of} {day}"));
    let all = json!({ "created": "2026-01-01", "published": "2026-01-02", "date": "2026-01-03", "event_date": "2026-01-04" });
    let without = |names: &[&str]| {
        let mut left = all.clone();
        names.iter().for_each(|n| drop(left.as_object_mut().unwrap().remove(*n)));
        left
    };
    for (slug, fields, day) in [
        ("notes/2026-02-02-x", all.clone(), "event_date 2026-01-04"),
        ("daily/2026-02-02", all.clone(), "filename 2026-02-02"),
        ("meetings/2026-02-02-x", all.clone(), "filename 2026-02-02"),
        ("daily/x", all.clone(), "event_date 2026-01-04"),
        ("notes/2026-02-02-x", without(&["event_date"]), "date 2026-01-03"),
        ("notes/2026-02-02-x", without(&["event_date", "date"]), "published 2026-01-02"),
        ("notes/2026-02-02-x", without(&["event_date", "date", "published"]), "filename 2026-02-02"),
        ("notes/x", without(&["event_date", "date", "published"]), "created 2026-01-01"),
        ("notes/x", json!({ "date created": "March 5, 2026" }), "created 2026-03-05"),
        // What stands for no date, isn't one, or is far ahead isn't believed.
        ("notes/x", json!({ "event_date": "1970-01-01", "date": "0001-01-01", "published": "soon", "created": "2026-01-01" }), "created 2026-01-01"),
        ("notes/x", json!({ "date": "9000-01-01", "created": "2026-01-01" }), "created 2026-01-01"),
        ("notes/x", json!({ "date": "1808-05-02" }), "date 1808-05-02"),
        // A plain date in YAML is midnight in Greenwich in a copy, and stays that day everywhere.
        ("notes/x", json!({ "date": "2026-05-05T00:00:00.000Z" }), "date 2026-05-05"),
        ("notes/x", json!({ "date": "2026-05-05T01:00:00.000Z" }), "date 2026-05-05T01:00:00.000Z"),
        ("notes/x", json!({ "date": "2026-05-05 to 2026-05-06" }), "date 2026-05-05"),
    ] {
        assert_eq!(is(slug, fields.clone()).as_deref(), Some(day), "{slug} {fields}");
    }
    assert_eq!((is("notes/1808-05-02", json!({})), is("notes/9000-01-01", json!({})), is("notes/x", json!({ "date": 7 }))), (None, None, None));
}
