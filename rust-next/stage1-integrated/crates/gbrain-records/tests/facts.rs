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

/// What a caller may not read about a replacement looks as if the fact had only ended.
#[test]
fn a_replaced_fact_is_read_with_the_last_one_in_its_place() {
    let b = Brain::with_people("in-its-place");
    let acme = b.go(note(ACME, json!({}), &[]));
    let deal = b.go(note("notes/deal", json!({}), &[]));
    let secret = b.go(note("private/deal", private(), &[]));
    let next = |old: u64, page: &str, text: &str, from: &str| {
        b.go(Change::ReplaceFact {
            fact: Fact {
                valid_from: from.into(),
                ..stated(text)
            },
            page: Some(page.into()),
            about: Some(ACME.into()),
            replaces: vec![old],
            at: AT.into(),
        })
    };
    let price = b.go(fact(Some("notes/deal"), Some(ACME), "10 dollars"));
    let second = next(price, "notes/deal", "20 dollars", "2025-02-01");
    next(second, "notes/deal", "30 dollars", "2025-03-01");
    let city = b.go(fact(Some("notes/deal"), Some(ACME), "in Berlin"));
    let moved = next(city, "notes/deal", "in Lisbon", "");
    next(moved, "private/deal", "in Porto", "");
    let ended = b.go(fact(Some("notes/deal"), Some(ACME), "for sale"));
    b.save(&Change::EndFact {
        fact: ended,
        at: AT.into(),
    });
    b.go(fact(Some("notes/deal"), Some(ACME), "still true"));
    let read = |who: &str, page: u64, max: usize| {
        let part = b
            .now()
            .read_replaced(&Caller::member(who), page, max)
            .unwrap();
        (
            part.items
                .into_iter()
                .map(|r| (r.old.text, r.now.text, r.since))
                .collect::<Vec<_>>(),
            part.more,
        )
    };
    let row =
        |old: &str, now: &str, since: &str| (old.to_owned(), now.to_owned(), since.to_owned());
    let price = [
        row("20 dollars", "30 dollars", "2025-03-01"),
        row("10 dollars", "30 dollars", "2025-03-01"),
    ];
    let bob = [vec![row("in Berlin", "in Lisbon", AT)], price.to_vec()].concat();
    let owner = [
        vec![
            row("in Lisbon", "in Porto", AT),
            row("in Berlin", "in Porto", AT),
        ],
        price.to_vec(),
    ]
    .concat();
    for page in [acme, deal] {
        assert_eq!(read("bob", page, 9), (bob.clone(), false));
        assert_eq!(
            read("bob", page, 3),
            (bob.clone(), false),
            "a full page says nothing of hidden ones"
        );
        assert_eq!(read("bob", page, 2), (bob[..2].to_vec(), true));
        assert_eq!(read("owner", page, 9), (owner.clone(), false));
    }
    assert_eq!(read("bob", secret, 9), (vec![], false));
    assert_eq!(read("owner", secret, 9), (vec![], false));
    b.save(&Change::PurgePage { page: secret });
    assert_eq!(read("owner", acme, 9), (bob, false));
    b.save(&Change::PurgePage { page: deal });
    assert_eq!(read("owner", acme, 9), (vec![], false));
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

/// What a fact calls somebody isn't always the name of a page, and the page can come later. Both names count from the start.
#[test]
fn a_fact_is_about_the_page_it_names_before_that_is_there() {
    let say = |visibility: &str| Change::PutFact {
        fact: Fact {
            subject: "Carol Example".into(),
            visibility: visibility.into(),
            ..stated("the same words")
        },
        page: None,
        about: Some("people/carol".into()),
    };
    let purge = |subject: &str| Change::PurgeFact {
        source: "s".into(),
        subject: subject.into(),
        text: "the same words".into(),
    };
    for page_comes in [false, true] {
        for by in ["people/carol", "carol", "Carol Example"] {
            let b = Brain::with_people("called");
            let facts = ["private", "world"].map(|v| b.go(say(v)));
            assert!(!facts.iter().any(|f| b.reads_fact("bob", *f)));
            if page_comes {
                let carol = b.go(put("people/carol", json!({})));
                assert_eq!(facts.map(|f| places(&b, f)), [Some((0, carol)); 2]);
            }
            assert_eq!(b.save(&purge(by))["facts"], json!(2), "{by}");
            assert_eq!(b.refused(&say("world")), "fact_withdrawn");
        }
    }
}

/// The row of another fact knows its page and that page's name. A save that starts from it goes by what the caller says.
#[test]
fn a_save_that_starts_from_a_row_does_not_keep_its_names() {
    let b = Brain::with_people("from-a-row");
    let bob = Caller::member("bob");
    let [carol, dave] = ["people/carol", "people/dave"].map(|p| b.go(put(p, json!({}))));
    b.go(put("notes/one", json!({})));
    let mut works = fact(Some("notes/one"), Some("people/carol"), "She works there");
    if let Change::PutFact { fact, .. } = &mut works {
        fact.subject = "Carol Example".into();
    }
    let known = b.go(works);
    let mut earns = fact(None, Some("people/carol"), "She earns 5");
    if let Change::PutFact { fact, .. } = &mut earns {
        fact.visibility = "private".into();
    }
    b.go(earns);
    let row = b.now().read_fact(&bob, known).unwrap().unwrap();
    for (n, replaces) in [vec![], vec![known]].into_iter().enumerate() {
        let save = |subject: &str, text: &str, replaces: &[u64]| {
            let fact = Fact {
                subject: subject.into(),
                text: text.into(),
                ..row.clone()
            };
            let (page, about, replaces) = (None, None, replaces.to_vec());
            b.go(if replaces.is_empty() {
                Change::PutFact { fact, page, about }
            } else {
                Change::ReplaceFact {
                    fact,
                    page,
                    about,
                    replaces,
                    at: common::AT.into(),
                }
            })
        };
        let earns = save("Carol Example", "She earns 5", &replaces);
        assert!(b.now().read_fact(&bob, earns).unwrap().is_none());
        assert_eq!(texts(&b.now(), &bob, carol), ["She works there"][..1 - n]);
        let of_dave = save("people/dave", &format!("He left {n}"), &[]);
        assert_eq!(places(&b, of_dave), Some((0, dave)));
        b.go(delete("notes/one"));
        b.go(put("notes/one", json!({})));
        assert_eq!(places(&b, of_dave), Some((0, dave)));
    }
}

/// Its page kept it closed, and the save that corrects it says another page or none.
#[test]
fn a_fact_that_is_replaced_leaves_a_private_page_with_the_mark() {
    let b = Brain::with_people("leaves");
    b.go(put("diary", private()));
    b.go(put("open", json!({})));
    let row = |id: u64| b.now().unchecked().get::<Fact>(id, 0).unwrap().unwrap();
    for (n, page, was_on, private) in [
        (1, None, "diary", true),
        (2, Some("open"), "diary", true),
        (3, Some("diary"), "diary", false),
        (4, None, "open", false),
    ] {
        let was = b.go(fact(Some(was_on), None, "She earns nothing"));
        let new = b.go(Change::ReplaceFact {
            fact: Fact {
                text: format!("She earns {n}"),
                ..row(was)
            },
            page: page.map(Into::into),
            about: None,
            replaces: vec![was],
            at: common::AT.into(),
        });
        assert_eq!(row(new).is_private(), private, "{page:?}, {was_on}");
        let read = b.now().read_fact(&Caller::member("bob"), new).unwrap();
        assert_eq!(read.is_some(), was_on == "open", "{page:?}, {was_on}");
    }
}

/// Her page was renamed, and a second one under the old name is deleted. Whoever still uses that name means her.
#[test]
fn a_name_from_before_a_rename_keeps_the_mark_and_the_link() {
    let b = Brain::with_people("double");
    let bob = Caller::member("bob");
    let carol = b.go(put("people/carol", json!({})));
    let mut says = fact(None, Some("people/carol"), "She earns 5");
    let mark = |c: &mut Change, visibility: &str| {
        if let Change::PutFact { fact, .. } = c {
            fact.visibility = visibility.into();
        }
    };
    mark(&mut says, "private");
    b.go(says.clone());
    let mut page = put("p", json!({}));
    if let Change::PutPage { links, .. } = &mut page {
        links.push(("people/carol".into(), Link::default()));
    }
    let p = b.go(page.clone());
    b.go(rename("people/carol", "people/carol-example"));
    b.go(put("people/carol", json!({})));
    mark(&mut says, "world");
    let while_there = b.go(says.clone());
    b.go(delete("people/carol"));
    for again in [while_there, b.go(says)] {
        assert!(b.now().read_fact(&bob, again).unwrap().is_none());
    }
    let leads_to = || {
        let links = b.now().read_links(&bob, p, Way::From, &[], 9).unwrap();
        links.items.iter().map(|l| l.1.to).collect::<Vec<_>>()
    };
    b.go(page.clone());
    assert_eq!(leads_to(), [carol]);
    // The page links to both, and the second one is deleted and restored.
    let second = b.go(put("people/carol", json!({})));
    if let Change::PutPage { links, .. } = &mut page {
        links.push(("people/carol-example".into(), Link::default()));
    }
    b.go(page.clone());
    b.go(delete("people/carol"));
    b.go(page);
    b.go(common::restore(second));
    assert_eq!(leads_to().len(), 2);
}

/// -5% isn't 5%. How it's written otherwise doesn't matter.
#[test]
fn only_the_words_themselves_are_purged_or_withdrawn() {
    let (wrong, right) = ("The margin is -5%", "The margin is 5%");
    let say = |text: &str| fact(None, Some(ACME), text);
    for purged in [false, true] {
        let b = Brain::with_people("exactly");
        b.go(put(ACME, json!({})));
        let facts = [wrong, right, "the  MARGIN is -5%."].map(|t| b.go(say(t)));
        let backup = b.dir.at("backup.redb");
        b.e.store.backup(&backup).unwrap();
        let (source, subject, text) = ("s".into(), ACME.into(), wrong.into());
        let done = b.save(&if purged {
            Change::PurgeFact {
                source,
                subject,
                text,
            }
        } else {
            Change::WithdrawFact {
                source,
                subject,
                text,
            }
        });
        assert_eq!(done["facts"], 2);
        let there = |e: &gbrain_records::engine::Engine| {
            let v = e.store.snapshot().unwrap();
            facts.map(|f| v.unchecked().get::<Fact>(f, 0).unwrap().is_some())
        };
        assert_eq!(there(&b.e), [false, true, false]);
        b.go(say(right));
        assert_eq!(b.refused(&say(wrong)), "fact_withdrawn");
        // Also if only the right one has a sign.
        b.go(say("It grew by -7"));
        b.save(&Change::WithdrawFact {
            source: "s".into(),
            subject: ACME.into(),
            text: "It grew by 7".into(),
        });
        b.go(say("It grew by -7"));
        assert_eq!(b.refused(&say("it grew by 7.")), "fact_withdrawn");
        if purged {
            let (to, purges) = (b.dir.at("restored"), b.e.store.purges().unwrap());
            gbrain_records::backup::restore(&backup, &to, &purges, &Default::default()).unwrap();
            let e = open(&to);
            assert_eq!(there(&e), [false, true, false]);
            e.commit(&say(right), None).unwrap();
            assert!(e.commit(&say(wrong), None).is_err());
        }
    }
}

/// One page had the name and was renamed. The next one got it and is deleted, so what is said about the name waits for that one.
#[test]
fn a_name_that_two_pages_had_means_the_later_one() {
    let b = Brain::with_people("two");
    let bob = Caller::member("bob");
    let first = b.go(put("people/m", json!({})));
    let of_first = b.go(fact(None, Some("people/m"), "f"));
    b.go(rename("people/m", "people/old-m"));
    let last = b.go(put("people/m", private()));
    let of_last = b.go(fact(None, Some("people/m"), "f"));
    b.go(delete("people/m"));
    b.go(put("to", json!({})));
    let mut c = put("other", json!({}));
    if let Change::PutPage { links, .. } = &mut c {
        let link = Link {
            stated_on: "people/m".into(),
            context: "words of the private one".into(),
            ..Link::default()
        };
        links.push(("to".into(), link));
    }
    let other = b.go(c);
    let links = b.now().read_links(&bob, other, Way::From, &[], 9).unwrap();
    assert!(links.items.is_empty());
    let on_it = b.go(fact(Some("people/m"), None, "on it"));
    assert_eq!(places(&b, on_it), Some((0, 0)));
    let done = b.save(&Change::PurgeFact {
        source: "s".into(),
        subject: "people/m".into(),
        text: "f".into(),
    });
    assert_eq!(done["facts"], 1);
    assert_eq!(
        [of_first, of_last].map(|f| places(&b, f)),
        [Some((0, first)), None]
    );
    b.go(restore(last));
    assert_eq!(places(&b, on_it), Some((last, 0)));

    // The same name in two folders. Purged by the short one, the fact about the other stays.
    let deleted = b.go(put("companies/dave", json!({})));
    let [of_it, _] = ["companies/dave", "people/dave"].map(|p| {
        b.go(put(p, json!({})));
        b.go(fact(None, Some(p), "g"))
    });
    b.go(delete("companies/dave"));
    let done = b.save(&Change::PurgeFact {
        source: "s".into(),
        subject: "dave".into(),
        text: "g".into(),
    });
    assert_eq!(
        (&done["facts"], places(&b, of_it)),
        (&json!(1), Some((0, deleted)))
    );
    // A page that has the name comes before one that had it.
    b.go(put("erin", json!({})));
    b.go(rename("erin", "notes/erin"));
    let erin = b.go(put("people/erin", json!({})));
    let f = b.go(fact(None, Some("erin"), "h"));
    assert_eq!(places(&b, f), Some((0, erin)));
}
