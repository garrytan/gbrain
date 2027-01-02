//! What was made from a page is read by its owner alone while that page is marked private, without a mark of its own. It opens again with it.

use common::*;
use gbrain_records::rows::*;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

mod common;

fn brain(name: &str) -> Brain {
    let b = Brain::new(name);
    for who in ["alice", "bob"] {
        b.member(who);
    }
    b.owner("alice");
    b
}
fn of_kind(kind: &str, slug: &str, fields: Value) -> Change {
    let mut c = put(slug, fields);
    if let Change::PutPage { page, .. } = &mut c {
        page.kind = kind.into();
    }
    c
}
fn concept_from(atom: &str) -> Change {
    let mut c = of_kind("concept", "concept", json!({ "synthesized_by": "gbrain", "visibility": "world" }));
    if let Change::PutPage { links, .. } = &mut c {
        links.push((atom.into(), Link { kind: "synthesized_from".into(), source: "concept-provenance".into(), ..Link::default() }));
    }
    c
}
fn from(origins: &Value) -> Value {
    json!({ "derived_from": origins })
}
fn event_of(slug: &str) -> Value {
    json!({ "captured_via": "life-chronicle:gbrain", "event": { "what": "a call", "depth": slug } })
}
impl Brain {
    fn save_page(&self, c: &Change) -> u64 {
        self.save(c)["page"].as_u64().unwrap()
    }
    fn mark(&self, slug: &str) {
        self.save(&set(slug, "visibility", "private".into()));
    }
    fn open(&self, page: u64) {
        self.save(&Change::LiftPrivate { number: page });
    }
    /// Those of these pages that Bob reads. Alice, who owns the brain, reads all of them.
    fn bob_reads(&self, pages: &[u64]) -> Vec<bool> {
        assert!(pages.iter().all(|p| sees(&self.e, "alice", *p)));
        pages.iter().map(|p| sees(&self.e, "bob", *p)).collect()
    }
    fn is_marked(&self, page: u64) -> bool {
        self.now().unchecked().get::<Page>(page, 0).unwrap().unwrap().is_private()
    }
    fn again(mut self) -> Self {
        let Brain { e, dir } = self;
        drop(e);
        self = Brain { e: open(&dir.at("brain")), dir };
        self
    }
}

#[test]
fn what_was_made_from_a_page_closes_and_opens_with_it() {
    let b = brain("made-from");
    let origin = b.put("call", json!({}));
    let mut made = vec![
        b.put("one", from(&json!("call"))),
        b.put("list", from(&json!(["other", "call.md"]))),
        b.save_page(&of_kind("atom", "atom", json!({ "source_slug": "call", "visibility": "world" }))),
        b.save_page(&of_kind("event", "event", event_of("call"))),
    ];
    made.push(b.save_page(&concept_from("atom")));
    let of_digest = b.save_page(&of_kind("event", "of-digest", event_of("one")));
    made.push(of_digest);
    let others = [
        b.put("free", json!({})),
        b.put("twice", from(&json!("one"))),
        b.save_page(&of_kind("note", "no-atom", json!({ "source_slug": "call" }))),
        b.save_page(&of_kind("event", "no-chronicle", json!({ "event": { "depth": "call" } }))),
    ];
    let all = |b: &Brain, made_too: bool| {
        assert_eq!(b.bob_reads(&made), vec![made_too; made.len()]);
        assert_eq!(b.bob_reads(&others), [true; 4]);
        assert!(made.iter().all(|p| !b.is_marked(*p)));
    };
    all(&b, true);
    b.mark("call");
    all(&b, false);
    let b = b.again();
    all(&b, false);
    b.open(origin);
    all(&b, true);

    // Whatever it's called now, and whoever has its name. While it's deleted too.
    b.mark("call");
    b.save(&rename("call", "archive/call"));
    all(&b, false);
    b.save(&delete("archive/call"));
    all(&b, false);
    b.save(&Change::RestorePage { page: origin });
    all(&b, false);
    b.open(origin);
    all(&b, true);
    let again = b.again();
    all(&again, true);
}

/// The page is memos/discount-plan-v2, from the file `memos/Discount Plan (v2).md`. Shipped GBrain has the same list in `test/declared-lineage-visibility.test.ts`.
#[test]
fn a_link_is_the_page_it_names() {
    let b = brain("made-from-links");
    let origin = b.put("memos/discount-plan-v2", json!({}));
    let save = |all: &[Value], folder: &str| -> Vec<u64> { all.iter().enumerate().map(|(n, v)| b.put(&format!("digests/{folder}-{n}"), from(v))).collect() };
    let links = save(
        &[
            json!(["[[memos/discount-plan-v2]]"]),
            json!("[[memos/discount-plan-v2]]"),
            json!([["memos/discount-plan-v2"]]),
            json!([[["memos/discount-plan-v2|The plan"]], "other"]),
            json!(["[[memos/discount-plan-v2|The plan]]"]),
            json!(["[[memos/discount-plan-v2\\|The plan]]"]),
            json!(["[[memos/discount-plan-v2#Part two]]"]),
            json!(["[[memos/Discount Plan (v2).md]]"]),
            json!(["[[s:memos/discount-plan-v2]]"]),
            json!(["[The plan](memos/discount-plan-v2.md)"]),
            json!("[The plan](../memos/discount-plan-v2.md)"),
            json!(["[The plan](/memos/discount-plan-v2)"]),
            json!(["[The [old] plan](<../memos/Discount Plan (v2).md> 'plan')"]),
            json!(["[The plan](../memos/Discount%20Plan%20(v2).md#part)"]),
            json!(["other", "[The plan](../memos/discount-plan-v2.md \"plan\")"]),
        ],
        "links",
    );
    let others = save(
        &[
            json!(["[[elsewhere:memos/discount-plan-v2]]"]),
            json!(["[The plan](https://example.com/memos/discount-plan-v2)"]),
            json!(["see [[memos/discount-plan-v2]] and more"]),
            json!(["[The plan](discount-plan-v2.md)", "[[other]]"]),
            json!(["[[]]", "[[#part]]", "[x]()", 5, null, {"slug": "[[memos/discount-plan-v2]]"}]),
        ],
        "others",
    );
    let near = b.put("memos/near", from(&json!("[The plan](Discount%20Plan%20(v2).md)")));
    let is = |open: bool| vec![open; links.len()];
    let check = |b: &Brain, open: bool| {
        assert_eq!(b.bob_reads(&links), is(open));
        assert_eq!(b.bob_reads(&[near]), [open]);
        assert!(b.bob_reads(&others).into_iter().all(|r| r));
    };
    check(&b, true);
    b.mark("memos/discount-plan-v2");
    check(&b, false);
    b.open(origin);
    check(&b, true);
    b.mark("memos/discount-plan-v2");
    b.save(&Change::PurgePage { page: origin });
    check(&b, false);
}

/// Shipped GBrain has the same list in `test/declared-lineage-visibility.test.ts`. A page's file, its name, the folder of the summary and the link.
#[test]
fn a_link_is_its_page_however_it_is_written() {
    let b = brain("made-from-written-links");
    let all = [
        ("riunioni/perche-no", "digests", json!(["[x](../riunioni/Perch%C3%A9%20no.md)"])),
        ("会議/計画案", "digests", json!(["[x](../%E4%BC%9A%E8%AD%B0/%E8%A8%88%e7%94%bb%E3%83%BB%E6%A1%88.md)"])),
        ("memos/doras-plan", "digests", json!(["[x](<../memos/Dora%E2%80%99s plan.md>)"])),
        ("memos/100-sure", "digests", json!(["[x](../memos/100%%20sure%20%F0%9F%9A%80.md)"])),
        ("memos/cafe9-00-a2", "digests", json!(["[x](../memos/caf%E9%20%00%20a%2.md)"])),
        ("memos/part-2", "digests", json!(["[x](../memos/Part%20%232.md#part)"])),
        ("meetings/call", "digests", json!(["[Other](../notes/other.md) [The call](../meetings/call.md)"])),
        ("meetings/call-2", "digests", json!("[[notes/other]] [Other](<../notes/other.md> \"o\") [The call](<../meetings/call-2.md> 'c')")),
        ("2026-11-03", "digests", json!([["2026-11-03T00:00:00.000Z"]])),
        ("2026-11-04", "digests", json!("2026-11-04T00:00:00.000Z")),
        ("2026", "digests", json!([[2026]])),
        ("2027", "digests", json!(2027)),
        ("2028", "digests", json!([2028])),
        ("q3-2029", "digests", json!([["Q3", 2029]])),
        ("2030-2031", "digests", json!([[2030, 2031]])),
        ("2026-11-07-notes", "digests", json!([["2026-11-07T00:00:00.000Z", "Notes"]])),
        ("meetings/perche-si/citta", "meetings", json!(["[x](Perch%C3%A9%20s%C3%AC/Citt%C3%A0.md)"])),
        ("meetings/calls/monday", "meetings", json!(["[Monday](calls/monday.md)"])),
        ("meetings/calls/tuesday", "digests", json!(["[Tuesday](meetings/calls/tuesday.md)"])),
        ("memos/q3-plan", "digests", json!(["[[Memos/Q3\u{a0}plan]]"])),
        ("memos/store-at-21-a", "digests", json!(["[[memos/Store at 21 ℃ ～［a］]]"])),
    ];
    let made: Vec<(u64, u64)> = (all.iter().enumerate()).map(|(n, (slug, folder, v))| (b.put(slug, json!({})), b.put(&format!("{folder}/written-{n}"), from(v)))).collect();
    let other = b.put("digests/other", from(&json!(["[x](/calls/monday.md)", "[x](calls/monday.md)", 2029, "20261103T00:00:00.000Z"])));
    let open = |b: &Brain| -> Vec<&str> { all.iter().zip(&made).filter(|(_, m)| b.bob_reads(&[m.1]) == [true]).map(|(a, _)| a.0).collect() };
    assert_eq!(open(&b).len(), all.len());
    for (slug, ..) in &all {
        b.mark(slug);
    }
    assert_eq!(open(&b), [""; 0]);
    for (page, _) in &made {
        b.save(&Change::PurgePage { page: *page });
    }
    assert_eq!(open(&b), [""; 0]);
    assert_eq!(b.bob_reads(&[other]), [true]);
}

/// An earlier version kept no note of an origin that is written as a link. The first start with this one makes them.
#[test]
fn a_brain_from_an_earlier_version_knows_its_links_too() {
    const COUNTERS: redb::TableDefinition<&str, u64> = redb::TableDefinition::new("counters");
    const LOOKUP: redb::TableDefinition<&[u8], u64> = redb::TableDefinition::new("lookup");
    const NAMED_ORIGIN: u8 = 18;
    let b = brain("links-of-an-earlier-version");
    b.put("memos/plan", json!({}));
    let made = [b.put("digest-1", from(&json!(["[[memos/plan|The plan]]"]))), b.put("digest-2", from(&json!(["memos/plan"])))];
    let Brain { e, dir } = b;
    drop(e);
    let db = redb::Database::open(dir.at("brain").join("records.redb")).unwrap();
    let tx = db.begin_write().unwrap();
    let mut went = 0;
    (tx.open_table(LOOKUP).unwrap()).retain(|key, _| { let stays = key[0] != NAMED_ORIGIN; went += usize::from(!stays); stays }).unwrap();
    assert_eq!(went, 3);
    tx.open_table(COUNTERS).unwrap().insert("format", 13).unwrap();
    tx.commit().unwrap();
    drop(db);
    let b = Brain { e: open(&dir.at("brain")), dir };
    assert_eq!(b.bob_reads(&made), [true, true]);
    b.mark("memos/plan");
    assert_eq!(b.bob_reads(&made), [false, false]);
}

#[test]
fn a_page_saved_without_a_mark_is_closed_by_its_origin() {
    let b = brain("saved-unmarked");
    b.put("call", json!({ "visibility": "private" }));
    let digest = b.put("digest", from(&json!(["call"])));
    let atom = b.save_page(&of_kind("atom", "atom", json!({ "source_slug": "call", "visibility": "world" })));
    let event = b.save_page(&of_kind("event", "event", event_of("later")));
    assert_eq!(b.bob_reads(&[digest, atom, event]), [false; 3]);
    b.put("later", json!({}));
    assert_eq!(b.bob_reads(&[digest, atom, event]), [false, false, true]);
    // It says nothing of it any more.
    b.save(&put_text("digest", json!({}), "written anew"));
    b.save(&set("atom", "source_slug", "later".into()));
    assert_eq!(b.bob_reads(&[digest, atom, event]), [true; 3]);
}

/// Its text isn't the new page's, whatever that one says and whoever saved it.
#[test]
fn everything_it_was_made_from_is_named_whether_it_closes_it_or_not() {
    let b = brain("made-from-lineage");
    let [one, two] = ["one", "two"].map(|slug| b.save_page(&put(slug, json!({ "visibility": "private" }))));
    let digest = b.save_page(&put("digest", from(&json!(["one", "two"]))));
    let note = b.save_page(&put("note", from(&"one".into())));
    let event = b.save_page(&of_kind("event", "event", event_of("note")));
    let atom = b.save_page(&of_kind("atom", "atom", json!({ "source_slug": "two", "derived_from": "note", "visibility": "private" })));
    let concept = b.save_page(&concept_from("atom"));
    let nowhere = b.save_page(&of_kind("event", "nowhere", event_of("never-there")));
    let all = || {
        let now = b.now();
        [digest, event, concept, nowhere].map(|p| now.unchecked().lineage(p).unwrap())
    };
    let is = [vec![one, two, digest], vec![one, note, event], vec![one, two, note, atom, concept], vec![nowhere]].map(BTreeSet::from_iter);
    assert_eq!(all(), is);
    b.open(one);
    assert_eq!(all(), is);
    b.save(&Change::DeletePage { source: "s".into(), slug: "one".into(), at: "2026-03-01T00:00:00Z".into() });
    assert_eq!(all(), is);
}
#[test]
fn a_new_page_with_the_name_of_a_deleted_private_one_opens_nothing() {
    let b = brain("name-again");
    b.put("call", json!({ "visibility": "private" }));
    let digest = b.put("digest", from(&json!("call")));
    b.save(&delete("call"));
    b.save(&of_kind("atom", "atom", json!({ "visibility": "private" })));
    let concept = b.save_page(&concept_from("atom"));
    b.save(&delete("atom"));
    for slug in ["call", "atom"] {
        let new = b.save_page(&put_text(slug, json!({ "visibility": "world" }), "something else"));
        assert_eq!(b.bob_reads(&[new, digest, concept]), [true, false, false]);
    }
    let b = b.again();
    assert_eq!(b.bob_reads(&[digest, concept]), [false; 2]);
}

#[test]
fn an_event_that_does_not_say_where_it_was_read_is_for_its_owner() {
    let b = brain("lost-event");
    for (i, event) in [json!({ "what": "a call" }), json!({ "depth": null }), json!({ "depth": 7 }), Value::Null].into_iter().enumerate() {
        let event = b.save_page(&of_kind("event", &format!("event-{i}"), json!({ "captured_via": "life-chronicle:gbrain", "event": event, "visibility": "world" })));
        assert_eq!(b.bob_reads(&[event]), [false]);
    }
}

/// What it said while it was for its owner stays that.
#[test]
fn an_atom_that_is_opened_does_not_show_what_it_said_before() {
    let b = brain("older-atom");
    b.save(&of_kind("atom", "atom", json!({})));
    let mut open = put_text("atom", json!({ "visibility": "world" }), "for everybody");
    if let Change::PutPage { page, .. } = &mut open {
        page.kind = "atom".into();
    }
    let atom = b.save_page(&open);
    let versions = |who: &str| b.now().read_versions(&gbrain_records::access::Caller::member(who), atom).unwrap().len();
    assert_eq!((b.bob_reads(&[atom]), versions("alice"), versions("bob")), (vec![true], 1, 0));
}

/// Nobody said who may read these, and GBrain wrote them from other pages.
#[test]
fn atoms_questions_and_made_concepts_are_for_their_owner_until_they_say_otherwise() {
    let b = brain("unsaid");
    b.put("call", json!({}));
    let atom = b.save_page(&of_kind("atom", "atom", json!({ "source_slug": "call" })));
    let question = b.save_page(&of_kind("question", "question", json!({})));
    let concept = b.save_page(&of_kind("concept", "concept", json!({ "synthesized_by": "gbrain" })));
    let written = b.save_page(&of_kind("concept", "written", json!({})));
    let event = b.save_page(&of_kind("event", "event", event_of("atom")));
    let all = [atom, question, concept, event, written];
    assert_eq!(b.bob_reads(&all), [false, false, false, false, true]);
    for slug in ["atom", "question", "concept"] {
        b.save(&set(slug, "visibility", "world".into()));
    }
    let b = b.again();
    assert_eq!(b.bob_reads(&all), [true; 5]);
    assert!(all.iter().all(|p| !b.is_marked(*p)));
}

#[test]
fn what_is_on_a_closed_page_is_closed_too() {
    let b = brain("closed-rows");
    b.put("call", json!({}));
    let person = b.put("person", json!({}));
    let mut c = put("digest", from(&json!("call")));
    if let Change::PutPage { links, .. } = &mut c {
        links.push(("person".into(), Link::default()));
    }
    let digest = b.save_page(&c);
    let fact = b.save(&Change::PutFact {
        fact: Fact { source: "s".into(), text: "she sails".into(), visibility: "world".into(), ..Fact::default() },
        page: Some("digest".into()),
        about: Some("person".into()),
    })["fact"].as_u64().unwrap();
    let hears = |b: &Brain| {
        let (v, bob) = (b.now(), gbrain_records::access::Caller::member("bob"));
        let to = v.read_links(&bob, person, gbrain_records::store::Way::To, &[], 9).unwrap().items.len();
        [v.read_fact(&bob, fact).unwrap().is_some(), to == 1, !v.read_facts(&bob, person, 9).unwrap().items.is_empty(), !v.read_chunks(&bob, digest).unwrap().is_empty()]
    };
    assert_eq!(hears(&b), [true; 4]);
    let before = b.now();
    b.mark("call");
    assert_eq!(hears(&b), [false; 4]);
    // Whoever still looks at what was there before gets it as it's closed now.
    assert!(before.read_page(&gbrain_records::access::Caller::member("bob"), digest).unwrap().is_none());
    drop(before);
    // A fact that takes its place on an open page stays as closed.
    let next = b.save(&Change::ReplaceFact {
        fact: Fact { source: "s".into(), text: "she rows".into(), visibility: "world".into(), ..Fact::default() },
        page: Some("person".into()),
        about: Some("person".into()),
        replaces: vec![fact],
        at: AT.into(),
    })["fact"].as_u64().unwrap();
    assert!(b.now().read_fact(&gbrain_records::access::Caller::member("bob"), next).unwrap().is_none());
}

#[test]
fn it_stays_closed_once_its_origin_is_purged_until_its_owner_opens_it() {
    let b = brain("purged-origin");
    let origin = b.put("call", json!({ "visibility": "private" }));
    let other = b.put("open-call", json!({}));
    let made = b.put("digest", from(&json!(["call", "open-call"])));
    let open = b.put("open-digest", from(&json!("open-call")));
    b.save(&delete("call"));
    b.save(&Change::PurgePage { page: origin });
    b.save(&Change::PurgePage { page: other });
    assert_eq!((b.bob_reads(&[made, open]), b.is_marked(made), b.is_marked(open)), (vec![false, true], true, false));
    b.open(made);
    let b = b.again();
    assert_eq!(b.bob_reads(&[made, open]), [true; 2]);
}

/// A plain model says who reads what after each of many changes, and after a restart.
#[test]
fn many_changes_leave_it_as_a_plain_model_says() {
    #[derive(Clone, Default)]
    struct Model {
        slug: String,
        from: BTreeSet<u64>,
        marked: bool,
        deleted: bool,
        purged: bool,
    }
    for seed in 0..12 {
        let mut dice = Random::new(seed);
        let mut b = brain(&format!("made-from-{seed}"));
        let mut all: BTreeMap<u64, Model> = BTreeMap::new();
        for step in 0..160 {
            let numbers: Vec<u64> = all.keys().copied().collect();
            let what = dice.below(12);
            if numbers.is_empty() || what < 3 {
                let slug = format!("page-{step}");
                let origins: BTreeSet<u64> = (0..dice.below(3)).filter(|_| !numbers.is_empty()).map(|_| *dice.pick(&numbers)).filter(|n| !all[n].purged).collect();
                let marked = dice.one_in(4);
                let mut fields = from(&origins.iter().map(|n| all[n].slug.clone()).collect::<Vec<_>>().into());
                if marked {
                    fields["visibility"] = "private".into();
                }
                let n = b.put(&slug, fields);
                all.insert(n, Model { slug, from: origins, marked, ..Model::default() });
                continue;
            }
            let n = *dice.pick(&numbers);
            let it = all[&n].clone();
            if it.purged {
                continue;
            }
            match what {
                3 | 4 if !it.deleted => {
                    b.mark(&it.slug);
                    all.get_mut(&n).unwrap().marked = true;
                }
                5..=7 => {
                    b.open(n);
                    all.get_mut(&n).unwrap().marked = false;
                }
                8 if !it.deleted => {
                    let to = format!("moved-{step}");
                    b.save(&rename(&it.slug, &to));
                    all.get_mut(&n).unwrap().slug = to;
                }
                9 if !it.deleted => {
                    b.save(&delete(&it.slug));
                    all.get_mut(&n).unwrap().deleted = true;
                }
                9 => {
                    b.save(&Change::RestorePage { page: n });
                    all.get_mut(&n).unwrap().deleted = false;
                }
                10 if dice.one_in(2) => {
                    b.save(&Change::PurgePage { page: n });
                    all.get_mut(&n).unwrap().purged = true;
                    for m in all.values_mut() {
                        if m.from.remove(&n) {
                            m.marked |= it.marked;
                        }
                    }
                }
                11 if dice.one_in(3) => b = b.again(),
                _ => {}
            }
            for (n, m) in all.iter().filter(|(_, m)| !m.deleted && !m.purged) {
                let closed = m.marked || m.from.iter().any(|o| all[o].marked);
                assert_eq!((sees(&b.e, "alice", *n), sees(&b.e, "bob", *n)), (true, !closed), "seed {seed} step {step}: {}", m.slug);
                assert_eq!(b.is_marked(*n), m.marked, "seed {seed} step {step}: the mark of {}", m.slug);
            }
        }
    }
}
