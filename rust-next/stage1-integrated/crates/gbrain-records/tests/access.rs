//! Who reads what. A plain model says it person by person, and every read and the list for search have to agree with it, for each caller, through older
//! snapshots, and after a restart or a kill.

use common::*;
use gbrain_records::access::Caller;
use gbrain_records::rows::*;
use gbrain_records::store::{Snapshot, Way};
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::Ordering::Relaxed;

mod common;

type Names = BTreeSet<String>;
fn names(all: &[&str]) -> Names {
    all.iter().map(|s| (*s).into()).collect()
}
fn source(id: &str, owner_only: bool, owners: &[&str]) -> Change {
    Change::PutSource(Source {
        id: id.into(),
        owner_only,
        owners: owners.iter().map(|o| (*o).into()).collect(),
        ..Source::default()
    })
}
fn private_to(id: &str, who: &str) -> Change {
    Change::PutSource(Source {
        id: id.into(),
        private_to: who.into(),
        ..Source::default()
    })
}
fn from(who: &str, sources: Option<&[&str]>) -> Caller {
    Caller {
        sources: sources.map(names),
        ..Caller::member(who)
    }
}
fn speaking(who: Option<&str>, acting_for: &[&str], sources: Option<&[&str]>) -> Caller {
    Caller {
        member: who.map(Into::into),
        acting_for: Some(acting_for.iter().map(|s| (*s).into()).collect()),
        sources: sources.map(names),
        ..Caller::default()
    }
}

/// What is on a page: a link to `target`, an entry and a take. And two facts, one of them private.
fn full(b: &Brain, at: &str, slug: &str, fields: serde_json::Value) -> (u64, [u64; 2]) {
    let mut c = in_source(at, put(slug, fields));
    if let Change::PutPage { links, entries, .. } = &mut c {
        links.push(("target".into(), Link::default()));
        entries.push(TimelineEntry {
            summary: "an entry".into(),
            ..TimelineEntry::default()
        });
    }
    let page = b.go(c);
    b.go(Change::PutTakes {
        source: at.into(),
        slug: slug.into(),
        takes: vec![Take {
            claim: "a take".into(),
            holder: "bob".into(),
            active: true,
            ..Take::default()
        }],
    });
    let facts = ["world", "private"].map(|visibility| {
        b.go(Change::PutFact {
            fact: Fact {
                source: at.into(),
                text: visibility.into(),
                visibility: visibility.into(),
                ..Fact::default()
            },
            page: Some(slug.into()),
            about: Some("target".into()),
        })
    });
    (page, facts)
}
/// The page, its text, an older one, a link, an entry, a take, whether search has it, and the two facts.
fn reads(b: &Brain, c: &Caller, page: u64, facts: [u64; 2]) -> [bool; 9] {
    let (v, newest) = (b.now(), b.e.store.newest());
    let rights = newest.access.rights(c);
    let in_list = newest
        .readable(c)
        .contains(u32::try_from(page).expect("small"));
    assert_eq!(
        in_list,
        rights.is_some_and(|r| newest.may_read(&r, page)),
        "{c:?}"
    );
    let [open, private] = facts.map(|f| v.read_fact(c, f).unwrap().is_some());
    [
        v.read_page(c, page).unwrap().is_some(),
        v.read_body(c, page).unwrap().is_some() && !v.read_chunks(c, page).unwrap().is_empty(),
        !v.read_versions(c, page).unwrap().is_empty(),
        !v.read_links(c, page, Way::From, &[], 9)
            .unwrap()
            .items
            .is_empty(),
        !v.read_entries(c, page).unwrap().is_empty(),
        !v.read_takes(c, page).unwrap().is_empty(),
        in_list,
        open,
        private,
    ]
}

/// Alice and Bob each have a source of their own. A private page there is read by whom the source belongs to and on the brain's machine, and not by the
/// brain's owner over a connection. In a source that belongs to nobody, a private page is the brain owner's.
#[test]
fn a_private_page_is_read_by_whoever_owns_its_source() {
    let b = Brain::with_people("own-sources");
    b.save(&source("of-alice", false, &["alice"]));
    b.save(&source("of-bob", false, &["bob"]));
    let all: Option<&[&str]> = Some(&["s", "of-alice", "of-bob"]);
    let callers = ["alice", "bob", "owner"].map(|w| from(w, all));
    let owners = |of: &str| b.e.store.newest().access.owners_of(of).to_vec();
    assert_eq!(["of-alice", "s"].map(owners), [["alice"], ["owner"]]);
    for (at, his) in [("of-alice", 0), ("of-bob", 1), ("s", 2)] {
        b.go(in_source(at, put("target", json!({}))));
        for private_page in [false, true] {
            let slug = format!("page-{private_page}");
            b.go(in_source(at, put_text(&slug, json!({}), "older")));
            let fields = if private_page { private() } else { json!({}) };
            let (page, facts) = full(&b, at, &slug, fields);
            for (n, c) in callers.iter().enumerate() {
                // The list of a credential gives nobody somebody else's source. The brain's owner reads all of them.
                let (mine, open) = (n == his, !private_page && (at == "s" || n == 2));
                let on_it = mine || open;
                let mut want = [on_it; 9];
                want[8] = mine;
                assert_eq!(reads(&b, c, page, facts), want, "{at} {slug} {c:?}");
            }
            assert_eq!(reads(&b, &Caller::local(), page, facts), [true; 9]);
            // Whoever else hears the answer has to be allowed too.
            for others in [&["guest"][..], &["group:team"], &["member:bob", "guest"]] {
                let c = speaking(Some("owner"), others, all);
                let mut want = [!private_page && at == "s"; 9];
                want[8] = false;
                if others.len() == 2 || at == "s" {
                    assert_eq!(reads(&b, &c, page, facts), want, "{at} {slug} {c:?}");
                }
            }
        }
    }
}

/// Everything in a private source is for one person, whether it's marked or not. The brain's owner has one of his own.
#[test]
fn a_private_source_is_read_by_one_person() {
    let b = Brain::with_people("private-source");
    let ids = ["alice", "bob", "owner"];
    let (every, none) = ([true; 9], [false; 9]);
    for (at, who, his) in [("a", "alice", 0), ("o", "owner", 2)] {
        // Whatever else the source says.
        b.save(&Change::PutSource(Source {
            id: at.into(),
            owner_only: true,
            owners: vec!["bob".into()],
            private_to: who.into(),
            ..Source::default()
        }));
        let owners = b.e.store.newest().access.owners_of(at).to_vec();
        assert_eq!(owners, [ids[his]]);
        b.go(in_source(at, put("target", json!({}))));
        for slug in ["open", "marked"] {
            b.go(in_source(at, put_text(slug, json!({}), "older")));
            let fields = if slug == "open" { json!({}) } else { private() };
            let (page, facts) = full(&b, at, slug, fields);
            for (n, id) in ids.iter().enumerate() {
                let want = if n == his { every } else { none };
                let all = [from(id, None), from(id, Some(&[at]))];
                assert!(
                    all.iter().all(|c| reads(&b, c, page, facts) == want),
                    "{at} {slug} {id}"
                );
            }
            let token = Caller {
                sources: Some(names(&[at])),
                ..Caller::default()
            };
            let two = speaking(Some(ids[his]), &["member:bob"], None);
            for c in [token, two, speaking(Some(ids[his]), &["guest"], None)] {
                assert_eq!(reads(&b, &c, page, facts), none, "{at} {slug} {c:?}");
            }
            assert_eq!(reads(&b, &Caller::local(), page, facts), every);
        }
    }
}

/// A brief has what is private for the brain's owner alone. If he wants none of it, what he alone reads is left out too, marked or not.
#[test]
fn a_brief_has_what_is_private_for_the_owner_alone() {
    let b = Brain::with_people("brief");
    b.save(&private_to("a", "alice"));
    b.save(&private_to("o", "owner"));
    let mut pages = Vec::new();
    for at in ["a", "o", "team"] {
        if at == "team" {
            b.save(&source(at, false, &[]));
        }
        pages.push(b.go(in_source(at, put("open", json!({})))));
        pages.push(b.go(in_source(at, put("marked", private()))));
    }
    let read = |c: &Caller| pages.iter().map(|p| b.reads(c, *p)).collect::<Vec<_>>();
    let brief = |c: Caller| Caller {
        open: true,
        but_the_owner: true,
        ..c
    };
    let (yes, no) = (true, false);
    // Alice's own source, the owner's, and everybody's: a page without a mark and one with it.
    for (who, of_his, none_private) in [
        (Caller::local(), [yes; 6], [no, no, no, no, yes, no]),
        (Caller::member("owner"), [no, no, yes, yes, yes, yes], [no, no, no, no, yes, no]),
        (Caller::member("alice"), [yes, no, no, no, yes, no], [yes, no, no, no, yes, no]),
        (Caller::member("bob"), [no, no, no, no, yes, no], [no, no, no, no, yes, no]),
        (speaking(Some("owner"), &["guest"], None), [no, no, no, no, yes, no], [no, no, no, no, yes, no]),
    ] {
        assert_eq!(read(&brief(who.clone())), of_his, "{who:?}");
        assert_eq!(read(&who.clone().open()), none_private, "{who:?}");
    }
}

/// Only a call that says so opens a private source. What is marked itself stays private then.
#[test]
fn a_private_source_is_opened_by_a_call_of_its_own() {
    let b = Brain::with_people("open-source");
    b.save(&private_to("a", "alice"));
    let open = b.go(in_source("a", put("open", json!({}))));
    let marked = b.go(in_source("a", put("marked", private())));
    let read = |who: &str| [open, marked].map(|p| b.reads(&Caller::member(who), p));
    let closed = |b: &Brain| {
        let read = |who: &str| [open, marked].map(|p| b.reads(&Caller::member(who), p));
        assert_eq!(
            [read("alice"), read("bob"), read("owner")],
            [[true; 2], [false; 2], [false; 2]]
        );
    };
    closed(&b);
    for (archived, owners) in [(true, &["bob"][..]), (false, &[])] {
        b.save(&Change::PutSource(Source {
            id: "a".into(),
            archived,
            owners: owners.iter().map(|o| (*o).into()).collect(),
            ..Source::default()
        }));
        closed(&b);
    }
    b.save(&private_to("a", "alice"));
    for who in ["bob", "owner"] {
        assert_eq!(b.refused(&private_to("a", who)), "private_to_somebody_else");
    }
    closed(&b);
    let open_it = |id: &str| Change::OpenPrivateSource { source: id.into() };
    for id in ["s", "nowhere"] {
        assert_eq!(b.refused(&open_it(id)), "not_a_private_source");
    }
    let old = b.now();
    let unmarked = |source: &str| b.e.store.newest().unmarked_in(source);
    assert_eq!([unmarked("a"), unmarked("nowhere")], [1, 0]);
    b.save(&open_it("a"));
    assert_eq!(
        [read("alice"), read("bob"), read("owner")],
        [[true, false], [true, false], [true, true]]
    );
    // Closed again, it counts for what was read before as well.
    b.save(&private_to("a", "alice"));
    closed(&b);
    assert!(
        old.read_page(&Caller::member("bob"), open)
            .unwrap()
            .is_none()
    );
}

#[test]
fn a_fact_that_is_replaced_leaves_a_private_source_with_the_mark() {
    let b = Brain::with_people("leaves-source");
    b.save(&private_to("a", "alice"));
    let in_it = |source: &str, text: &str| Fact {
        source: source.into(),
        text: text.into(),
        visibility: "world".into(),
        ..Fact::default()
    };
    let (page, about) = (None, None);
    let was = b.go(Change::PutFact {
        fact: in_it("a", "She earns 4"),
        page: None,
        about: None,
    });
    let new = b.go(Change::ReplaceFact {
        fact: in_it("s", "She earns 5"),
        page,
        about,
        replaces: vec![was],
        at: common::AT.into(),
    });
    let who = ["bob", "owner"].map(|w| b.reads_fact(w, new));
    assert_eq!(who, [false, true]);
}

/// Nobody has said whose it is.
#[test]
fn a_source_without_a_row_is_closed() {
    let b = Brain::with_people("no-row");
    let (page, facts) = full(&b, "unknown", "p", json!({}));
    let all: Option<&[&str]> = Some(&["unknown"]);
    let token = Caller {
        sources: Some(names(&["unknown"])),
        ..Caller::default()
    };
    for c in [from("owner", None), from("bob", all), token] {
        assert_eq!(reads(&b, &c, page, facts), [false; 9], "{c:?}");
    }
    let read = reads(&b, &Caller::local(), page, facts);
    assert!(read[0]);
    b.save(&private_to("unknown", "alice"));
    assert!(b.reads(&Caller::member("alice"), page));
    assert!(!b.reads(&Caller::member("owner"), page));
}

/// Someone who isn't in reads nothing at all, and no way of asking makes him somebody else.
#[test]
fn who_is_not_in_reads_nothing() {
    let b = Brain::with_people("strangers");
    b.go(put("target", json!({})));
    b.go(put_text("p", json!({}), "older"));
    let (page, facts) = full(&b, "s", "p", json!({}));
    b.save(&source("closed", true, &[]));
    b.go(in_source("closed", put("target", json!({}))));
    b.go(in_source("closed", put_text("p", json!({}), "older")));
    let (closed, its_facts) = full(&b, "closed", "p", json!({}));
    let nothing = [false; 9];
    let mut some = [true; 9];
    some[8] = false;
    b.save(&Change::PutMember(Member {
        id: "gone".into(),
        disabled: true,
        ..Member::default()
    }));
    b.save(&Change::PutMember(Member {
        id: "limited".into(),
        sources: Some(names(&["t"])),
        ..Member::default()
    }));
    let s: Option<&[&str]> = Some(&["s"]);
    for c in [
        Caller::default(),
        from("stranger", None),
        from("", None),
        from("Owner", None),
        from("member:owner", None),
        from("gone", None),
        from("limited", None),
        from("limited", s),
        from("alice", Some(&[])),
        from("alice", Some(&["t"])),
        from("owner", Some(&["t"])),
        speaking(None, &["member:alice"], None),
        speaking(Some("alice"), &[], None),
        speaking(Some("alice"), &["member:stranger"], None),
        speaking(Some("alice"), &["member:gone"], None),
        speaking(None, &["member:alice", "member:limited"], s),
        speaking(Some("gone"), &["member:alice"], None),
        speaking(Some("owner"), &["member:limited"], None),
        speaking(Some("alice"), &["alice"], None),
        speaking(Some("alice"), &["guest:x"], None),
        speaking(None, &["member:alice", "nobody"], s),
    ] {
        assert_eq!(reads(&b, &c, page, facts), nothing, "{c:?}");
        assert_eq!(reads(&b, &c, closed, its_facts), nothing, "{c:?}");
    }
    let nobody_in_particular = Caller {
        sources: s.map(names),
        ..Caller::default()
    };
    for c in [
        from("alice", None),
        from("alice", s),
        nobody_in_particular,
        speaking(None, &["member:alice"], s),
        speaking(Some("owner"), &["member:alice"], None),
        speaking(Some("owner"), &["guest"], None),
        speaking(None, &["guest"], s),
    ] {
        assert_eq!(reads(&b, &c, page, facts), some, "{c:?}");
        assert_eq!(reads(&b, &c, closed, its_facts), nothing, "{c:?}");
    }
    // A list that names it doesn't open what is the owner's alone.
    for c in [
        from("alice", Some(&["closed"])),
        speaking(Some("owner"), &["member:alice"], Some(&["closed"])),
        speaking(None, &["guest"], Some(&["closed"])),
    ] {
        assert_eq!(reads(&b, &c, closed, its_facts), nothing, "{c:?}");
    }
    let owner = from("owner", None);
    assert_eq!(reads(&b, &owner, closed, its_facts), [true; 9]);
    let itself = speaking(Some("owner"), &["member:owner"], None);
    assert_eq!(reads(&b, &itself, closed, its_facts), [true; 9]);
}

/// Disabled, or no longer given the source. What was opened before then gives nothing either, and the next start knows it too.
#[test]
fn who_is_no_longer_in_reads_nothing_from_the_next_read_on() {
    for removed in [true, false] {
        let b = Brain::with_people("no-longer");
        b.go(put("target", json!({})));
        b.go(put_text("p", json!({}), "older"));
        let (page, facts) = full(&b, "s", "p", json!({}));
        let old = b.now();
        let bob = from("bob", None);
        assert_eq!(reads(&b, &bob, page, facts)[..8], [true; 8]);
        assert!(old.read_page(&bob, page).unwrap().is_some());
        b.save(&Change::PutMember(Member {
            id: "bob".into(),
            disabled: removed,
            sources: (!removed).then(|| names(&["t"])),
            ..Member::default()
        }));
        assert!(old.read_page(&bob, page).unwrap().is_none());
        assert!(old.read_body(&bob, page).unwrap().is_none());
        assert!(old.read_versions(&bob, page).unwrap().is_empty());
        assert!(old.read_entries(&bob, page).unwrap().is_empty());
        assert!(old.read_fact(&bob, facts[0]).unwrap().is_none());
        assert!(old.text_saved_at(&bob, page).unwrap().is_none());
        assert_eq!(reads(&b, &bob, page, facts), [false; 9]);
        assert!(b.sees("alice", page), "control");
        drop(old);
        let Brain { e, dir } = b;
        drop(e);
        let e = open(&dir.at("brain"));
        let b = Brain { e, dir };
        assert_eq!(reads(&b, &bob, page, facts), [false; 9]);
    }
}

/// Saved without the mark, by fields, under another kind, after a delete, or as another copy of the notes has it: it stays private until it's lifted.
#[test]
fn no_save_lifts_the_mark() {
    let b = Brain::with_people("mark");
    let p = b.go(put("p", private()));
    let who = |p| each(|w| b.sees(w, p));
    let mine = [false, false, true];
    let fields = [
        json!({}),
        json!(null),
        json!({ "visibility": "world" }),
        json!({ "visibility": null }),
        json!({ "visibility": ["private"] }),
    ];
    for f in &fields {
        for imported in [false, true] {
            let c = put("p", f.clone());
            let c = if imported {
                Change::Import(Box::new(c))
            } else {
                c
            };
            assert_eq!((b.go(c), who(p)), (p, mine), "{f}");
        }
        b.go(set("p", "visibility", f["visibility"].clone()));
        assert_eq!(who(p), mine, "{f}");
    }
    b.go(rename("p", "q"));
    b.go(delete("q"));
    assert_eq!(who(p), [false; 3]);
    // Another text is another page, and nobody said that this one is private.
    let other = b.go(put_text("q", json!({}), "nothing of that"));
    assert_eq!(who(other), [true; 3]);
    b.go(delete("q"));
    let old = || put_text("q", json!({}), "the text of p");
    let new = b.go(old());
    assert_ne!(new, p);
    assert_eq!(who(new), mine);
    b.save(&lift(new));
    assert_eq!(who(new), [true; 3]);
    // The older one of the name is still private, and that says nothing about this one from now on.
    b.go(put_text("q", json!({}), "another text"));
    assert_eq!(who(new), [true; 3]);
    b.go(set("q", "visibility", "private".into()));
    assert_eq!(who(new), mine);
    // Open when it was deleted, and written again: only what was private and wasn't opened is private.
    b.save(&lift(new));
    b.go(delete("q"));
    assert_eq!(who(b.go(old())), [true; 3]);

    let say = |visibility: &str| Fact {
        source: "s".into(),
        text: "the same".into(),
        visibility: visibility.into(),
        ..Fact::default()
    };
    // What says nothing is private as well.
    for visibility in ["private", "", "World"] {
        let old = b.go(Change::PutFact {
            fact: say(visibility),
            page: None,
            about: None,
        });
        let new = b.go(Change::ReplaceFact {
            fact: say("world"),
            page: None,
            about: None,
            replaces: vec![old],
            at: AT.into(),
        });
        let who = |f| each(|w| b.reads_fact(w, f));
        assert_eq!([old, new].map(who), [mine; 2], "{visibility}");
        b.save(&lift(new));
        assert_eq!([old, new].map(who), [mine, [true; 3]]);
    }

    // The same words again, as when a job reads the same notes once more.
    let say = |source: &str, about: &str, text: &str, visibility: &str| {
        b.go(Change::PutFact {
            fact: Fact {
                source: source.into(),
                text: text.into(),
                visibility: visibility.into(),
                ..Fact::default()
            },
            page: None,
            about: Some(about.into()),
        })
    };
    b.save(&source("t", false, &[]));
    let first = say("s", "carol", "She moves in May", "private");
    let again = say("s", "carol", "she  moves in may", "world");
    let others = [
        say("s", "carol", "She moves in June", "world"),
        say("s", "dave", "She moves in May", "world"),
        say("t", "carol", "She moves in May", "world"),
    ];
    let who = |f| each(|w| b.reads_fact(w, f));
    assert_eq!([first, again].map(who), [mine; 2]);
    // However the person is called: by the last part of the page's name, by all of it, or by a name the page got later.
    b.go(put("people/erin", json!({})));
    let text = "She earns 500";
    for name in ["people/erin", "erin", "people/erin-example"] {
        if name == "people/erin-example" {
            b.go(rename("people/erin", name));
        }
        for (i, other) in ["erin", "people/erin", name].into_iter().enumerate() {
            let text = format!("{text}, {name}, {i}");
            let all = [
                say("s", name, &text, "private"),
                say("s", other, &text, "world"),
            ];
            assert_eq!(all.map(who), [mine; 2], "{name}, {other}");
        }
    }
    assert_eq!(others.map(who), [[true; 3]; 3]);
}

/// Whoever saves may still know the page by a name it had, and not know that it's private.
#[test]
fn a_name_that_a_private_page_had_does_not_lead_past_the_mark() {
    for how in [
        "there",
        "alias",
        "renamed",
        "deleted",
        "purged since",
        "deleted with another",
        "renamed and deleted",
    ] {
        for on_page in [false, true] {
            let b = Brain::with_people("had");
            let m = b.go(put("m", json!({})));
            let p = b.go(by_job(put("p", private()), &["m"]));
            let name = if how == "alias" { "z" } else { "p" };
            match how {
                "alias" => {
                    b.go(Change::AddAlias {
                        source: "s".into(),
                        slug: "p".into(),
                        alias: name.into(),
                    });
                }
                "deleted" | "purged since" => {
                    b.go(delete("p"));
                }
                "deleted with another" => {
                    b.save(&purge(m));
                }
                "there" => {}
                _ => {
                    b.go(rename("p", "q"));
                    if how == "renamed and deleted" {
                        b.go(delete("q"));
                    }
                }
            }
            let new = b.go(if on_page {
                fact(Some(name), None, "words")
            } else {
                put_text(name, json!({}), "the text of p")
            });
            if how == "purged since" {
                b.save(&purge(p));
            }
            let read = if on_page {
                b.reads_fact("bob", new)
            } else {
                b.sees("bob", new)
            };
            assert!(!read, "{how}, {on_page}");
            assert!(b.now().unchecked().get::<Page>(new, 0).unwrap().is_some() != on_page);
        }
    }
    // One that had the name long ago is there again, and the last one that had it isn't.
    let b = Brain::with_people("long-ago");
    let first = b.go(put("a", private()));
    b.go(rename("a", "b"));
    b.go(delete("b"));
    b.go(put("a", json!({})));
    b.go(set("a", "visibility", "private".into()));
    b.go(delete("a"));
    let f = b.go(fact(Some("a"), None, "words"));
    b.go(restore(first));
    assert!(!b.reads_fact("bob", f));
}

/// What a job read is named only to whoever may read it too.
#[test]
fn an_answer_does_not_name_a_private_page_it_was_made_from() {
    let b = Brain::with_people("made-from-private");
    b.member("alice");
    b.save(&source("mine", false, &["alice"]));
    b.go(in_source("mine", put("people/carol", private())));
    b.go(put("hidden", private()));
    b.go(put("open", json!({})));
    let from = [("mine", "people/carol"), ("s", "hidden"), ("s", "open")];
    let from = from.map(|(source, slug)| Origin {
        source: source.into(),
        slug: slug.into(),
        stays: false,
    });
    let mut c = put("summary", json!({}));
    if let Change::PutPage { page, entries, .. } = &mut c {
        page.taken_from = from.to_vec();
        entries.push(TimelineEntry {
            summary: "e".into(),
            taken_from: from.to_vec(),
            ..TimelineEntry::default()
        });
    }
    let page = b.go(c);
    b.go(Change::PutTakes {
        source: "s".into(),
        slug: "summary".into(),
        takes: vec![Take {
            claim: "t".into(),
            active: true,
            taken_from: from.to_vec(),
            ..Take::default()
        }],
    });
    let mut c = fact(Some("summary"), None, "f");
    if let Change::PutFact { fact, .. } = &mut c {
        fact.taken_from = from.to_vec();
    }
    let fact = b.go(c);
    let v = b.now();
    let named = |c: &Caller| {
        let all = [
            v.read_page(c, page).unwrap().unwrap().taken_from,
            v.read_entries(c, page).unwrap().remove(0).taken_from,
            v.read_takes(c, page).unwrap().remove(0).taken_from,
            v.read_fact(c, fact).unwrap().unwrap().taken_from,
        ];
        assert!(all.iter().all(|a| *a == all[0]), "{c:?}: {all:?}");
        let names = all[0].iter().map(|o| o.slug.clone());
        names.collect::<Vec<_>>()
    };
    assert_eq!(named(&Caller::member("alice")), ["people/carol", "open"]);
    assert_eq!(named(&Caller::member("bob")), ["open"]);
    assert_eq!(named(&Caller::member("owner")), ["hidden", "open"]);
    assert_eq!(named(&Caller::local()), ["people/carol", "hidden", "open"]);
}

/// The entry of an event is left out for whoever may not read the page of that event.
#[test]
fn an_entry_is_read_by_who_may_read_the_page_of_its_event() {
    let b = Brain::with_people("events");
    let event = b.put("event", json!({}));
    let mut c = put("list", json!({}));
    if let Change::PutPage { entries, .. } = &mut c {
        for (summary, event) in [("plain", ""), ("of the event", "event")] {
            entries.push(TimelineEntry {
                summary: summary.into(),
                event: event.into(),
                ..TimelineEntry::default()
            });
        }
    }
    let list = b.go(c);
    let see = |c: &Caller| {
        let all = b.now().read_entries(c, list).unwrap();
        all.into_iter().map(|e| e.summary).collect::<Vec<_>>()
    };
    let (bob, owner) = (Caller::member("bob"), Caller::member("owner"));
    let both = ["plain", "of the event"];
    assert_eq!(see(&bob), both);
    b.go(set("event", "visibility", "private".into()));
    assert_eq!(see(&bob), ["plain"]);
    for c in [&owner, &Caller::local()] {
        assert_eq!(see(c), both);
    }
    b.save(&lift(event));
    assert_eq!(see(&bob), both);
}

/// A text from when the page was private stays its owner's after the page is opened, unless it was open before.
#[test]
fn an_older_version_keeps_the_mark_it_had() {
    let b = Brain::with_people("older");
    let p = b.go(put_text("p", json!({}), "open"));
    b.go(put_text("p", private(), "private"));
    b.go(put_text("p", json!({}), "private still"));
    b.save(&lift(p));
    b.go(put_text("p", json!({}), "open again"));
    let read = |who: &str| {
        let all = b.now().read_versions(&Caller::member(who), p).unwrap();
        all.into_iter().map(|v| v.1.truth).collect::<Vec<_>>()
    };
    assert_eq!(read("owner"), ["open", "private", "private still"]);
    // The mark was lifted before "private still" was replaced.
    assert_eq!(read("bob"), ["open", "private still"]);
}

/// Two members share a source. What is private there is for the brain's owner, whenever it is marked, and for a source that belongs to them it's theirs.
#[test]
fn whom_a_source_is_shared_with_reads_only_what_is_open_there() {
    let b = Brain::with_people("shared");
    b.save(&Change::PutSource(Source {
        id: "s".into(),
        readers: vec!["bob".into()],
        ..Source::default()
    }));
    let p = b.go(put("p", json!({})));
    let read = |c: &Caller| {
        let newest = b.e.store.newest();
        let listed = newest.readable(c).contains(u32::try_from(p).unwrap());
        assert_eq!(b.now().read_page(c, p).unwrap().is_some(), listed);
        listed
    };
    let all = || ["owner", "bob", "alice"].map(|w| read(&Caller::member(w)));
    assert_eq!(all(), [true, true, false]);
    assert!(!read(&speaking(
        None,
        &["member:bob", "group:team"],
        Some(&["s"])
    )));
    b.go(put("p", json!({ "visibility": "private" })));
    assert_eq!(all(), [true, false, false]);
    let access = b.e.store.newest().access.clone();
    assert_eq!(
        (access.owners_of("s"), access.is_everybodys("s")),
        (&["owner".to_owned()][..], false)
    );
    b.save(&source("s", false, &["bob"]));
    assert_eq!(all(), [false, true, false]);
}

/// Old material. It's in no list for anybody, and can still be opened.
#[test]
fn an_archived_source_is_in_no_list() {
    let b = Brain::with_people("archived");
    let p = b.go(put("p", json!({})));
    let both = |c: &Caller| {
        let newest = b.e.store.newest();
        let rights = newest.access.rights(c).unwrap();
        let listed = newest.readable(c).contains(u32::try_from(p).unwrap());
        assert_eq!(newest.may_read(&rights, p), listed);
        (listed, b.now().read_page(c, p).unwrap().is_some())
    };
    let archive = |archived| {
        b.save(&Change::PutSource(Source {
            id: "s".into(),
            archived,
            ..Source::default()
        }));
        ["owner", "bob"].map(|w| both(&Caller::member(w))) == [(!archived, true); 2]
            && both(&Caller::local()) == (!archived, true)
    };
    assert!([true, false].into_iter().all(archive));
}

/// It stays out of search and answers for everybody. Whoever opens it by its number can look at it.
#[test]
fn a_page_in_quarantine_is_in_no_answer() {
    let b = Brain::with_people("junk");
    b.go(put("target", json!({})));
    b.go(put_text("p", json!({}), "older"));
    let (page, facts) = full(&b, "s", "p", json!({ "quarantine": { "reason": "junk" } }));
    let hidden = [true, true, true, false, false, false, false, false, false];
    for c in [Caller::local(), from("owner", None), from("bob", None)] {
        assert_eq!(reads(&b, &c, page, facts), hidden, "{c:?}");
    }
    b.go(set("p", "quarantine", json!(null)));
    let owner = from("owner", None);
    assert_eq!(reads(&b, &owner, page, facts), [true; 9]);
}

/// What a page in quarantine says of others counts for nobody.
#[test]
fn a_link_that_only_a_page_in_quarantine_states_is_not_there() {
    let b = Brain::with_people("junk-says");
    b.go(put("target", json!({})));
    b.go(put("says", json!({})));
    let mut c = put("p", json!({}));
    if let Change::PutPage { links, .. } = &mut c {
        let link = Link { stated_on: "says".into(), ..Link::default() };
        links.push(("target".into(), link));
    }
    let page = b.go(c);
    let bob = from("bob", None);
    let links = |c: &Caller| b.now().read_links(c, page, Way::From, &[], 9).unwrap().items.len();
    assert_eq!(links(&bob), 1);
    b.go(set("says", "quarantine", json!({ "reason": "junk" })));
    assert_eq!([links(&bob), links(&Caller::local())], [0, 0]);
}

/// A link in a source that others read too leads into no private source: it would tell whoever has a page of that name whether there is another one that
/// he may not read. A link in his private source can mean any page that he reads, and one that he doesn't changes nothing.
#[test]
fn a_link_leads_into_a_private_source_from_no_other() {
    let b = Brain::with_people("name-taken");
    for (id, who) in [("b", "bob"), ("o", "owner")] {
        b.save(&private_to(id, who));
    }
    let to = |page: Change, all: &[&str]| {
        let mut c = page;
        if let Change::PutPage { links, .. } = &mut c {
            links.extend(all.iter().map(|to| ((*to).into(), Link::default())));
        }
        b.go(c)
    };
    let list = to(put("list", json!({})), &["free", "taken"]);
    b.go(put("taken", private()));
    for source in ["b", "o"] {
        for slug in ["free", "taken"] {
            b.go(in_source(source, put(slug, json!({}))));
        }
    }
    let ends = |who: &str, page: u64, way: Way| {
        let all = b.now().read_links(&from(who, None), page, way, &[], 9).unwrap().items;
        all.into_iter().map(|(from, l)| (from, l.to)).collect::<Vec<_>>()
    };
    assert_eq!(ends("bob", list, Way::From), []);
    // The owner reads the private page in the same source.
    assert_eq!(ends("owner", list, Way::From).len(), 1);

    let older = b.go(put("deal", json!({})));
    b.save(&Change::Rename { source: "s".into(), from: "deal".into(), to: "deal-was".into() });
    let notes = to(in_source("b", put("notes", json!({}))), &["deal", "list"]);
    let his = [(notes, older), (notes, list)];
    assert_eq!(ends("bob", notes, Way::From), his);
    // Somebody gives the name to a private page, and deletes it.
    b.go(put("deal", private()));
    assert_eq!(ends("bob", notes, Way::From), his);
    assert_eq!(ends("bob", older, Way::To), his[..1]);
    b.save(&Change::DeletePage { source: "s".into(), slug: "deal".into(), at: "2026-03-01T00:00:00Z".into() });
    assert_eq!(ends("bob", notes, Way::From), his);
}

const SOURCES: [&str; 5] = ["s", "of-alice", "of-bob", "closed", "alone"];
const WHO: [&str; 3] = ["owner", "alice", "bob"];

/// `slug`, source, private, live, junk.
type Known = (String, String, bool, bool, bool);
#[derive(Clone, Default)]
struct Model {
    pages: BTreeMap<u64, Known>,
    facts: BTreeMap<u64, (u64, bool)>,
    disabled: Names,
    lists: BTreeMap<String, Names>,
}
impl Model {
    fn person(&self, who: &str, source: &str, private: bool) -> bool {
        if self.disabled.contains(who) {
            return false;
        }
        let list = self.lists.get(who);
        if list.is_some_and(|l| !l.contains(source)) {
            return false;
        }
        let named = list.is_some();
        match (who, source) {
            ("owner", "s" | "closed") | ("alice", "of-alice") | ("bob", "of-bob") => true,
            ("alice", "alone") => true,
            (_, "alone") => false,
            ("owner", _) => !private,
            (_, "s") => !private,
            (_, "closed") => false,
            _ => named && !private,
        }
    }
    fn may(&self, c: &Caller, source: &str, private: bool) -> bool {
        if c.local {
            return true;
        }
        if c.sources.as_ref().is_some_and(|l| !l.contains(source)) {
            return false;
        }
        let mut listeners = c.acting_for.iter().flatten();
        let ok = listeners.all(|p| match p.strip_prefix("member:") {
            Some(who) => self.person(who, source, private),
            None => source == "s" && !private,
        });
        ok && match &c.member {
            Some(who) => self.person(who, source, private),
            None if c.acting_for.is_some() => c.sources.is_some(),
            None => c.sources.is_some() && !["closed", "alone"].contains(&source) && !private,
        }
    }
    fn page(&self, c: &Caller, p: u64) -> bool {
        let page = self.pages.get(&p);
        page.is_some_and(|(_, source, private, live, _)| *live && self.may(c, source, *private))
    }
    fn fact(&self, c: &Caller, f: u64) -> bool {
        let Some((page, private)) = self.facts.get(&f) else {
            return false;
        };
        let Some((_, source, .., junk)) = self.pages.get(page) else {
            return false;
        };
        self.page(c, *page) && !junk && self.may(c, source, *private)
    }
}

fn some_caller(r: &mut Random) -> Caller {
    let mut c = Caller::default();
    if r.one_in(12) {
        return Caller::local();
    }
    if !r.one_in(4) {
        c.member = Some((*r.pick(&WHO)).into());
    }
    if r.one_in(2) {
        let some = r.below(4);
        c.sources = Some(names(
            &(0..some).map(|_| *r.pick(&SOURCES)).collect::<Vec<_>>(),
        ));
    }
    if r.one_in(3) {
        let all = [
            "guest",
            "group:team",
            "member:owner",
            "member:alice",
            "member:bob",
        ];
        let some = 1 + r.below(2);
        c.acting_for = Some((0..some).map(|_| (*r.pick(&all)).into()).collect());
    }
    c
}

#[test]
fn random_changes_match_a_simple_model() {
    let env = |name: &str, d: u64| std::env::var(name).map_or(d, |v| v.parse().unwrap());
    let (mut checks, mut open, mut old_open) = (0_u64, 0_u64, 0_u64);
    for seed in 0..env("SEEDS", 40) {
        let r = &mut Random::new(seed);
        let Brain { mut e, dir } = Brain::with_people(&format!("model-{seed}"));
        let go = |e: &gbrain_records::engine::Engine, c: Change| {
            let done = e.commit(&c, None);
            done.unwrap_or_else(|x| panic!("seed {seed}: {c:?}: {x}"))
        };
        go(&e, source("of-alice", false, &["alice"]));
        go(&e, source("of-bob", false, &["bob"]));
        go(&e, source("closed", true, &[]));
        go(&e, private_to("alone", "alice"));
        let mut m = Model::default();
        for round in 0..env("STEPS", 120) / 12 {
            let mut olds: Vec<(Snapshot, Model)> = Vec::new();
            for step in 0..12 {
                olds.truncate(3);
                olds.insert(0, (e.store.snapshot().unwrap(), m.clone()));
                let (slug, at) = (format!("p{}", r.below(4)), *r.pick(&SOURCES));
                let here = |m: &Model| {
                    let mut all = m.pages.iter();
                    let is = |p: &(&u64, &Known)| p.1.0 == slug && p.1.1 == at && p.1.3;
                    all.find(is).map(|p| *p.0)
                };
                let any = m.pages.keys().nth(r.below(m.pages.len().max(1))).copied();
                let marked = r.one_in(3);
                match (r.below(12), here(&m), any) {
                    (0..=3, was, _) => {
                        let mut fields = if marked { private() } else { json!({}) };
                        let junk = r.one_in(8);
                        if junk {
                            fields["quarantine"] = json!({});
                        }
                        let text = format!("{round} {step}");
                        let mut c = in_source(at, put_text(&slug, fields, &text));
                        if let Change::PutPage { links, entries, .. } = &mut c {
                            let itself = Link::default();
                            links.push((slug.clone(), itself));
                            entries.push(TimelineEntry::default());
                        }
                        let p = go(&e, c)["page"].as_u64().unwrap();
                        assert!(was.is_none_or(|w| w == p));
                        // Every text is another one here, so none says what an earlier page of the name has said.
                        let kept = was.is_some_and(|w| m.pages[&w].2);
                        let known = (slug, at.to_owned(), marked || kept, true, junk);
                        m.pages.insert(p, known);
                    }
                    (4 | 5, Some(p), _) => {
                        let visibility = if marked { "private" } else { "world" };
                        let c = Change::PutFact {
                            fact: Fact {
                                source: at.into(),
                                text: format!("{round} {step}"),
                                visibility: visibility.into(),
                                ..Fact::default()
                            },
                            page: Some(slug.clone()),
                            about: None,
                        };
                        let f = go(&e, c)["fact"].as_u64().unwrap();
                        m.facts.insert(f, (p, marked));
                    }
                    (6, Some(p), _) => {
                        go(
                            &e,
                            Change::DeletePage {
                                source: at.into(),
                                slug: slug.clone(),
                                at: AT.into(),
                            },
                        );
                        m.pages.get_mut(&p).unwrap().3 = false;
                    }
                    (7, _, Some(p)) => {
                        let k = m.pages[&p].clone();
                        let taken = m.pages.values().any(|o| o.0 == k.0 && o.1 == k.1 && o.3);
                        assert_eq!(e.commit(&restore(p), None).is_ok(), !k.3 && !taken);
                        m.pages.get_mut(&p).unwrap().3 |= !taken;
                    }
                    (8, _, Some(p)) => {
                        go(&e, purge(p));
                        m.pages.remove(&p);
                    }
                    (9, _, Some(p)) => {
                        go(&e, lift(p));
                        m.pages.get_mut(&p).unwrap().2 = false;
                    }
                    (10 | 11, _, _) => {
                        let who = *r.pick(&WHO);
                        let some = r.below(4);
                        let list = names(&(0..some).map(|_| *r.pick(&SOURCES)).collect::<Vec<_>>());
                        m.lists.remove(who);
                        if some > 0 {
                            m.lists.insert(who.into(), list);
                        }
                        m.disabled.remove(who);
                        if r.one_in(4) {
                            m.disabled.insert(who.into());
                        }
                        go(
                            &e,
                            Change::PutMember(Member {
                                id: who.into(),
                                disabled: m.disabled.contains(who),
                                sources: m.lists.get(who).cloned(),
                                ..Member::default()
                            }),
                        );
                    }
                    _ => {
                        e.checkpoint().unwrap();
                    }
                }
                for _ in 0..12 {
                    let c = some_caller(r);
                    let what = format!("seed {seed} round {round} step {step} {c:?}");
                    let list = e.store.newest().readable(&c);
                    let v = e.store.snapshot().unwrap();
                    for (p, (.., junk)) in &m.pages {
                        checks += 1;
                        let may = m.page(&c, *p);
                        open += u64::from(may);
                        assert_eq!(v.read_page(&c, *p).unwrap().is_some(), may, "{what} {p}");
                        let on_it = may && !junk;
                        assert_eq!(list.contains(*p as u32), on_it, "{what} {p}");
                        let links = v.read_links(&c, *p, Way::To, &[], 9).unwrap().items;
                        let entries = v.read_entries(&c, *p).unwrap();
                        assert!(links.is_empty() || on_it, "{what} {p}");
                        assert_eq!(entries.len(), usize::from(on_it), "{what} {p}");
                        for (old, was) in &olds {
                            let read = old.read_page(&c, *p).unwrap().is_some();
                            let was_live = was.pages.get(p).is_some_and(|k| k.3);
                            assert_eq!(read, may && was_live, "older snapshot, {what} {p}");
                            old_open += u64::from(read);
                        }
                    }
                    let in_list: Vec<u32> = list.iter().collect();
                    let known = |p: &u32| m.pages.contains_key(&u64::from(*p));
                    assert!(in_list.iter().all(known), "{what}");
                    for f in m.facts.keys() {
                        let read = v.read_fact(&c, *f).unwrap().is_some();
                        assert_eq!(read, m.fact(&c, *f), "{what} fact {f}");
                    }
                }
            }
            drop(olds);
            if r.one_in(2) {
                // Now and then as a kill leaves it, so the last saves come from the log.
                if r.one_in(2) {
                    e.store.io.fail_after.store(0, Relaxed);
                }
                drop(e);
                e = open_again(&dir);
            }
        }
    }
    println!(
        "{checks} pages asked for, {open} of them open, {old_open} read through older snapshots"
    );
    assert!(open > 1000 && old_open > 1000, "control");
}
fn open_again(dir: &Dir) -> gbrain_records::engine::Engine {
    open(&dir.at("brain"))
}
