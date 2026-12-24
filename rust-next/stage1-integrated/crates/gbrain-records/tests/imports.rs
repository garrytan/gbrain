//! What an import from another database needs: rows as they were, numbers it chooses, what was purged there, and no brain that is only half there.

use common::*;
use gbrain_records::access::Caller;
use gbrain_records::engine::{Engine, Options};
use gbrain_records::rows::*;
use gbrain_records::store::{Error, Result, Store, Way, Writer};
use redb::Durability;
use serde_json::{Value, json};

mod common;

fn load<T>(b: &Brain, change: impl FnOnce(&mut Writer) -> Result<T>) -> Result<T> {
    b.e.store.write(Durability::None, change)
}
fn refused<T: std::fmt::Debug>(r: Result<T>, why: &str) {
    match r {
        Err(Error::Refused(w)) => assert!(w.starts_with(why), "{w}"),
        other => panic!("{other:?}"),
    }
}
fn said(text: &str, visibility: &str) -> Fact {
    Fact {
        source: "s".into(),
        text: text.into(),
        visibility: visibility.into(),
        ..Fact::default()
    }
}

/// The store has no use for it, so nobody else would notice that it's gone.
#[test]
fn what_an_import_kept_stays_through_later_saves() {
    let b = Brain::with_people("kept");
    let kept = |n: u64| json!({ "of": n });
    let to = b.go(put("to", json!({})));
    let full = |more: bool| {
        let mut c = put_text("p", json!({}), if more { "more" } else { "text" });
        let Change::PutPage {
            page,
            links,
            entries,
            ..
        } = &mut c
        else {
            unreachable!()
        };
        links.push(("to".into(), Link::default()));
        entries.push(TimelineEntry::default());
        if !more {
            page.kept = kept(1);
            links[0].1.kept = kept(2);
            entries[0].kept = kept(3);
        }
        c
    };
    let takes = |kept: Value| Change::PutTakes {
        source: "s".into(),
        slug: "p".into(),
        takes: vec![Take {
            claim: "it rains".into(),
            active: true,
            kept,
            ..Take::default()
        }],
    };
    let p = b.go(full(false));
    b.go(takes(kept(4)));
    let version = Version {
        kept: kept(5),
        private: true,
        ..Version::default()
    };
    load(&b, |w| w.load_version(p, &version)).unwrap();
    let fact = Fact {
        kept: kept(6),
        page: p,
        ..said("f", "world")
    };
    let f = load(&b, |w| w.load_fact(0, &fact, None)).unwrap();
    let all = |me: Caller| {
        let v = b.now();
        [
            v.read_page(&me, p).unwrap().unwrap().kept,
            v.read_links(&me, p, Way::From, &[], 9).unwrap().items[0]
                .1
                .kept
                .clone(),
            v.read_entries(&me, p).unwrap()[0].kept.clone(),
            v.read_takes(&me, p).unwrap()[0].kept.clone(),
            v.read_versions(&me, p).unwrap()[0].1.kept.clone(),
            v.read_fact(&me, f).unwrap().unwrap().kept,
        ]
    };
    let want = [1, 2, 3, 4, 5, 6].map(kept);
    assert_eq!(all(Caller::local()), want);
    assert_eq!(all(Caller::member("owner")), want);
    let seen = |who| {
        b.now()
            .read_versions(&Caller::member(who), p)
            .unwrap()
            .len()
    };
    assert_eq!(
        ["owner", "bob"].map(seen),
        [1, 0],
        "it has a mark of its own"
    );
    // The page is open, so somebody else reads all but that version, and nothing the import kept.
    let for_two = Caller {
        acting_for: Some(vec!["member:bob".into()]),
        ..Caller::member("owner")
    };
    for me in [Caller::member("bob"), for_two] {
        let v = b.now();
        let links = v.read_links(&me, p, Way::From, &[], 9).unwrap().items;
        let seen = [
            v.read_page(&me, p).unwrap().unwrap().kept,
            links[0].1.kept.clone(),
            v.read_entries(&me, p).unwrap()[0].kept.clone(),
            v.read_takes(&me, p).unwrap()[0].kept.clone(),
            v.read_fact(&me, f).unwrap().unwrap().kept,
        ];
        assert_eq!(seen, [const { Value::Null }; 5]);
    }
    b.go(full(true));
    b.go(takes(Value::Null));
    b.go(set("p", "tag", "x".into()));
    b.go(rename("p", "q"));
    b.go(delete("q"));
    b.go(restore(p));
    assert_eq!(all(Caller::local()), want);
    b.go(rename("q", "p"));
    b.go(takes(kept(7)));
    assert_eq!(all(Caller::member("owner"))[3], kept(7), "a new one counts");
    b.save(&purge(p));
    let v = b.now();
    assert!(v.unchecked().get::<Fact>(f, 0).unwrap().is_none());
    assert!(
        v.read_links(&Caller::local(), to, Way::To, &[], 9)
            .unwrap()
            .items
            .is_empty()
    );
}

/// A fact can say what replaced it before that one is there. The mark is the one it had, whatever else is loaded.
#[test]
fn facts_get_the_numbers_and_marks_an_import_gives_them() {
    let b = Brain::with_people("numbers");
    let page = b.go(put("p", json!({})));
    let deleted = b.go(put("gone", json!({})));
    b.go(delete("gone"));
    let on = |page: u64, on: &str, visibility: &str| Fact {
        page,
        on: on.into(),
        ..said("the same words", visibility)
    };
    let old = Fact {
        superseded_by: 900,
        expired_at: "2026-01-02".into(),
        ..on(page, "", "private")
    };
    let all = load(&b, |w| {
        Ok([
            w.load_fact(700, &old, None)?,
            w.load_fact(900, &on(page, "", "world"), None)?,
            w.load_fact(0, &on(deleted, "", "world"), None)?,
            w.load_fact(800, &on(0, "nobody-has-it", "world"), Some("carol"))?,
            w.load_fact(850, &on(0, "", "world"), None)?,
        ])
    })
    .unwrap();
    assert_eq!(all, [700, 900, 901, 800, 850]);
    assert_eq!(
        all.map(|f| b.reads_fact("bob", f)),
        [false, true, false, true, true]
    );
    let row = b.now().read_fact(&Caller::local(), 700).unwrap().unwrap();
    assert_eq!(
        (row.superseded_by, row.expired_at.as_str()),
        (900, "2026-01-02")
    );
    for taken in [page, 700] {
        refused(
            load(&b, |w| w.load_fact(taken, &on(page, "", "world"), None)),
            "number_taken",
        );
    }
    refused(
        load(&b, |w| w.load_page(700, &Page::default())),
        "number_taken",
    );
    refused(
        load(&b, |w| w.load_fact(0, &on(999, "", "world"), None)),
        "no_such_page",
    );
    let next = b.go(put("nobody-has-it", json!({})));
    assert_eq!(next, 902);
    let row = b.now().read_fact(&Caller::local(), 800).unwrap().unwrap();
    assert_eq!(row.page, next);
}

/// By the number it had, also if that page is deleted or another one has its name now.
#[test]
fn an_entry_and_a_link_stay_with_the_page_they_are_from() {
    let b = Brain::with_people("from");
    let old = b.go(put("m", json!({})));
    b.go(delete("m"));
    let new = b.go(put("m", json!({})));
    let list = b.go(put("list", json!({})));
    let entry = |event_page: u64| TimelineEntry {
        event: "m".into(),
        event_page,
        ..TimelineEntry::default()
    };
    let link = |origin: u64| Link {
        to: list,
        stated_on: "m".into(),
        origin,
        ..Link::default()
    };
    load(&b, |w| {
        w.load_entry(list, &entry(old))?;
        w.load_entry(list, &entry(0))?;
        w.load_link(list, &link(old))?;
        w.load_link(list, &link(0))
    })
    .unwrap();
    let bob = Caller::member("bob");
    let read = || {
        let v = b.now();
        let links = v.read_links(&bob, list, Way::From, &[], 9).unwrap().items;
        let entries = v.read_entries(&bob, list).unwrap();
        let entries: Vec<u64> = entries.iter().map(|e| e.event_page).collect();
        let links: Vec<u64> = links.iter().map(|l| l.1.origin).collect();
        (entries, links)
    };
    assert_eq!(read(), (vec![new], vec![new]));
    b.save(&purge(old));
    let left = b.now().unchecked().children::<TimelineEntry>(list).unwrap();
    assert_eq!((read(), left.len()), ((vec![new], vec![new]), 1));
    b.save(&purge(new));
    assert_eq!(read(), (vec![], vec![]));
}

#[test]
fn an_entry_of_a_deleted_page_does_not_go_with_the_next_of_its_name() {
    let b = Brain::with_people("entry");
    let old = b.go(put("m", json!({})));
    b.go(delete("m"));
    let new = b.go(put("m", json!({})));
    let list = b.go(put("list", json!({})));
    let entry = TimelineEntry {
        event: "m".into(),
        event_page: old,
        ..TimelineEntry::default()
    };
    load(&b, |w| w.load_entry(list, &entry)).unwrap();
    for (page, left) in [(new, 1), (old, 0)] {
        b.save(&purge(page));
        let all = b.now().unchecked().children::<TimelineEntry>(list).unwrap();
        assert_eq!(all.len(), left);
    }
}

/// The other database only has a hash of what was purged or withdrawn there.
#[test]
fn what_was_purged_before_the_import_stays_refused() {
    let prints: Vec<(String, String, String)> =
        serde_json::from_str(include_str!("data/fingerprints.json")).unwrap();
    let about = |who: &str, text: &str| fact(None, Some(who), text);
    for (i, (text, print, first)) in prints.iter().enumerate() {
        let b = Brain::with_people(&format!("before-{i}"));
        let carol = b.go(put("people/carol", json!({})));
        b.go(put("people/dave", json!({})));
        let print = if i % 2 == 0 { print } else { first };
        let subject = if i % 3 == 0 { "*" } else { "people/carol" };
        let noted = || {
            let v = b.now();
            v.unchecked()
                .is_noted_withdrawn("s", subject, print)
                .unwrap()
        };
        assert!(!noted());
        load(&b, |w| w.load_withdrawn("s", subject, print)).unwrap();
        assert!(noted());
        for who in ["people/carol", "carol", "erin"] {
            refused(b.e.commit(&about(who, text), None), "fact_withdrawn");
        }
        let fact = Fact {
            page: carol,
            ..said(text, "world")
        };
        refused(
            load(&b, |w| w.load_fact(0, &fact, Some("people/carol"))),
            "fact_withdrawn",
        );
        assert_eq!(
            b.e.commit(&about("people/dave", text), None).is_ok(),
            subject != "*"
        );
    }
    let b = Brain::with_people("before");
    let mut page = put("back", json!({}));
    if let Change::PutPage { page, .. } = &mut page {
        page.content_hash = "a hash".into();
    }
    let purged = || b.now().unchecked().is_purged("s", "a hash").unwrap();
    assert!(!purged());
    load(&b, |w| w.load_purged("s", "a hash")).unwrap();
    assert!(purged());
    let again = Change::Import(Box::new(page.clone()));
    refused(b.e.commit(&again, None), "page_purged");
    b.go(in_source("t", again.plain().clone()));
    b.go(page);
}

#[test]
fn a_brain_that_is_half_loaded_does_not_open() {
    let dir = Dir::new("half");
    let at = dir.at("brain");
    for step in ["1", "2"] {
        let (store, was) = Store::open_loading(&at, 1 << 20).unwrap();
        // Also if it's killed before the first row is in.
        assert_eq!(was.unwrap(), if step == "2" { "1" } else { "" });
        drop(store);
        refused(Store::open(&at, 1 << 20).map(|_| ()), "half_loaded");
        let (store, _) = Store::open_loading(&at, 1 << 20).unwrap();
        let loading = |w: &mut Writer| w.loading(Some(step.into()));
        store.write(Durability::Immediate, loading).unwrap();
        drop(store);
        refused(Store::open(&at, 1 << 20).map(|_| ()), "half_loaded");
        let e = Engine::with(&at, &Options::default());
        refused(e.map(|_| ()), "half_loaded");
    }
    let (store, _) = Store::open_loading(&at, 1 << 20).unwrap();
    store
        .write(Durability::Immediate, |w| w.loading(None))
        .unwrap();
    drop(store);
    let (store, was) = Store::open_loading(&at, 1 << 20).unwrap();
    assert_eq!(was, None);
    drop(store);
    let e = Engine::with(&at, &Options::default()).unwrap();
    let first = e.commit(&put("p", json!({})), None).unwrap();
    assert_eq!(first["lsn"], 2, "what was loaded can say 1");
}
