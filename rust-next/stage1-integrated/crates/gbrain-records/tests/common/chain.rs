//! Three pages made one from the other, and what can be done to them.
#![allow(dead_code)]

use gbrain_records::access::Caller;
use gbrain_records::engine::Engine;
use gbrain_records::rows::*;
use gbrain_records::store::{Error, Store};
use serde_json::{Value, json};
use std::path::Path;

pub fn open(d: &Path) -> Engine {
    Engine::with(
        d,
        Store::open(d, 32 << 20).unwrap(),
        gbrain_wal::WalConfig {
            segment_bytes: 4 << 20,
            ..Default::default()
        },
    )
    .unwrap()
}
fn with(front: Value, more: Value) -> Value {
    let mut f = front;
    f.as_object_mut()
        .unwrap()
        .extend(more.as_object().unwrap().clone());
    f
}

/// How the second page was made from the first, and the third from the second.
pub const CHAINS: [&str; 4] = [
    "atom, concept",
    "note, note",
    "event, note",
    "concept, concept",
];
/// What closes the first page.
pub const FIRST: [&str; 5] = ["readers", "private", "rule", "private with readers", "open"];

#[derive(Clone)]
pub struct Chain {
    pub made: &'static str,
    pub first: usize,
    pub at: String,
}
impl Chain {
    pub fn slug(&self, n: usize) -> String {
        format!(
            "{}/{}/{}/{n}",
            if n == 0 && FIRST[self.first] == "rule" {
                "kept"
            } else {
                "in"
            },
            self.first,
            self.at
        )
    }
    pub fn save(&self, n: usize) -> Change {
        let how = if n == 0 {
            "first"
        } else {
            self.made.split(", ").nth(n - 1).unwrap()
        };
        let from = if n == 0 {
            String::new()
        } else {
            self.slug(n - 1)
        };
        // The second page also names a reader the first one may exclude.
        let own = if n == 1 && self.first.is_multiple_of(2) {
            json!({ "visibility": "world", "readable_by": ["alice", "bob"] })
        } else {
            json!({ "visibility": "world" })
        };
        let (kind, front) = match how {
            "first" => (
                "note",
                match FIRST[self.first] {
                    "readers" => {
                        json!({ "visibility": "world", "readable_by": ["alice", "carol"] })
                    }
                    "private" => json!({ "visibility": "private" }),
                    "private with readers" => {
                        json!({ "visibility": "private", "readable_by": ["alice"] })
                    }
                    _ => json!({}),
                },
            ),
            "atom" => ("atom", with(own, json!({ "source_slug": from }))),
            "note" => (
                "note",
                with(own, json!({ "derived_from": [format!("{from}.md")] })),
            ),
            "event" => (
                "event",
                with(
                    own,
                    json!({ "captured_via": "life-chronicle:meeting", "event": { "depth": from } }),
                ),
            ),
            _ => ("concept", with(own, json!({ "synthesized_by": "cycle" }))),
        };
        let links = if how == "concept" {
            vec![(
                from,
                Link {
                    kind: "synthesized_from".into(),
                    source: "concept-provenance".into(),
                    ..Link::default()
                },
            )]
        } else {
            vec![]
        };
        let text = format!("{} {} {n}", self.first, self.at);
        Change::PutPage {
            page: Page {
                source: "s".into(),
                slug: self.slug(n),
                kind: kind.into(),
                frontmatter: front,
                content_hash: text.clone(),
                ..Page::default()
            },
            body: Body {
                truth: text,
                timeline: String::new(),
            },
            chunks: vec![],
            links,
            entries: vec![],
            expected_revision: None,
            at: "t".into(),
        }
    }
}

pub fn callers() -> Vec<(&'static str, Caller)> {
    let member = |id: &str| Caller::member(id);
    let mut all: Vec<_> = ["alice", "bob", "carol", "owner"]
        .into_iter()
        .map(|w| (w, member(w)))
        .collect();
    all.push(("nobody", Caller::default()));
    all.push((
        "alice writing",
        Caller {
            writing: true,
            ..member("alice")
        },
    ));
    all.push((
        "bob with private sources",
        Caller {
            private_sources: ["s".to_owned()].into(),
            ..member("bob")
        },
    ));
    all
}
pub fn settings(n: usize) -> Change {
    Change::PutSettings(Settings {
        owner: "owner".into(),
        private_pages_open: n & 1 > 0,
        members_read_lineage: n & 2 > 0,
        owner_reads_restricted: n & 2 > 0,
        ..Settings::default()
    })
}

/// For each setting and caller, which of these pages it reads: one bit for each.
pub fn readers(e: &Engine, chains: &[Chain]) -> Vec<[Option<u32>; 3]> {
    let mut out = vec![[None; 3]; chains.len()];
    for s in 0..4 {
        e.commit(&settings(s), None).unwrap();
        let v = e.store.snapshot().unwrap();
        for (c, (_, caller)) in callers().iter().enumerate() {
            let set = e.store.newest().readable(caller).unwrap();
            for (i, chain) in chains.iter().enumerate() {
                for (n, seen) in out[i].iter_mut().enumerate() {
                    let Some(p) = v.unchecked().page_at("s", &chain.slug(n)).unwrap() else {
                        continue;
                    };
                    let may = set.contains(p as u32);
                    if (i + n) % 16 == 0 {
                        assert_eq!(
                            v.read_page(caller, p).unwrap().is_some(),
                            may,
                            "search and a direct read differ"
                        );
                    }
                    *seen.get_or_insert(0) |= u32::from(may) << (s * callers().len() + c);
                }
            }
        }
    }
    out
}
pub fn names(bits: u32) -> Vec<String> {
    let c = callers();
    (0..4 * c.len())
        .filter(|b| bits & 1 << b > 0)
        .map(|b| format!("{} under settings {}", c[b % c.len()].0, b / c.len()))
        .collect()
}

pub const STEPS: [&str; 4] = ["purge", "delete", "restore", "save again"];
/// The three pages as they are first saved: the numbers each name has had, and which are live.
pub type Pages = [Vec<(u64, bool)>; 3];
pub fn start(e: &Engine, chain: &Chain) -> Pages {
    [0, 1, 2].map(|n| {
        vec![(
            e.commit(&chain.save(n), None).unwrap()["page"]
                .as_u64()
                .unwrap(),
            true,
        )]
    })
}
/// Takes a chain through its steps. A save that is refused, as that of purged text is, changes nothing and counts as one of them. `None` if a step
/// has nothing to do, as when a page that isn't deleted is restored.
pub fn run(
    e: &Engine,
    chain: &Chain,
    steps: &[usize],
    asked: impl Fn(Change) -> Change,
) -> Option<()> {
    let mut pages = start(e, chain);
    go(e, chain, &mut pages, steps, asked)
}
pub fn go(
    e: &Engine,
    chain: &Chain,
    pages: &mut Pages,
    steps: &[usize],
    asked: impl Fn(Change) -> Change,
) -> Option<()> {
    for step in steps {
        let (n, had) = (step % 3, &mut pages[step % 3]);
        let live = had.iter().position(|p| p.1);
        match STEPS[step / 3] {
            "purge" => {
                let at = live.or(had.len().checked_sub(1))?;
                e.commit(
                    &Change::PurgePage {
                        page: had.remove(at).0,
                    },
                    None,
                )
                .unwrap();
            }
            "delete" => {
                had[live?].1 = false;
                e.commit(
                    &Change::DeletePage {
                        source: "s".into(),
                        slug: chain.slug(n),
                        at: "t".into(),
                    },
                    None,
                )
                .unwrap();
            }
            "restore" => {
                if live.is_some() {
                    return None;
                }
                let last = had.last_mut()?;
                last.1 = true;
                e.commit(&Change::RestorePage { page: last.0 }, None)
                    .unwrap();
            }
            _ => match e.commit(&asked(chain.save(n)), None) {
                Ok(a) => {
                    if live.is_none() {
                        had.push((a["page"].as_u64().unwrap(), true));
                    }
                }
                Err(Error::Refused(_)) => {}
                Err(e) => panic!("{e:?}"),
            },
        }
    }
    Some(())
}
/// Every order of so many steps, for a chain made in this way.
pub fn each_order(depth: usize, mut visit: impl FnMut(&[usize])) {
    for n in 0..12_usize.pow(depth as u32) {
        visit(
            &(0..depth)
                .rev()
                .map(|i| n / 12_usize.pow(i as u32) % 12)
                .collect::<Vec<_>>(),
        );
    }
}
pub fn tell(steps: &[usize]) -> String {
    steps
        .iter()
        .map(|s| format!("{} {}", STEPS[s / 3], ["first", "second", "third"][s % 3]))
        .collect::<Vec<_>>()
        .join(", ")
}
/// A brain with everybody in it.
pub fn brain(d: &Path) -> Engine {
    let _ = std::fs::remove_dir_all(d);
    let e = open(d);
    for id in ["alice", "bob", "carol", "owner"] {
        e.commit(
            &Change::PutMember(Member {
                id: id.into(),
                labelled_only: id == "carol",
                ..Member::default()
            }),
            None,
        )
        .unwrap();
    }
    e.commit(
        &Change::PutRule(Rule {
            id: "r".into(),
            source: "s".into(),
            prefix: "kept/".into(),
            readable_by: vec!["alice".into(), "carol".into()],
            raw_only: false,
        }),
        None,
    )
    .unwrap();
    e
}
