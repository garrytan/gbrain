//! What a purge takes away is what it takes away in shipped `GBrain`, no less and no more, also once every deleted page is restored. `tests/record-purges.ts` recorded it from `GBrain`'s own purge.
//! `PURGES=<file>` for another recording.

use common::*;
use gbrain_records::access::Caller;
use gbrain_records::engine::Engine;
use gbrain_records::rows::*;
use gbrain_records::store::Way;
use serde::Deserialize;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

mod common;

#[derive(Deserialize)]
struct Cases {
    brains: Vec<Case>,
}
#[derive(Deserialize)]
struct Case {
    said: Vec<Value>,
    deletes: Vec<u64>,
    before: Left,
    purges: Vec<Purge>,
    restored: Left,
}
#[derive(Deserialize)]
struct Purge {
    page: u64,
    left: Left,
}
/// Numbers of pages, and keys of the rest.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
struct Left {
    live: BTreeSet<u64>,
    deleted: BTreeSet<u64>,
    /// There, and nobody can read them.
    held_back: BTreeSet<u64>,
    facts: BTreeSet<u64>,
    takes: BTreeSet<u64>,
    entries: BTreeSet<u64>,
    links: BTreeSet<u64>,
}

fn slug(n: u64) -> String {
    format!("p{n}")
}
fn origins(all: &Value) -> Vec<Origin> {
    numbers(all).into_iter().map(|n| origin(&slug(n))).collect()
}
/// What a fact was made from, and the page it only says it was read from.
fn origins_of_fact(op: &Value) -> Vec<Origin> {
    let read = op["read"].as_u64().map(|n| Origin {
        // Kept on no page, it goes with the one it was extracted from.
        stays: !(op["held"].is_null() && op["how"] == "context"),
        ..origin(&slug(n))
    });
    origins(&op["taken"]).into_iter().chain(read).collect()
}

struct SaidOn {
    slug: String,
    put: Change,
    takes: Vec<Take>,
}
/// The pages by number, and the facts by key.
fn build(b: &Brain, said: &[Value]) -> (Vec<u64>, BTreeMap<u64, u64>) {
    let (mut pages, mut facts) = (Vec::new(), BTreeMap::new());
    let mut said_on = BTreeMap::new();
    for op in said {
        let name = |k: &str| op[k].as_u64().map(slug);
        let words = || op["words"].as_str().unwrap().to_owned();
        let key = op["key"].as_u64().unwrap_or(0).to_string();
        let page = |k: &str| pages[usize::try_from(op[k].as_u64().unwrap()).unwrap()];
        match op["op"].as_str().unwrap() {
            "page" => {
                let mut c = put(op["slug"].as_str().unwrap(), op["frontmatter"].clone());
                if let Change::PutPage { page, .. } = &mut c {
                    page.kind = op["type"].as_str().unwrap().into();
                    page.taken_from = origins(&op["taken"]);
                }
                let page = b.go(c.clone());
                pages.push(page);
                let slug = op["slug"].as_str().unwrap().into();
                let takes = Vec::new();
                said_on.insert(
                    page,
                    SaidOn {
                        slug,
                        put: c,
                        takes,
                    },
                );
            }
            "fact" => {
                let f = b.go(Change::PutFact {
                    fact: Fact {
                        source: "s".into(),
                        text: words(),
                        visibility: "world".into(),
                        taken_from: origins_of_fact(op),
                        ..Fact::default()
                    },
                    page: name("held"),
                    about: name("about"),
                });
                facts.insert(op["key"].as_u64().unwrap(), f);
            }
            // Said on a page: the page is saved again with all that was said on it so far.
            "take" => {
                let of = said_on.get_mut(&page("page")).unwrap();
                of.takes.push(Take {
                    claim: words(),
                    kind: key,
                    holder: "world".into(),
                    active: true,
                    taken_from: origins(&op["taken"]),
                    ..Take::default()
                });
                b.go(Change::PutTakes {
                    source: "s".into(),
                    slug: of.slug.clone(),
                    takes: of.takes.clone(),
                });
            }
            "entry" => {
                let of = said_on.get_mut(&page("page")).unwrap();
                if let Change::PutPage { entries, .. } = &mut of.put {
                    entries.push(TimelineEntry {
                        summary: words(),
                        source: key,
                        event: name("event").unwrap_or_default(),
                        taken_from: origins(&op["taken"]),
                        ..TimelineEntry::default()
                    });
                }
                b.go(of.put.clone());
            }
            _ => {
                let of = said_on.get_mut(&page("from")).unwrap();
                if let Change::PutPage { links, .. } = &mut of.put {
                    let link = Link {
                        kind: key,
                        context: words(),
                        stated_on: name("stated").unwrap_or_default(),
                        ..Link::default()
                    };
                    links.push((name("to").unwrap(), link));
                }
                b.go(of.put.clone());
            }
        }
    }
    (pages, facts)
}

fn left(e: &Engine, pages: &[u64], facts: &BTreeMap<u64, u64>) -> Left {
    let (v, me, mut out) = (
        e.store.snapshot().unwrap(),
        Caller::local(),
        Left::default(),
    );
    let key = |s: &str| s.parse::<u64>().unwrap();
    for (n, p) in (0..).zip(pages) {
        match v.unchecked().get::<Page>(*p, 0).unwrap() {
            Some(row) if row.deleted_at.is_some() => out.deleted.insert(n),
            Some(_) => out.live.insert(n),
            None => continue,
        };
        let takes = v.read_takes(&me, *p).unwrap();
        out.takes.extend(takes.iter().map(|t| key(&t.kind)));
        let entries = v.read_entries(&me, *p).unwrap();
        out.entries.extend(entries.iter().map(|e| key(&e.source)));
        let links = v.read_links(&me, *p, Way::From, &[], 99).unwrap().items;
        out.links.extend(links.iter().map(|l| key(&l.1.kind)));
    }
    let reads = |f: &u64| v.read_fact(&me, *f).unwrap().is_some();
    out.facts = facts.iter().filter(|f| reads(f.1)).map(|f| *f.0).collect();
    out
}

#[test]
fn a_purge_takes_away_what_it_does_in_shipped_gbrain() {
    let file = std::env::var("PURGES").unwrap_or_else(|_| {
        concat!(env!("CARGO_MANIFEST_DIR"), "/tests/data/purge-cases.json").into()
    });
    let cases: Cases = serde_json::from_slice(&std::fs::read(file).unwrap()).unwrap();
    let mut n = BTreeMap::<&str, usize>::new();
    let mut add = |what, k| *n.entry(what).or_default() += k;
    for (i, case) in cases.brains.iter().enumerate() {
        let b = Brain::new(&format!("purges-{i}"));
        let (pages, facts) = build(&b, &case.said);
        // A link that another page states. It goes with that page here, which is the one difference.
        let stated: BTreeMap<u64, u64> = (case.said.iter())
            .filter_map(|op| Some((op["key"].as_u64()?, op["stated"].as_u64()?)))
            .collect();
        let mut purged = BTreeSet::new();
        let number = |n: &u64| pages[usize::try_from(*n).unwrap()];
        case.deletes.iter().for_each(|d| {
            b.go(delete(&slug(*d)));
        });
        // Pages, deleted before or not, that nothing brings back.
        let for_good = || -> BTreeSet<u64> {
            let v = b.now();
            let is = |p: &u64| v.unchecked().get::<Page>(*p, 0).unwrap();
            let all = (0..).zip(&pages);
            all.filter(|(_, p)| is(p).is_some_and(|p| p.words_purged))
                .map(|(n, _)| n)
                .collect()
        };
        let mut before = left(&b.e, &pages, &facts);
        assert_eq!(before, case.before, "brain {i}, before");
        for p in &case.purges {
            let were = for_good();
            let told = numbers(&b.save(&purge(number(&p.page)))["deleted"]);
            purged.insert(p.page);
            let now = left(&b.e, &pages, &facts);
            let mut theirs = p.left.clone();
            let had = theirs.links.len();
            (theirs.links).retain(|l| !stated.get(l).is_some_and(|s| purged.contains(s)));
            add("links stated on it", had - theirs.links.len());
            assert_eq!(now, theirs, "brain {i}, page {} purged", p.page);
            let new: BTreeSet<u64> = now.deleted.difference(&before.deleted).copied().collect();
            let are = for_good();
            assert!(are.is_superset(&new), "brain {i}: deleted for good");
            let mut told: Vec<u64> = told
                .iter()
                .map(|t| pages.iter().position(|p| p == t).unwrap() as u64)
                .collect();
            told.sort_unstable();
            assert_eq!(
                told,
                are.difference(&were).copied().collect::<Vec<_>>(),
                "brain {i}: the answer names them"
            );
            add("pages deleted", new.len());
            add("deleted before", told.len() - new.len());
            add("facts gone", before.facts.len() - now.facts.len());
            add("takes gone", before.takes.len() - now.takes.len());
            add("entries gone", before.entries.len() - now.entries.len());
            add("links gone", before.links.len() - now.links.len());
            add(
                "still there",
                now.live.len()
                    + now.facts.len()
                    + now.takes.len()
                    + now.entries.len()
                    + now.links.len(),
            );
            before = now;
        }
        // Everything that can be restored is.
        for d in &before.deleted {
            if b.e.commit(&restore(number(d)), None).is_err() {
                add("not restored", 1);
            }
        }
        let now = left(&b.e, &pages, &facts);
        let mut theirs = case.restored.clone();
        (theirs.links).retain(|l| !stated.get(l).is_some_and(|s| purged.contains(s)));
        // What they restore and hold back stays deleted here.
        for p in std::mem::take(&mut theirs.held_back) {
            theirs.live.remove(&p);
            theirs.deleted.insert(p);
        }
        assert_eq!(now, theirs, "brain {i}, restored");
        add("restored", before.deleted.len() - now.deleted.len());
    }
    println!("{n:?}");
    let some = [
        "pages deleted",
        "facts gone",
        "takes gone",
        "entries gone",
        "restored",
        "not restored",
    ];
    assert!(some.iter().all(|k| n[k] > 5), "control");
}
