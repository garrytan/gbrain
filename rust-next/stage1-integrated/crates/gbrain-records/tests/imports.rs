//! What a brain from another database needs: what the store has no field for, what was purged there, and no brain that is only half there.

use common::*;
use gbrain_records::access::Caller;
use gbrain_records::engine::{Engine, Options};
use gbrain_records::rows::*;
use gbrain_records::store::{Error, New, Result, Store, Way, Writer};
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
/// The store has no use for it, so nobody else would notice that it's gone.
#[test]
fn what_the_store_has_no_field_for_stays_through_later_saves() {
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
    let mut said = fact(Some("p"), None, "f");
    if let Change::PutFact { fact, .. } = &mut said {
        fact.kept = kept(5);
    }
    let f = b.go(said);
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
            v.read_fact(&me, f).unwrap().unwrap().kept,
        ]
    };
    let want = [1, 2, 3, 4, 5].map(kept);
    assert_eq!(all(Caller::local()), want);
    assert_eq!(all(Caller::member("owner")), want);
    // The page is open, so somebody else reads it, and nothing that was kept.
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

/// An entry and a link stay with the page they are from, also if that page is deleted and another one has its name now.
#[test]
fn an_entry_and_a_link_stay_with_the_page_they_are_from() {
    for old_first in [true, false] {
        let b = Brain::with_people("from");
        let list = |n: u64| {
            let mut c = put(&format!("list-{n}"), json!({}));
            if let Change::PutPage { links, entries, .. } = &mut c {
                let link = Link {
                    stated_on: "m".into(),
                    ..Link::default()
                };
                links.push(("to".into(), link));
                entries.push(TimelineEntry {
                    event: "m".into(),
                    ..TimelineEntry::default()
                });
            }
            b.go(c)
        };
        b.go(put("to", json!({})));
        let old = b.go(put("m", json!({})));
        let of_old = list(1);
        b.go(delete("m"));
        let new = b.go(put("m", json!({})));
        let of_new = list(2);
        let bob = Caller::member("bob");
        let there = |list| {
            let v = b.now();
            let links = v.read_links(&bob, list, Way::From, &[], 9).unwrap().items;
            let entries = v.unchecked().children::<TimelineEntry>(list).unwrap();
            let seen = v.read_entries(&bob, list).unwrap().len();
            (links.len(), seen, entries.len())
        };
        assert_eq!([of_old, of_new].map(there), [(0, 0, 1), (1, 1, 1)]);
        if old_first {
            b.save(&purge(old));
            assert_eq!([of_old, of_new].map(there), [(0, 0, 0), (1, 1, 1)]);
        } else {
            b.save(&purge(new));
            assert_eq!([of_old, of_new].map(there), [(0, 0, 1), (0, 0, 0)]);
        }
    }
}

/// The other database only has a hash of what was purged or withdrawn there.
#[test]
fn what_was_purged_in_the_other_database_stays_refused() {
    let prints: Vec<(String, String, String)> =
        serde_json::from_str(include_str!("data/fingerprints.json")).unwrap();
    let about = |who: &str, text: &str| fact(None, Some(who), text);
    for (i, (text, print, first)) in prints.iter().enumerate() {
        let b = Brain::with_people(&format!("before-{i}"));
        b.go(put("people/carol", json!({})));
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
        let on_it = fact(Some("people/carol"), Some("people/carol"), text);
        refused(b.e.commit(&on_it, None), "fact_withdrawn");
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
fn a_brain_that_is_half_built_does_not_open() {
    let dir = Dir::new("half");
    let at = dir.at("brain");
    let new = New {
        brain: 7,
        salt: [1; 32],
        applied: 0,
    };
    // Also if it's killed before the first row is in.
    for _ in 0..2 {
        drop(Store::rebuild(&at, 1 << 20, Default::default(), &new).unwrap());
        refused(Store::open(&at, 1 << 20).map(|_| ()), "half_loaded");
        let e = Engine::with(&at, &Options::default());
        refused(e.map(|_| ()), "half_loaded");
    }
    let store = Store::rebuild(&at, 1 << 20, Default::default(), &new).unwrap();
    store.write(Durability::Immediate, |w| w.whole()).unwrap();
    drop(store);
    let again = Store::rebuild(&at, 1 << 20, Default::default(), &new);
    refused(again.map(|_| ()), "a_brain_is_there");
    let e = Engine::with(&at, &Options::default()).unwrap();
    e.commit(&put("p", json!({})), None).unwrap();
}
