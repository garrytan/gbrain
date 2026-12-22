//! Puts `gbrain-steps` on the real store and indexes. `Seen` is what the steps see, and it reads only through the `Gate`.

use crate::fuse::Entry;
use crate::gate::Gate;
use crate::lookup::{self, Lookup};
use crate::{Ask, Mode, TITLE, holds_private_block, never_searched};
use gbrain_records::rows;
use gbrain_records::store::{Error, Result};
use gbrain_search::{Hit as Found, Indexes, Pages};
use gbrain_steps::day::{Day, Span};
use gbrain_steps::{Asked, Fact, Hit, Limits, Link, Name, Outcome, Page, Part, Stages, View, Way, name_key};
use std::cell::RefCell;
use std::collections::HashMap;
use std::io;

pub const STAGES: [&str; 4] = ["links", "names", "time", "beliefs"];

/// A name that isn't a stage is refused, so nobody believes to have turned something on or off.
pub fn stages(named: Option<&[String]>) -> Result<Stages> {
    let Some(named) = named else { return Ok(Stages::default()) };
    if let Some(name) = named.iter().find(|n| !STAGES.contains(&n.as_str())) {
        return Err(Error::Refused(format!("no_such_stage: {name}")));
    }
    let on = |name: &str| named.iter().any(|n| n == name);
    Ok(Stages { links: on("links"), names: on("names"), time: on("time"), beliefs: on("beliefs") })
}

pub struct Seen<'a> {
    gate: &'a Gate<'a>,
    indexes: &'a Indexes,
    lookup: &'a Lookup,
    ask: &'a Ask,
    /// The caller may see private blocks: the owner on the brain's own machine.
    local: bool,
    pages: RefCell<HashMap<u32, Option<rows::Page>>>,
}

impl<'a> Seen<'a> {
    pub fn new(gate: &'a Gate<'a>, indexes: &'a Indexes, lookup: &'a Lookup, ask: &'a Ask, local: bool) -> Self {
        Self { gate, indexes, lookup, ask, local, pages: RefCell::default() }
    }

    pub fn run(&self, found: Vec<(u32, u32)>, stages: Stages) -> Result<Option<Outcome>> {
        let Some(today) = self.ask.today else { return Ok(None) };
        let asked = Asked {
            text: self.ask.text.clone(),
            today,
            zone: self.ask.zone.clone(),
            me: None,
            us: vec![],
            found,
            count: self.ask.offset + self.ask.limit,
            stages: Stages { links: stages.links && self.ask.mode != Mode::Vector, ..stages },
        };
        Ok(Some(gbrain_steps::run(self, &asked, &Limits::default())?))
    }

    /// The results in the order the steps give, each with the passage that supports it. One that search didn't find has no votes.
    pub fn placed(&self, ranked: Vec<Entry>, outcome: &Outcome, within: &Pages, pages: &mut HashMap<u32, Option<rows::Page>>) -> Result<Vec<Entry>> {
        let mut found: Vec<u32> = Vec::new();
        for e in ranked.iter().filter(|e| within.contains(e.page)) {
            if !found.contains(&e.page) {
                found.push(e.page);
            }
        }
        let order = outcome.order(&found, self.ask.offset + self.ask.limit, |p| self.day(p));
        if order == found && order.iter().all(|p| outcome.passages(*p).is_empty()) {
            return Ok(ranked);
        }
        let mut left: HashMap<u32, Vec<Entry>> = HashMap::new();
        for e in ranked {
            left.entry(e.page).or_default().push(e);
        }
        let (mut out, mut second) = (Vec::new(), Vec::new());
        for page in order {
            let Some(row) = self.row(page)?.filter(|_| within.contains(page)) else { continue };
            let mut own = left.remove(&page).unwrap_or_default();
            let mut show = outcome.passages(page);
            if show.is_empty() {
                show.push(own.first().map_or(0, |e| e.chunk));
            }
            for chunk in show {
                let at = own.iter().position(|e| e.chunk == chunk);
                out.push(at.map_or_else(|| Entry { page, text_lsn: row.text_lsn, chunk, score: 0.0, votes: vec![] }, |i| own.remove(i)));
            }
            second.append(&mut own);
            pages.insert(page, Some(row));
        }
        out.append(&mut second);
        // A caller may sort by score, so none is lower than the one after it.
        let mut least = 0.0_f64;
        for e in out.iter_mut().rev() {
            least = least.max(e.score);
            e.score = least;
        }
        Ok(out)
    }

    pub fn row(&self, page: u32) -> io::Result<Option<rows::Page>> {
        if let Some(row) = self.pages.borrow().get(&page) {
            return Ok(row.clone());
        }
        let row = self.gate.page(page).map_err(into_io)?.filter(|p| !never_searched(p));
        self.pages.borrow_mut().insert(page, row.clone());
        Ok(row)
    }

    /// The day a page is about, in the caller's time zone.
    pub fn day(&self, page: u32) -> Option<Day> {
        self.row(page).ok().flatten().and_then(|p| self.ask.zone.day(lookup::date(&p)?))
    }

    /// The hits that are the newest text of a page the caller may read. The others say that the index is behind.
    fn checked(&self, found: Vec<Found>, whole: bool, max: usize) -> io::Result<Part<Hit>> {
        let mut more = !whole || found.len() > max;
        let mut items = Vec::new();
        for hit in found.into_iter().take(max).filter(|h| h.number != TITLE) {
            match self.row(hit.page)? {
                Some(p) if p.text_lsn == hit.text_lsn => items.push(Hit { page: hit.page, number: hit.number, score: hit.score }),
                Some(_) => more = true,
                None => {}
            }
        }
        Ok(Part { items, more })
    }
}

fn into_io(e: Error) -> io::Error {
    match e {
        Error::Io(e) => e,
        Error::Storage(what) | Error::Refused(what) => io::Error::other(what),
    }
}

impl View for Seen<'_> {
    fn page(&self, page: u32) -> io::Result<Option<Page>> {
        Ok(self.row(page)?.map(|p| Page {
            number: page,
            date: lookup::date(&p).map(String::from),
            aliases: lookup::aliases(&p),
            source: p.source,
            slug: p.slug,
            title: p.title,
            kind: p.kind,
            text_lsn: p.text_lsn,
        }))
    }

    fn pages(&self, kind: Option<&str>) -> io::Result<Pages> {
        Ok(kind.map_or_else(|| self.gate.within().clone(), |kind| self.gate.of_kinds(&[kind]) & self.gate.within()))
    }

    fn dated(&self, span: &Span) -> io::Result<Pages> {
        let near = self.lookup.near(span, self.gate.within());
        let mut out = Pages::new();
        for page in near {
            if let Some(row) = self.row(page)?
                && let Some(day) = lookup::date(&row).and_then(|d| self.ask.zone.day(d))
                && span.holds(&Span::of(day, day))
            {
                out.insert(page);
            }
        }
        Ok(out)
    }

    fn named(&self, key: &str) -> io::Result<Vec<Name>> {
        let mut out = Vec::new();
        for page in self.lookup.named(key, self.gate.within()) {
            let Some(row) = self.row(page)? else { continue };
            for (text, alias) in lookup::names(&row).into_iter().filter(|(n, _)| name_key(n) == key) {
                out.push(Name { page, source: row.source.clone(), slug: row.slug.clone(), kind: row.kind.clone(), text, alias });
            }
        }
        Ok(out)
    }

    /// The store has no checked read of links yet, and nothing imports typed links. The steps still read what notes say.
    fn links(&self, _: u32, _: Way, _: &str, _: usize) -> io::Result<Part<Link>> {
        Ok(Part { items: vec![], more: false })
    }

    /// The store has no checked read of facts yet.
    fn facts(&self, _: u32, _: usize) -> io::Result<Part<Fact>> {
        Ok(Part { items: vec![], more: false })
    }

    fn find(&self, words: &str, within: &Pages, max: usize) -> io::Result<Part<Hit>> {
        let found = self.indexes.search_text(words, Some(&(within & self.gate.within())), max + 1)?;
        self.checked(found.hits, found.complete, max)
    }

    fn like(&self, page: u32, within: &Pages, max: usize) -> io::Result<Part<Hit>> {
        let nothing = Part { items: vec![], more: false };
        if !matches!(self.ask.mode, Mode::Hybrid | Mode::Vector) || !self.gate.within().contains(page) {
            return Ok(nothing);
        }
        let column = match self.indexes.column(&self.ask.column) {
            Ok(column) => column,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(nothing),
            Err(e) => return Err(e),
        };
        let hits = column.like(page, &(within & self.gate.within()), max + 1)?;
        self.checked(hits, column.whole(), max)
    }

    fn passages(&self, page: u32) -> io::Result<Vec<(u32, String)>> {
        if self.row(page)?.is_none() {
            return Ok(vec![]);
        }
        let chunks = self.gate.chunks(page).map_err(into_io)?;
        Ok((0..).zip(chunks).filter(|(_, c)| self.local || !holds_private_block(&c.text)).map(|(n, c)| (n, c.text)).collect())
    }
}
