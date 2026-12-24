//! Random changes of every kind: a refused one changes nothing, a killed brain is as it was, and a restored one is what the backup held without what was
//! purged since.

use common::*;
use gbrain_records::access::Caller;
use gbrain_records::backup::restore as restore_backup;
use gbrain_records::engine::Engine;
use gbrain_records::rows::*;
use gbrain_records::store::{Error, Way};
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::Duration;

mod common;

const WHO: [&str; 3] = ["alice", "bob", "owner"];

/// Everything there is, and who reads it.
type Reads = BTreeSet<String>;
fn reads(e: &Engine) -> Reads {
    let v = e.store.snapshot().unwrap();
    let r = v.unchecked();
    let (mut out, mut pages, mut facts) = (Reads::new(), Vec::new(), Vec::new());
    let each_page = |p, _, row: Page| {
        out.insert(format!("page {p} {} {}", row.slug, row.words_purged));
        pages.push(p);
        Ok(true)
    };
    r.scan((0, 0), None, each_page).unwrap();
    let each_fact = |f, _, row: Fact| {
        out.insert(format!("fact {f} {} {}", row.page, row.about));
        facts.push(f);
        Ok(true)
    };
    r.scan((0, 0), None, each_fact).unwrap();
    let callers = WHO.map(Caller::member);
    for c in callers.iter().chain([&Caller::local()]) {
        let who = c.member.as_deref().unwrap_or("local");
        let list = e.store.newest().readable(c);
        for p in &pages {
            let there = v.read_page(c, *p).unwrap();
            assert_eq!(there.is_some(), list.contains(*p as u32), "{who} {p}");
            let mut add = |what: String| out.insert(format!("{who} reads {p}: {what}"));
            if let Some(row) = there {
                add(format!("{} {}", row.slug, row.title));
            }
            for (_, x) in v.read_versions(c, *p).unwrap() {
                add(x.truth);
            }
            for (_, x) in v.read_links(c, *p, Way::From, &[], 99).unwrap().items {
                add(format!("link to {} from {}", x.to, x.origin));
            }
            for x in v.read_entries(c, *p).unwrap() {
                add(x.summary);
            }
            for x in v.read_takes(c, *p).unwrap() {
                add(x.claim);
            }
            for (f, _) in v.read_facts(c, *p, 99).unwrap().items {
                add(format!("fact {f}"));
            }
        }
        for f in &facts {
            if v.read_fact(c, *f).unwrap().is_some() {
                out.insert(format!("{who} reads fact {f}"));
            }
        }
    }
    out
}

struct Walk {
    r: Random,
    step: usize,
}
impl Walk {
    fn name(&mut self) -> String {
        let dir = *self.r.pick(&["", "", "people/"]);
        format!("{dir}n{}", self.r.below(6))
    }
    fn maybe(&mut self) -> Option<String> {
        (!self.r.one_in(3)).then(|| self.name())
    }
    fn origins(&mut self) -> Vec<Origin> {
        self.maybe().iter().map(|s| origin(s)).collect()
    }
    fn mark(&mut self) -> Value {
        if self.r.one_in(5) {
            private()
        } else {
            json!({ "tag": self.r.below(3) })
        }
    }
    fn page(&mut self) -> Change {
        // Now and then the same text again.
        let text = format!("text {}", self.step - self.step % 3);
        let (slug, fields) = (self.name(), self.mark());
        let mut c = put_text(&slug, fields, &text);
        let (to, stated_on) = (self.name(), self.maybe());
        let (event, taken_from) = (self.maybe(), self.origins());
        let of_page = if self.r.one_in(2) {
            self.origins()
        } else {
            vec![]
        };
        if let Change::PutPage {
            page,
            links,
            entries,
            ..
        } = &mut c
        {
            page.taken_from = of_page;
            let link = Link {
                kind: "knows".into(),
                stated_on: stated_on.unwrap_or_default(),
                ..Link::default()
            };
            links.push((to, link));
            entries.push(TimelineEntry {
                summary: format!("entry {}", self.r.below(3)),
                event: event.unwrap_or_default(),
                taken_from,
                ..TimelineEntry::default()
            });
        }
        c
    }
    fn fact(&mut self) -> Fact {
        Fact {
            source: "s".into(),
            text: format!("fact {}", self.r.below(9)),
            visibility: (*self.r.pick(&["world", "world", "private"])).into(),
            taken_from: {
                let mut from = self.origins();
                let stays = self.r.one_in(3);
                from.iter_mut().for_each(|o| o.stays = stays);
                from
            },
            ..Fact::default()
        }
    }
    fn change(&mut self) -> Change {
        self.step += 1;
        let number = 1 + self.r.below(40) as u64;
        match self.r.below(26) {
            0..=6 => self.page(),
            7..=9 => Change::PutFact {
                fact: self.fact(),
                page: self.maybe(),
                about: self.maybe().map(|n| n.replace("people/", "")),
            },
            10 | 11 => Change::ReplaceFact {
                fact: self.fact(),
                page: self.maybe(),
                about: self.maybe(),
                // Now and then the same one twice.
                replaces: vec![number, number + self.r.below(3) as u64],
                at: AT.into(),
            },
            12 => Change::EndFact {
                fact: number,
                at: AT.into(),
            },
            13 => Change::PurgeFact {
                source: "s".into(),
                subject: (*self.r.pick(&["*", "n1", ""])).into(),
                text: format!("fact {}", self.r.below(9)),
            },
            14 | 15 => Change::PutTakes {
                source: "s".into(),
                slug: self.name(),
                takes: vec![Take {
                    claim: format!("take {}", self.r.below(3)),
                    active: true,
                    taken_from: self.origins(),
                    ..Take::default()
                }],
            },
            16 => set(
                &self.name(),
                "visibility",
                self.mark()["visibility"].clone(),
            ),
            17 | 18 => rename(&self.name(), &self.name()),
            19 => Change::AddAlias {
                source: "s".into(),
                slug: self.name(),
                alias: self.name(),
            },
            20 | 21 => delete(&self.name()),
            22 => restore(number),
            23 => lift(number),
            _ => purge(number),
        }
    }
}

fn answer(e: &Engine, c: &Change) -> Option<Value> {
    match e.commit(c, None) {
        Ok(v) => Some(v),
        Err(Error::Refused(_)) => None,
        Err(e) => panic!("{c:?}: {e}"),
    }
}

/// Every fact with these words.
fn saying(e: &Engine, words: &BTreeSet<String>) -> BTreeSet<u64> {
    let mut out = BTreeSet::new();
    let each = |id, _, f: Fact| {
        if words.contains(&f.text) {
            out.insert(id);
        }
        Ok(true)
    };
    let v = e.store.snapshot().unwrap();
    v.unchecked().scan((0, 0), None, each).unwrap();
    out
}

#[test]
fn a_killed_brain_is_as_it_was_and_a_restored_one_lacks_only_what_was_purged() {
    let env = |name: &str, d: u64| std::env::var(name).map_or(d, |v| v.parse().unwrap());
    let (mut refused, mut restored, mut purged) = (0, 0, 0);
    for seed in 0..env("SEEDS", 80) {
        let b = Brain::with_people(&format!("random-{seed}"));
        let (a, dir) = (&b.e, &b.dir);
        let mut w = Walk {
            r: Random::new(seed),
            step: 0,
        };
        let backup = dir.at("backup.redb");
        let mut since: Option<Vec<Change>> = None;
        // Words that were purged since the backup, and the facts that went.
        let (mut words, mut gone) = (BTreeSet::new(), BTreeSet::new());
        let mut before = state(a);
        for step in 0..env("STEPS", 80) {
            let c = w.change();
            let text = match &c {
                Change::PurgeFact { text, .. } => BTreeSet::from([text.clone()]),
                _ => BTreeSet::new(),
            };
            let were = saying(a, &text);
            let done = answer(a, &c);
            let now = state(a);
            if done.is_none() {
                refused += 1;
                assert_eq!(now, before, "seed {seed}: {c:?} was refused");
            } else if c.is_purge()
                && let Some(all) = &mut since
            {
                gone.extend(were.difference(&saying(a, &text)));
                if text.is_empty() {
                    all.push(c);
                }
                words.extend(text);
            }
            before = now;
            if w.r.one_in(15) {
                a.checkpoint().unwrap();
            }
            if step == env("STEPS", 80) / 2 {
                a.store.backup(&backup).unwrap();
                copy_files(&dir.at("brain"), &dir.at("then"));
                since = Some(Vec::new());
            }
        }
        let killed = dir.at("killed");
        copy_files(&dir.at("brain"), &killed);
        let k = open(&killed);
        assert_eq!(state(&k), before, "seed {seed}");
        assert_eq!(reads(&k), reads(a), "seed {seed}");

        assert!(a.finish_purges(Duration::from_secs(5)).unwrap());
        let list = a.store.purges().unwrap();
        let how = restore_backup(&backup, &dir.at("restored"), &list, &Arc::default()).unwrap();
        assert!(how.list_was_whole);
        // What the brain was then, with the same purges one after the other.
        let then = open(&dir.at("then"));
        for c in since.iter().flatten() {
            answer(&then, c);
        }
        let restored_one = open(&dir.at("restored"));
        // Of facts in purged words, those that went are gone here too. Those that stayed are here, unless they were about a bare name then, which can
        // have been given to the purged person since.
        let (had, has) = (saying(&then, &words), saying(&restored_one, &words));
        let v = then.store.snapshot().unwrap();
        let mut stayed = &had & &saying(a, &words);
        stayed.retain(|f| v.unchecked().get::<Fact>(*f, 0).unwrap().unwrap().about != 0);
        assert!(has.is_disjoint(&gone), "seed {seed}: {gone:?} {has:?}");
        assert!(has.is_superset(&stayed), "seed {seed}: {stayed:?} {has:?}");
        let there = |e: &Engine| -> BTreeSet<String> {
            let mut all = reads(e);
            let of_purged = |l: &str| had.iter().any(|f| l.ends_with(&format!("fact {f}")));
            all.retain(|l| {
                !of_purged(l) && !had.iter().any(|f| l.starts_with(&format!("fact {f} ")))
            });
            all
        };
        assert_eq!(there(&restored_one), there(&then), "seed {seed}");
        let there = reads(&restored_one);
        restored += there.len();
        purged += how.purged_again;
    }
    println!("{refused} refused, {restored} things restored, {purged} purged again");
    assert!(refused > 200 && restored > 1000 && purged > 50, "control");
}
