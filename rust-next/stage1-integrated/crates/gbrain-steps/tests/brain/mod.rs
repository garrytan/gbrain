//! A brain in memory, for tests of the steps' logic. It says nothing about the real store or indexes.

#![allow(dead_code)]

use gbrain_steps::day::{Day, Span};
use gbrain_steps::{Fact, Hit, Link, Name, Page, Pages, Part, View, Way, name_key};
use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};
use std::io;

#[derive(Clone, Default)]
pub struct Brain {
    pages: BTreeMap<u32, Stored>,
    links: Vec<Link>,
    facts: BTreeMap<u32, Fact>,
    /// By page or fact, and passage.
    vectors: BTreeMap<(u32, u32), Vec<f64>>,
    next: u32,
}

#[derive(Clone)]
struct Stored {
    page: Page,
    passages: Vec<String>,
    /// None: everyone. Otherwise only these.
    readers: Option<BTreeSet<String>>,
}

impl Brain {
    pub fn page(&mut self, slug: &str, kind: &str, title: &str, text: &[&str]) -> u32 {
        self.next += 1;
        let page = Page {
            number: self.next,
            source: "default".into(),
            slug: slug.into(),
            title: title.into(),
            aliases: vec![],
            kind: kind.into(),
            text_lsn: 100 + u64::from(self.next),
            date: None,
        };
        self.pages.insert(self.next, Stored { page, passages: text.iter().map(|t| (*t).to_owned()).collect(), readers: None });
        self.next
    }

    pub fn number(&self, slug: &str) -> u32 {
        self.pages.values().find(|s| s.page.slug == slug).unwrap_or_else(|| panic!("no page {slug}")).page.number
    }

    pub fn slug(&self, number: u32) -> &str {
        self.pages.get(&number).map_or("(fact)", |s| &s.page.slug)
    }

    /// Uses up a number, as a page the caller can't read would.
    pub fn skip_number(&mut self) {
        self.next += 1;
    }

    pub fn on(&mut self, page: u32, date: &str) {
        self.pages.get_mut(&page).unwrap().page.date = Some(date.into());
    }

    pub fn alias(&mut self, page: u32, alias: &str) {
        self.pages.get_mut(&page).unwrap().page.aliases.push(alias.into());
    }

    pub fn only(&mut self, page: u32, readers: &[&str]) {
        self.pages.get_mut(&page).unwrap().readers = Some(readers.iter().map(|r| (*r).to_owned()).collect());
    }

    pub fn vector(&mut self, number: u32, vector: &[f64]) {
        self.passage_vector(number, 0, vector);
    }

    pub fn passage_vector(&mut self, number: u32, passage: u32, vector: &[f64]) {
        let length = vector.iter().map(|x| x * x).sum::<f64>().sqrt();
        self.vectors.insert((number, passage), vector.iter().map(|x| x / length).collect());
    }

    pub fn link(&mut self, from: u32, kind: &str, to: u32, said_in: u32, quote: &str, start: Option<&str>) -> &mut Link {
        let day = |d: &str| Day::parse(d).map(|d| Span::of(d, d)).unwrap();
        self.links.push(Link { from, to, kind: kind.into(), said_in, quote: quote.into(), past: false, start: start.map(day), end: None });
        self.links.last_mut().unwrap()
    }

    pub fn fact(&mut self, about: u32, text: &str, from: Option<&str>) -> u32 {
        self.next += 1;
        let from = from.map(|d| Day::parse(d).unwrap());
        let fact = Fact {
            number: self.next,
            text_lsn: 100 + u64::from(self.next),
            about,
            said_in: Some(about),
            text: text.into(),
            from,
            until: None,
            expired: false,
            replaced_by: None,
        };
        self.facts.insert(self.next, fact);
        self.next
    }

    pub fn replace(&mut self, old: u32, new: u32) {
        let fact = self.facts.get_mut(&old).unwrap();
        (fact.expired, fact.replaced_by) = (true, Some(new));
    }

    /// Withdraws a fact. The store hides withdrawn facts, and sentences that repeat them, from every view.
    pub fn withdraw(&mut self, fact: u32) {
        let text = self.facts.remove(&fact).unwrap().text;
        for stored in self.pages.values_mut() {
            for passage in &mut stored.passages {
                *passage = passage.replace(&text, "");
            }
        }
        self.links.retain(|l| !l.quote.contains(&text));
        self.vectors.retain(|(n, _), _| *n != fact);
    }

    pub fn purge(&mut self, page: u32) {
        self.pages.remove(&page);
        self.vectors.retain(|(n, _), _| *n != page);
        self.links.retain(|l| ![l.from, l.to, l.said_in].contains(&page));
        self.facts.retain(|_, f| f.about != page && f.said_in != Some(page));
    }

    pub fn seen_by<'a>(&'a self, caller: &'a str) -> Seen<'a> {
        Seen { brain: self, caller }
    }
}

/// The brain as one caller sees it.
pub struct Seen<'a> {
    brain: &'a Brain,
    caller: &'a str,
}

impl Seen<'_> {
    fn stored(&self, page: u32) -> Option<&Stored> {
        self.brain.pages.get(&page).filter(|s| s.readers.as_ref().is_none_or(|r| r.contains(self.caller)))
    }

    fn fact(&self, number: u32) -> Option<&Fact> {
        self.brain.facts.get(&number).filter(|f| self.stored(f.about).is_some() && f.said_in.is_none_or(|p| self.stored(p).is_some()))
    }

    fn by_name(&self, a: u32, b: u32) -> Ordering {
        let name = |n| self.stored(n).map(|s| s.page.slug.clone()).or_else(|| self.fact(n).map(|f| f.text.clone()));
        name(a).cmp(&name(b))
    }

    /// What ordinary search with a stored question vector finds.
    pub fn near(&self, vector: &[f64], max: usize) -> Part<Hit> {
        self.nearest(&[&vector.to_vec()], &self.brain.pages.keys().copied().collect(), max)
    }

    fn nearest(&self, to: &[&Vec<f64>], within: &Pages, max: usize) -> Part<Hit> {
        let open = |n: u32| self.stored(n).is_some() || self.fact(n).is_some();
        let cosine = |v: &Vec<f64>| to.iter().map(|t| t.iter().zip(v).map(|(a, b)| a * b).sum::<f64>()).fold(f64::MIN, f64::max);
        let near = self.brain.vectors.iter().filter(|((n, _), _)| !to.is_empty() && within.contains(*n) && open(*n));
        self.best(near.map(|((page, number), v)| Hit { page: *page, number: *number, score: cosine(v) }).collect(), max)
    }

    fn best(&self, mut hits: Vec<Hit>, max: usize) -> Part<Hit> {
        hits.sort_by(|a, b| b.score.total_cmp(&a.score).then_with(|| self.by_name(a.page, b.page)).then(a.number.cmp(&b.number)));
        part(hits, max)
    }
}

fn part<T>(mut items: Vec<T>, max: usize) -> Part<T> {
    let more = items.len() > max;
    items.truncate(max);
    Part { items, more }
}

impl View for Seen<'_> {
    fn page(&self, page: u32) -> io::Result<Option<Page>> {
        Ok(self.stored(page).map(|s| s.page.clone()))
    }

    fn pages(&self, kind: Option<&str>) -> io::Result<Pages> {
        Ok(self.brain.pages.keys().filter(|p| self.stored(**p).is_some_and(|s| kind.is_none_or(|k| s.page.kind == k))).copied().collect())
    }

    fn dated(&self, span: &Span) -> io::Result<Pages> {
        let day = |s: &Stored| s.page.date.as_deref().and_then(Day::parse);
        let fits = |p: &&u32| self.stored(**p).and_then(day).is_some_and(|d| span.holds(&Span::of(d, d)));
        Ok(self.brain.pages.keys().filter(fits).copied().collect())
    }

    fn named(&self, key: &str) -> io::Result<Vec<Name>> {
        let mut out = Vec::new();
        for stored in self.brain.pages.keys().filter_map(|p| self.stored(*p)) {
            let page = &stored.page;
            let ending = page.slug.rsplit('/').next().unwrap_or_default();
            let own = [&page.title, &page.slug, ending].map(|t| (t.to_owned(), false));
            for (text, alias) in own.into_iter().chain(stored.page.aliases.iter().map(|a| (a.clone(), true))) {
                if name_key(&text) == key {
                    out.push(Name { page: page.number, source: page.source.clone(), slug: page.slug.clone(), kind: page.kind.clone(), text, alias });
                }
            }
        }
        Ok(out)
    }

    fn links(&self, page: u32, way: Way, kind: &str, max: usize) -> io::Result<Part<Link>> {
        let at = |l: &&Link| {
            if way == Way::From { l.from == page } else { l.to == page }
        };
        let open = |l: &&Link| [l.from, l.to, l.said_in].iter().all(|p| self.stored(*p).is_some());
        let mut found: Vec<Link> = self.brain.links.iter().filter(|l| l.kind == kind).filter(at).filter(open).cloned().collect();
        found.sort_by(|a, b| self.by_name(a.from, b.from).then_with(|| self.by_name(a.to, b.to)).then_with(|| a.quote.cmp(&b.quote)));
        Ok(part(found, max))
    }

    fn facts(&self, about: u32, max: usize) -> io::Result<Part<Fact>> {
        let mut found: Vec<Fact> = self.brain.facts.values().filter(|f| f.about == about).filter_map(|f| self.fact(f.number)).cloned().collect();
        for fact in &mut found {
            fact.replaced_by = fact.replaced_by.filter(|n| self.fact(*n).is_some());
        }
        Ok(part(found, max))
    }

    fn find(&self, words: &str, within: &Pages, max: usize) -> io::Result<Part<Hit>> {
        let wanted: Vec<String> = name_key(words).split(' ').map(String::from).collect();
        let mut hits = Vec::new();
        for stored in within.iter().filter_map(|p| self.stored(p)) {
            for (i, text) in stored.passages.iter().enumerate() {
                let count = wanted.iter().filter(|w| gbrain_steps::beliefs::has_words(text, &[(*w).clone()])).count();
                if count > 0 {
                    hits.push(Hit { page: stored.page.number, number: i as u32, score: count as f64 });
                }
            }
        }
        Ok(self.best(hits, max))
    }

    fn with_words(&self, words: &str) -> io::Result<Pages> {
        let wanted: Vec<String> = name_key(words).split(' ').map(String::from).collect();
        let has = |s: &Stored| wanted.iter().all(|w| s.passages.iter().any(|t| gbrain_steps::beliefs::has_words(t, std::slice::from_ref(w))));
        Ok(self.brain.pages.keys().filter(|p| self.stored(**p).is_some_and(has)).copied().collect())
    }

    fn like(&self, page: u32, within: &Pages, max: usize) -> io::Result<Part<Hit>> {
        if self.stored(page).is_none() {
            return Ok(Part { items: vec![], more: false });
        }
        let own: Vec<&Vec<f64>> = self.brain.vectors.range((page, 0)..=(page, u32::MAX)).map(|(_, v)| v).collect();
        Ok(self.nearest(&own, within, max))
    }

    fn passages(&self, page: u32) -> io::Result<Vec<(u32, String)>> {
        Ok(self.stored(page).map_or(vec![], |s| s.passages.iter().enumerate().map(|(i, t)| (i as u32, t.clone())).collect()))
    }
}
