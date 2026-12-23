//! Facts, links, timeline entries and takes: older snapshots, which page each is on, what replaces what, and what a deleted page keeps back.

use common::*;
use gbrain_records::access::Caller;
use gbrain_records::rows::*;
use gbrain_records::store::{Snapshot, Way, Writer};
use serde_json::{Value, json};

mod common;

const ACME: &str = "companies/acme-example";

/// A page with one entry and links of these kinds to other pages.
fn note(slug: &str, fields: Value, to: &[(&str, &str)]) -> Change {
    let mut c = put(slug, fields);
    if let Change::PutPage { links, entries, .. } = &mut c {
        let link = |kind: &str, to: &str| Link {
            kind: kind.into(),
            context: format!("{slug} {kind} {to}"),
            ..Link::default()
        };
        links.extend(to.iter().map(|(to, kind)| ((*to).into(), link(kind, to))));
        entries.push(TimelineEntry {
            summary: format!("on {slug}"),
            ..TimelineEntry::default()
        });
    }
    c
}
fn stated(text: &str) -> Fact {
    Fact {
        source: "s".into(),
        text: text.into(),
        visibility: "world".into(),
        ..Fact::default()
    }
}
fn takes(all: &[&str]) -> Change {
    let take = |claim: &&str| Take {
        claim: (*claim).into(),
        holder: "bob".into(),
        active: true,
        ..Take::default()
    };
    Change::PutTakes {
        source: "s".into(),
        slug: ACME.into(),
        takes: all.iter().map(take).collect(),
    }
}
fn texts(s: &Snapshot, who: &Caller, about: u64) -> Vec<String> {
    let all = s.read_facts(who, about, 100).unwrap().items;
    all.into_iter().map(|f| f.1.text).collect()
}
/// The page a fact is on, and the one it is about.
fn places(b: &Brain, fact: u64) -> Option<(u64, u64)> {
    let row = b.now().unchecked().get::<Fact>(fact, 0).unwrap();
    row.map(|f| (f.page, f.about))
}

#[test]
fn an_older_snapshot_gives_nothing_that_was_withdrawn_purged_or_closed_since() {
    let b = Brain::with_people("older");
    let bob = Caller::member("bob");
    let acme = b.go(note(ACME, json!({}), &[]));
    let call = b.go(note("notes/call", json!({}), &[(ACME, "knows")]));
    let dropping = b.go(note("notes/dropping", json!({}), &[(ACME, "drops")]));
    let staying = b.go(note("notes/staying", json!({}), &[(ACME, "stays")]));
    let facts = ["withdrawn", "purged", "on a purged page", "kept"];
    for f in facts {
        let on = if f.starts_with("on") {
            "notes/call"
        } else {
            ACME
        };
        b.go(fact(Some(on), Some(ACME), f));
    }
    b.go(takes(&["dropped", "stands"]));
    let old = b.now();
    let links = |s: &Snapshot, page, way| {
        let all = s.read_links(&bob, page, way, &[], 10).unwrap();
        all.items.len()
    };
    let claims = |s: &Snapshot| -> Vec<String> {
        let all = s.read_takes(&bob, acme).unwrap();
        all.into_iter().map(|t| t.claim).collect()
    };
    let all = |s: &Snapshot| {
        let [to, a, b] = [(acme, Way::To), (dropping, Way::From), (staying, Way::From)]
            .map(|(p, way)| links(s, p, way));
        let entries = [call, acme].map(|p| s.read_entries(&bob, p).unwrap().len());
        (texts(s, &bob, acme), claims(s), [to, a, b], entries)
    };
    let word = |all: &[&str]| all.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();
    let first = (
        word(&facts),
        word(&["dropped", "stands"]),
        [3, 1, 1],
        [1, 1],
    );
    assert_eq!(all(&old), first);

    let (source, subject) = ("s".to_owned(), ACME.to_owned());
    b.save(&Change::WithdrawFact {
        source: source.clone(),
        subject: subject.clone(),
        text: facts[0].into(),
    });
    b.save(&Change::PurgeFact {
        source,
        subject,
        text: facts[1].into(),
    });
    b.save(&purge(call));
    b.go(takes(&["stands"]));
    b.go(note("notes/dropping", json!({ "tag": "new" }), &[]));
    for s in [&old, &b.now()] {
        assert_eq!(
            all(s),
            (word(&["kept"]), word(&["stands"]), [1, 0, 1], [0, 1])
        );
    }
    b.go(note(ACME, private(), &[]));
    for s in [&old, &b.now()] {
        assert_eq!(all(s), (vec![], vec![], [0, 0, 0], [0, 0]));
    }
    assert_eq!(texts(&b.now(), &Caller::local(), acme), ["kept"]);
}

/// There before the fact or after it, deleted meanwhile, renamed since, or called by its last part alone: a fact finds the page it is on or about.
#[test]
fn a_fact_finds_the_page_it_names_whatever_became_of_it() {
    for about in [false, true] {
        for when in ["there", "deleted", "renamed", "later", "in a folder"] {
            let b = Brain::with_people("finds");
            let list = b.go(put("list", json!({})));
            let state = || {
                if about {
                    b.go(fact(Some("list"), Some("m"), "f"))
                } else {
                    b.go(fact(Some("m"), Some("list"), "f"))
                }
            };
            let put = |slug: &str| b.go(put(slug, json!({})));
            let (f, m) = match when {
                "there" => {
                    let m = put("m");
                    (state(), m)
                }
                "deleted" => {
                    let m = put("m");
                    b.go(delete("m"));
                    let f = state();
                    assert!(!b.reads_fact("bob", f), "it waits for the page");
                    b.go(restore(m));
                    (f, m)
                }
                "renamed" => {
                    let m = put("m");
                    let f = state();
                    b.go(rename("m", "n"));
                    b.go(put_text("n", json!({}), "another text"));
                    (f, m)
                }
                "later" => {
                    let f = state();
                    assert!(b.reads_fact("bob", f));
                    (f, put("m"))
                }
                _ => {
                    let first = put("people/m");
                    let before = state();
                    let there = if about { (list, first) } else { (0, list) };
                    assert_eq!(places(&b, before), Some(there));
                    b.save(&purge(first));
                    let f = state();
                    let later = put("companies/m");
                    let there = if about { (list, later) } else { (0, list) };
                    assert_eq!([before, f].map(|f| places(&b, f)), [Some(there); 2]);
                    continue;
                }
            };
            let there = if about { (list, m) } else { (m, list) };
            assert_eq!(places(&b, f), Some(there), "{when}, about: {about}");
            assert!(b.reads_fact("bob", f));
            let (now, bob) = (b.now(), Caller::member("bob"));
            assert_eq!(texts(&now, &bob, there.1), ["f"], "{when}, about: {about}");
        }
    }
}

/// Deleted with what is on it and about it, an event with the entries of it on other pages, and a page with the links it states. All come back with it.
#[test]
fn what_belongs_to_a_deleted_page_waits_until_it_is_restored() {
    let b = Brain::with_people("waits");
    let bob = Caller::member("bob");
    let list = b.go(put("list", json!({})));
    let m = b.go(put("m", json!({})));
    let mut c = put("other", json!({}));
    if let Change::PutPage { links, entries, .. } = &mut c {
        let link = |to: &str, stated_on: &str| {
            let link = Link {
                stated_on: stated_on.into(),
                ..Link::default()
            };
            (to.into(), link)
        };
        links.extend([link("m", ""), link("list", "m"), link("list", "list")]);
        for event in ["m", "", "list"] {
            entries.push(TimelineEntry {
                event: event.into(),
                ..TimelineEntry::default()
            });
        }
    }
    let other = b.go(c);
    let facts = [("m", None), ("list", Some("m")), ("list", None)]
        .map(|(on, about)| b.go(fact(Some(on), about, "f")));
    // So does what a job took from it.
    let taken = b.go(by_job(fact(Some("list"), None, "f"), &["m"]));
    let see = || {
        let v = b.now();
        let links = v.read_links(&bob, other, Way::From, &[], 9).unwrap().items;
        (
            links.len(),
            v.read_entries(&bob, other).unwrap().len(),
            facts.map(|f| b.reads_fact("bob", f)),
            b.reads_fact("bob", taken),
        )
    };
    assert_eq!(see(), (3, 3, [true; 3], true));
    b.go(delete("m"));
    assert_eq!(see(), (1, 2, [false, false, true], false));
    // Another page of the name is there. The fact about it is read again, and what is on the old one waits.
    let new = b.go(put("m", json!({})));
    assert_eq!(see(), (1, 2, [false, true, true], true));
    b.save(&purge(new));
    assert_eq!(see(), (1, 2, [false, false, true], false));
    b.go(restore(m));
    assert_eq!(see(), (3, 3, [true; 3], true));
    b.save(&purge(m));
    // The link it stated goes with it.
    assert_eq!(see(), (1, 2, [false, true, true], false));
    assert_eq!(places(&b, facts[1]), Some((list, 0)));
}

/// A fact ends when the one that replaces it begins, and says which that is until that one is gone.
#[test]
fn a_replaced_fact_ends_when_the_next_begins() {
    let b = Brain::with_people("replaced");
    let list = b.go(put("list", json!({})));
    let say = |text: &str, from: &str| Fact {
        valid_from: from.into(),
        ..stated(text)
    };
    let old = b.go(Change::PutFact {
        fact: say("10 dollars", "2026-01-01"),
        page: Some("list".into()),
        about: Some("list".into()),
    });
    let new = b.go(Change::ReplaceFact {
        fact: say("20 dollars", "2026-03-01"),
        page: Some("list".into()),
        about: Some("list".into()),
        replaces: vec![old],
        at: "2026-06-01".into(),
    });
    let read = || {
        let f = b.now().read_fact(&Caller::member("bob"), old).unwrap();
        f.map(|f| (f.valid_until, f.superseded_by, f.expired_at))
            .unwrap()
    };
    let (until, at) = ("2026-03-01".to_owned(), "2026-06-01".to_owned());
    assert_eq!(read(), (until.clone(), new, at.clone()));
    let saved_at = |f| b.now().text_saved_at(&Caller::local(), f).unwrap();
    assert_eq!(saved_at(old), saved_at(new));
    b.save(&Change::WithdrawFact {
        source: "s".into(),
        subject: "list".into(),
        text: "20 dollars".into(),
    });
    assert_eq!(read(), (until, 0, at));
    assert_eq!(texts(&b.now(), &Caller::local(), list), ["10 dollars"]);
}

/// Bob writes a fact on one page and moves it to another. It isn't from the first one, so it stays when that is deleted or purged.
#[test]
fn a_fact_moved_to_another_page_does_not_go_with_the_first() {
    for to in [Some("second"), None, Some("later")] {
        let b = Brain::with_people("moved");
        let first = b.go(put("first", json!({})));
        let second = b.go(put("second", json!({})));
        let old = b.go(by_job(fact(Some("first"), None, "the fact"), &["first"]));
        let new = b.go(Change::ReplaceFact {
            fact: stated("the fact"),
            page: to.map(Into::into),
            about: None,
            replaces: vec![old],
            at: AT.into(),
        });
        let later = b.go(put("later", json!({})));
        let on = match to {
            Some("second") => second,
            Some(_) => later,
            None => 0,
        };
        assert_eq!(places(&b, new), Some((on, 0)));
        b.go(delete("first"));
        assert!(b.reads_fact("bob", new));
        b.save(&purge(first));
        assert!(b.reads_fact("bob", new));
        assert_eq!(places(&b, old), None);
    }
}

/// `sum` was deleted, alone or along with a purged page. What a person says on that name is on the next page that has it.
#[test]
fn a_fact_on_the_name_of_a_deleted_page_is_on_the_next_one() {
    for for_good in [false, true] {
        let b = Brain::with_people("next-page");
        let m = b.go(put("m", json!({})));
        let sum = b.go(by_job(put("sum", json!({})), &["m"]));
        if for_good {
            b.save(&purge(m));
        } else {
            b.go(delete("sum"));
        }
        let f = b.go(fact(Some("sum"), None, "said later"));
        assert_eq!(b.reads_fact("bob", f), for_good);
        let next = b.go(put("sum", json!({})));
        assert!(b.reads_fact("bob", f));
        b.save(&purge(sum));
        assert!(b.reads_fact("bob", f), "it was never on that one");
        b.go(delete("sum"));
        assert!(!b.reads_fact("bob", f));
        b.go(put("sum", json!({})));
        assert!(!b.reads_fact("bob", f), "it stays on its own page");
        b.go(delete("sum"));
        b.go(restore(next));
        assert!(b.reads_fact("bob", f));
        b.save(&purge(next));
        assert_eq!(places(&b, f), None);
    }
}

/// The old page is purged while no other has its name. What was said since stays, and what was on it goes, also if an import put it there.
#[test]
fn a_purge_leaves_what_was_said_on_the_name_after_the_page_was_deleted() {
    let b = Brain::with_people("said-since");
    let sum = b.go(put("sum", json!({})));
    let on_it = b.go(fact(Some("sum"), None, "on the page"));
    b.go(delete("sum"));
    let since = b.go(fact(Some("sum"), None, "said since"));
    let from_it = b.go(by_job(fact(Some("sum"), None, "from its words"), &["sum"]));
    let mut loaded = 0;
    let load = |w: &mut Writer| {
        loaded = w.load_fact(
            0,
            &Fact {
                page: sum,
                ..stated("loaded")
            },
            None,
        )?;
        Ok(())
    };
    b.e.store.write(redb::Durability::None, load).unwrap();
    let there = || [on_it, since, from_it, loaded].map(|f| Some(places(&b, f)?.0));
    assert_eq!(there(), [Some(sum), Some(0), Some(0), Some(sum)]);
    assert!(!b.reads_fact("bob", loaded), "as the page it is on");
    b.save(&purge(sum));
    assert_eq!(there(), [None, Some(0), None, None]);
    assert!(b.reads_fact("bob", since));
    let next = b.go(put("sum", json!({})));
    assert_eq!(there()[1], Some(next));
}

/// An import can bring a row before the page it was made from. Whatever name the page has later, its purge takes them along.
#[test]
fn what_was_made_from_a_page_that_comes_later_goes_with_it() {
    for renamed in [false, true] {
        let b = Brain::with_people("comes-later");
        let list = b.go(put("list", json!({})));
        let page = b.go(by_job(put("sum", json!({})), &["m"]));
        let of_n = b.go(by_job(put("of-n", json!({})), &["n"]));
        let f = b.go(by_job(fact(Some("list"), None, "f"), &["m", "n"]));
        let mut c = put("list", json!({}));
        if let Change::PutPage { entries, .. } = &mut c {
            for event in ["m", "n"] {
                entries.push(TimelineEntry {
                    event: event.into(),
                    ..TimelineEntry::default()
                });
            }
        }
        b.go(c);
        let m = b.go(put("m", json!({})));
        b.go(put("n", json!({})));
        if renamed {
            b.go(rename("m", "k"));
            b.go(put("m", json!({})));
        }
        assert_eq!(b.save(&purge(m))["deleted"], json!([page]));
        assert_eq!(places(&b, f), None);
        let entries = b.now().read_entries(&Caller::local(), list).unwrap();
        assert_eq!(entries.len(), 1);
        assert!(b.sees("bob", of_n));
    }
}

/// A save names the pages its links go to, and can only name those in its own source.
#[test]
fn a_save_drops_no_link_that_it_could_not_name() {
    let b = Brain::with_people("far");
    let far = b.go(in_source("t", put("far", json!({}))));
    let gone = b.go(put("gone", json!({})));
    let p = b.go(note("p", json!({}), &[("gone", "knows")]));
    let link = Link {
        to: far,
        context: "far away".into(),
        ..Link::default()
    };
    let load = |w: &mut Writer| w.load_link(p, &link);
    b.e.store.write(redb::Durability::None, load).unwrap();
    let links = || {
        let v = b.now();
        let all = v
            .read_links(&Caller::local(), p, Way::From, &[], 9)
            .unwrap();
        let mut all: Vec<u64> = all.items.into_iter().map(|l| l.1.to).collect();
        all.sort_unstable();
        all
    };
    assert_eq!(links(), [far, gone]);
    b.go(delete("gone"));
    b.go(note("p", json!({ "tag": 1 }), &[("gone", "knows")]));
    assert_eq!(links(), [far], "a deleted page has no links");
    b.go(restore(gone));
    assert_eq!(links(), [far, gone]);
    b.go(note("p", json!({ "tag": 2 }), &[]));
    assert_eq!(links(), [far], "this one it could name");
}

/// Counts and limits are the same with private facts and pages as without them.
#[test]
fn what_is_hidden_changes_nothing_in_what_is_read() {
    let read = |hidden: usize| {
        let b = Brain::with_people(&format!("hidden-{hidden}"));
        let acme = b.go(note(ACME, json!({}), &[]));
        let add = |slug: &str, fields: Value| {
            let is_hidden = fields == private();
            b.go(note(slug, fields, &[(ACME, "knows")]));
            b.go(fact(Some(slug), Some(ACME), &format!("on {slug}")));
            if is_hidden {
                let fact = Fact {
                    visibility: "private".into(),
                    ..stated(&format!("in private, {slug}"))
                };
                b.go(Change::PutFact {
                    fact,
                    page: Some(ACME.into()),
                    about: Some(ACME.into()),
                });
            }
        };
        (0..hidden).for_each(|n| add(&format!("private-{n}"), private()));
        add("a", json!({}));
        add("b", json!({}));
        let (s, bob) = (b.now(), Caller::member("bob"));
        [1, 2, 3].map(|max| {
            let facts = s.read_facts(&bob, acme, max).unwrap();
            let links = s.read_links(&bob, acme, Way::To, &[], max).unwrap();
            (
                (facts.items.into_iter())
                    .map(|f| f.1.text)
                    .collect::<Vec<_>>(),
                (links.items.into_iter())
                    .map(|l| l.1.context)
                    .collect::<Vec<_>>(),
                (facts.more, links.more),
            )
        })
    };
    let (without, with) = (read(0), read(5));
    assert_eq!(with, without);
    let sizes = with.map(|r| (r.0.len(), r.1.len(), r.2));
    let none = (false, false);
    assert_eq!(sizes, [(1, 1, (true, true)), (2, 2, none), (2, 2, none)]);
}

/// Links that a page stated between two others go when it is purged. Until then whoever may not read that page doesn't get its words.
#[test]
fn what_a_private_page_said_about_two_others_goes_with_it() {
    for made_by_a_job in [false, true] {
        let b = Brain::with_people("stated");
        let from = if made_by_a_job { "source" } else { "" };
        b.go(put("source", json!({})));
        let c = put("secret", private());
        let secret = b.go(if made_by_a_job { by_job(c, &[from]) } else { c });
        b.go(put("to", json!({})));
        let mut c = put("other", json!({}));
        if let Change::PutPage { links, .. } = &mut c {
            for (stated_on, context) in [("secret", "words of the secret"), ("", "its own")] {
                let link = Link {
                    stated_on: stated_on.into(),
                    context: context.into(),
                    ..Link::default()
                };
                links.push(("to".into(), link));
            }
        }
        let other = b.go(c);
        let read = |who: &str| {
            let v = b.now();
            let all = v.read_links(&Caller::member(who), other, Way::From, &[], 9);
            let all = all.unwrap().items.into_iter();
            all.map(|l| l.1.context).collect::<Vec<_>>()
        };
        assert_eq!(read("bob"), ["its own"]);
        assert_eq!(read("owner").len(), 2);
        if made_by_a_job {
            let m = b.now().unchecked().page_at("s", from).unwrap().unwrap();
            assert_eq!(b.save(&purge(m))["deleted"], json!([secret]));
            assert_eq!(["bob", "owner"].map(read), [["its own"]; 2]);
        }
        b.save(&purge(secret));
        assert_eq!(["bob", "owner"].map(read), [["its own"]; 2]);
        let left = b.now().unchecked().children::<Link>(other).unwrap();
        assert_eq!(left.len(), 1);
    }
}

/// A caller that sends a fact back as it read it, numbers included, doesn't choose the page it's about.
#[test]
fn a_save_says_by_name_what_a_fact_is_about() {
    let b = Brain::with_people("by-name");
    let carol = b.go(put("people/carol", json!({})));
    let dave = b.go(put("people/dave", json!({})));
    let say = |visibility: &str, about: u64, name: &str| Change::PutFact {
        fact: Fact {
            visibility: visibility.into(),
            about,
            subject: name.into(),
            ..stated("the same words")
        },
        page: None,
        about: None,
    };
    let first = b.go(say("private", 0, "carol"));
    for about in [carol, dave, 999] {
        let again = b.go(say("world", about, "carol"));
        assert_eq!([first, again].map(|f| places(&b, f)), [Some((0, carol)); 2]);
        assert!(!b.reads_fact("bob", again));
    }
    let unnamed = b.go(say("world", carol, ""));
    assert_eq!(places(&b, unnamed), Some((0, 0)));
    b.save(&Change::PurgeFact {
        source: "s".into(),
        subject: "people/carol".into(),
        text: "the same words".into(),
    });
    assert!(b.e.commit(&say("world", dave, "carol"), None).is_err());
}
