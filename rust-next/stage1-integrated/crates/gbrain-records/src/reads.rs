//! The reads that ask who is asking. A page is given if this caller may read it now, and if it is there both in this snapshot and in the newest state.
//!
//! What is on a page is read by whoever may read the page: older versions, links, entries, takes and facts. A fact can be private by itself. Junk is kept out of answers, so only the
//! page itself and its older versions can be read while it is in quarantine.

use crate::access::{Access, Caller, Rights};
use crate::facts::names_of_subject;
use crate::load::{FOUND, is_as_copied};
use crate::rows::{Body, Chunk, Fact, Kept, Link, Page, Take, TimelineEntry, Version};
use crate::saved::{Saved, State};
use crate::store::{Called, ReadTables, Reader, Result, Snapshot};
use gbrain_contract::side_by_side;
use serde::Deserialize;
use serde_json::Value;
use std::cell::RefCell;
use std::collections::HashMap;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Way {
    From,
    To,
}

/// What the caller may read, up to a limit. `more` says that the limit left out something else this caller may read.
#[derive(Clone, Debug, PartialEq)]
pub struct Part<T> {
    pub items: Vec<T>,
    pub more: bool,
}
impl<T> Default for Part<T> {
    fn default() -> Self {
        Self {
            items: Vec::new(),
            more: false,
        }
    }
}
impl<T> Part<T> {
    /// False once the limit is passed.
    fn add(&mut self, item: T, max: usize) -> bool {
        self.more = self.items.len() >= max;
        if !self.more {
            self.items.push(item);
        }
        !self.more
    }
}

/// A fact that no longer holds, and the one that stands in its place by now.
#[derive(Clone, Debug, PartialEq)]
pub struct Replaced {
    pub id: u64,
    pub old: Fact,
    pub now: Fact,
    /// Since when `now` holds: its own `valid_from`, or else the moment it was saved in place of the one before.
    pub since: String,
}

/// When a relationship began or ended, in a brain that was copied from Postgres. It's beside the page that the relationship starts at, as it was there.
#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(default)]
pub struct Turn {
    #[serde(rename = "to_page_id")]
    pub to: u64,
    #[serde(rename = "link_type")]
    pub link: String,
    /// `start` or `end`.
    pub kind: String,
    #[serde(rename = "occurred_on")]
    pub on: String,
    /// `dream` if nobody wrote it down: the day is that of another relationship that can't have been at the same time.
    pub producer: String,
    pub created_at: String,
    /// The page that says so.
    #[serde(rename = "origin_page_id")]
    pub origin: Option<u64>,
    /// Which of several links of this type it is about, if that's known.
    #[serde(default)]
    pub link_source: Option<String>,
}

/// What a fact says about where it is from. Whoever reads all it was made from may know that too.
const SAID: [&str; 4] = ["source", "context", "notability", "attributed_to"];

/// A fact as a caller gets it when he asks what is remembered.
#[derive(Clone, Debug, PartialEq)]
pub struct Remembered {
    pub id: u64,
    pub fact: Fact,
    /// The one that replaced it, if he may read that.
    pub by: Option<(u64, Fact)>,
}

/// So many links are read one after another.
const LINKS: usize = 512;

/// One caller looking at one snapshot.
struct Look<'a> {
    then: &'a Reader<ReadTables>,
    now: &'a Reader<ReadTables>,
    access: &'a Access,
    rights: Rights,
    /// Pages this caller may read, and whether each is in quarantine. Every page is asked about once.
    known: RefCell<HashMap<u64, Option<bool>>>,
}
impl Look<'_> {
    fn look(&self, page: u64) -> Result<Option<bool>> {
        if let Some(is) = self.known.borrow().get(&page) {
            return Ok(*is);
        }
        let there = self.then.state(page)? == State::Live;
        let now = self.now.saved(page)?;
        let may = now.filter(|s| {
            there
                && s.state == State::Live
                && self.access.may_read(&self.rights, &s.source, s.private)
        });
        let is = may.map(|s| s.quarantined);
        self.known.borrow_mut().insert(page, is);
        Ok(is)
    }
    /// A row as this caller gets it: without the names of pages that he may not read.
    fn give<R: Kept>(&self, mut row: R) -> Result<R> {
        if !self.access.is_for_the_owner(&self.rights) {
            *row.kept() = serde_json::Value::Null;
        }
        if let Some(from) = row.taken_from().filter(|_| !self.rights.is_local()) {
            let (mut may, mut hides) = (Vec::new(), false);
            for o in std::mem::take(from) {
                let page = self.now.page_meant(&o.source, &o.slug, false)?;
                if page.map_or(Ok(false), |p| self.page(p))? {
                    may.push(o);
                } else {
                    hides = true;
                }
            }
            *from = may;
            if hides {
                *row.kept() = serde_json::Value::Null;
            }
        }
        Ok(row)
    }
    fn page(&self, page: u64) -> Result<bool> {
        Ok(self.look(page)?.is_some())
    }
    /// Whether it's the caller's own, so that he may read what is marked private in it.
    fn owns(&self, page: u64) -> Result<bool> {
        let source = self.now.saved(page)?.unwrap_or_default().source;
        Ok(self.access.may_read(&self.rights, &source, true))
    }
    /// A row of another brain that showed it to nobody but the owner. That stays so when its page is opened or goes to another source.
    fn shows(&self, page: u64, kept: &Value) -> Result<bool> {
        Ok(kept.get("private") != Some(&Value::Bool(true)) || self.owns(page)?)
    }
    /// What is on the page.
    fn on(&self, page: u64) -> Result<bool> {
        Ok(self.look(page)? == Some(false))
    }
    fn is_deleted(&self, page: u64) -> Result<bool> {
        let state = self.now.state(page)?;
        Ok(matches!(state, State::Deleted | State::DeletedForGood))
    }

    fn link(&self, from: u64, id: u64) -> Result<Option<Link>> {
        let Some(mut l) = self.both::<Link>(from, id)? else {
            return Ok(None);
        };
        if l.to == 0 && self.on(from)? {
            let source = self.now.saved(from)?.unwrap_or_default().source;
            l.to = self.elsewhere(&source, &l.to_slug)?.unwrap_or(0);
        }
        let may = self.on(from)? && self.on(l.to)? && (l.origin == 0 || self.on(l.origin)?);
        may.then(|| self.give(l)).transpose()
    }
    /// The page of this name in another source that he reads, for a link in a private source that finds none in its own. Of two, nobody knows which is meant.
    /// A link in any other source leads to no other: that it's followed would say that its own source has no page of that name, not even one he may not read.
    fn elsewhere(&self, source: &str, slug: &str) -> Result<Option<u64>> {
        if !self.access.is_private(source) {
            return Ok(None);
        }
        let mut found = None;
        for s in &self.access.sources {
            if s.id != source
                && self.access.may_read(&self.rights, &s.id, false)
                && let Some(p) = self.means(&s.id, slug)?
                && self.on(p)?
                && found.replace(p).is_some()
            {
                return Ok(None);
            }
        }
        Ok(found)
    }
    /// The page that this name means to him: the one that has it, or the newest that had it. One that he may not read changes nothing.
    fn means(&self, source: &str, slug: &str) -> Result<Option<u64>> {
        let mut found = None;
        for (p, how) in self.now.called(source, slug)? {
            if self.page(p)? {
                if how == Called::Now {
                    return Ok(Some(p));
                }
                found = found.max(Some(p));
            }
        }
        Ok(found)
    }
    /// Links to this page from private sources, which say only its name.
    fn links_from_elsewhere(&self, page: u64) -> Result<Vec<(u64, u64)>> {
        let mut all = Vec::new();
        let Some(row) = self.now.get::<Page>(page, 0)? else {
            return Ok(all);
        };
        for slug in std::iter::once(&row.slug).chain(row.other_names.iter().map(|n| &n.slug)) {
            for s in &self.access.sources {
                if s.id != row.source
                    && self.access.is_private(&s.id)
                    && self.access.may_read(&self.rights, &s.id, false)
                {
                    all.extend(self.now.links_to_name(&s.id, slug)?);
                }
            }
        }
        Ok(all)
    }
    /// A row as it was in this snapshot, if it's still there and he may read it.
    fn both<R: Kept>(&self, owner: u64, id: u64) -> Result<Option<R>> {
        if let Some(mut now) = self.now.get::<R>(owner, id)?
            && self.shows(owner, now.kept())?
        {
            return self.then.get(owner, id);
        }
        Ok(None)
    }
    fn fact(&self, id: u64) -> Result<Option<Fact>> {
        let (Some(now), Some(mut f)) =
            (self.now.get::<Fact>(id, 0)?, self.then.get::<Fact>(id, 0)?)
        else {
            return Ok(None);
        };
        let mut waits = if now.page == 0 {
            self.waits_for(&now.source, &now.on, true)?
        } else {
            !self.on(now.page)?
        };
        for o in &now.taken_from {
            waits = waits || self.waits_for(&o.source, &o.slug, false)?;
        }
        if waits
            || !self
                .access
                .may_read(&self.rights, &now.source, now.is_private())
            || self.is_about_deleted(&now)?
        {
            return Ok(None);
        }
        if self.now.get::<Fact>(f.superseded_by, 0)?.is_none() {
            f.superseded_by = 0;
        }
        self.give(f).map(Some)
    }
    /// The same, with what it says about where it's from.
    fn remembered(&self, id: u64) -> Result<Option<Remembered>> {
        let Some(mut fact) = self.fact(id)? else {
            return Ok(None);
        };
        if fact.kept.is_null()
            && let Some(row) = self.then.get::<Fact>(id, 0)?
        {
            let mut all_open = true;
            for o in &row.taken_from {
                let page = self.now.page_meant(&o.source, &o.slug, false)?;
                all_open = all_open && page.map_or(Ok(false), |p| self.page(p))?;
            }
            for name in SAID.iter().filter(|_| all_open) {
                if let Some(said) = row.kept.get(name) {
                    fact.kept[name] = said.clone();
                }
            }
        }
        let by = match fact.superseded_by {
            0 => None,
            by => self.fact(by)?.map(|f| (by, f)),
        };
        Ok(Some(Remembered { id, fact, by }))
    }
    /// The page of this name is deleted. It can come back, or another one can get the name. `its_own`: a page that only had the name
    /// doesn't count, nor one that is deleted for good.
    fn waits_for(&self, source: &str, name: &str, its_own: bool) -> Result<bool> {
        let mut waits = false;
        for (p, how) in self.now.called(source, name)? {
            match self.now.state(p)? {
                State::Live if its_own && how != Called::Now => {}
                State::Live => return Ok(false),
                State::DeletedForGood => waits |= !its_own,
                state => waits |= state == State::Deleted,
            }
        }
        Ok(waits)
    }
    /// What it is about is deleted, and no other page has the name, as far as the caller can tell.
    fn is_about_deleted(&self, f: &Fact) -> Result<bool> {
        let mut pages = vec![f.about];
        for name in names_of_subject(f.about_whom()) {
            let all = self.now.called(&f.source, &name)?;
            pages.extend(all.into_iter().map(|c| c.0));
        }
        let mut deleted = false;
        for p in pages {
            // One that he couldn't read anyway changes nothing for him, or he would know of it.
            let may = |s: &Saved| self.access.may_read(&self.rights, &s.source, s.private);
            match self.now.saved(p)?.filter(may).map(|s| s.state) {
                Some(State::Live) => return Ok(false),
                Some(State::Deleted | State::DeletedForGood) => deleted = true,
                Some(State::Gone) | None => {}
            }
        }
        Ok(deleted)
    }
}

impl Snapshot<'_> {
    /// Runs `read` if the newest state knows the caller.
    fn looking<T: Default>(
        &self,
        caller: &Caller,
        read: impl FnOnce(&Look) -> Result<T>,
    ) -> Result<T> {
        let newest = self.store.snapshot()?;
        let access = newest.access()?;
        let Some(rights) = access.rights(caller) else {
            return Ok(T::default());
        };
        read(&Look {
            then: &self.reader,
            now: &newest.reader,
            access: &access,
            rights,
            known: RefCell::default(),
        })
    }
    fn of_page<T: Default>(
        &self,
        caller: &Caller,
        page: u64,
        read: impl FnOnce() -> Result<T>,
    ) -> Result<T> {
        self.looking(caller, |look| {
            if look.page(page)? {
                read()
            } else {
                Ok(T::default())
            }
        })
    }

    pub fn read_page(&self, caller: &Caller, id: u64) -> Result<Option<Page>> {
        self.looking(caller, |look| {
            if !look.page(id)? {
                return Ok(None);
            }
            self.reader.get(id, 0)?.map(|p| look.give(p)).transpose()
        })
    }
    /// Whoever doesn't own the page gets it without the lines of private facts, and can't see that there are any.
    pub fn read_body(&self, caller: &Caller, id: u64) -> Result<Option<Body>> {
        self.looking(caller, |look| {
            if !look.page(id)? {
                return Ok(None);
            }
            let mut body = self.reader.get::<Body>(id, 0)?;
            if let Some(b) = &mut body
                && let Some(open) = b.open.take()
                && !look.owns(id)?
            {
                (b.truth, b.timeline) = open;
            }
            Ok(body)
        })
    }
    pub fn read_chunks(&self, caller: &Caller, id: u64) -> Result<Vec<Chunk>> {
        self.chunks(caller, id, || Ok(self.reader.children::<Chunk>(id)?.into_iter().map(|(_, c)| c).collect()))
    }
    /// One of them, by its place from 0. A long chat has thousands.
    pub fn read_chunk(&self, caller: &Caller, id: u64, place: u64) -> Result<Option<Chunk>> {
        Ok(self.chunks(caller, id, || Ok(self.reader.get::<Chunk>(id, place)?.into_iter().collect()))?.pop())
    }
    fn chunks(&self, caller: &Caller, id: u64, read: impl Fn() -> Result<Vec<Chunk>>) -> Result<Vec<Chunk>> {
        self.looking(caller, |look| {
            if !look.page(id)? {
                return Ok(Vec::new());
            }
            // The passages of a page that he couldn't read then may hold lines that it no longer has.
            let was = self.reader.saved(id)?.unwrap_or_default();
            if !look.access.may_read(&look.rights, &was.source, was.private) {
                return Ok(Vec::new());
            }
            read()?.into_iter().map(|c| look.give(c)).collect()
        })
    }
    /// The texts a page had before. One that was private then is for whoever owns the page, also if that is open today.
    pub fn read_versions(&self, caller: &Caller, id: u64) -> Result<Vec<(u64, Version)>> {
        self.looking(caller, |look| {
            if !look.page(id)? {
                return Ok(Vec::new());
            }
            let owns = look.owns(id)?;
            let mut all = self.reader.children::<Version>(id)?;
            if !owns {
                // It may have become private since.
                let now = look.now.children::<Version>(id)?;
                let open = now.iter().filter(|(_, v)| !v.is_private());
                let open: Vec<u64> = open.map(|(n, _)| *n).collect();
                all.retain(|(n, v)| !v.is_private() && open.contains(n));
            }
            for (_, v) in &mut all {
                if let Some(open) = v.open.take().filter(|_| !owns) {
                    (v.truth, v.timeline) = open;
                }
            }
            (all.into_iter())
                .map(|(n, v)| Ok((n, look.give(v)?)))
                .collect()
        })
    }
    /// The save that last changed the text of a page, or that last changed a fact, if this caller may read it.
    pub fn text_saved_at(&self, caller: &Caller, id: u64) -> Result<Option<u64>> {
        match self.reader.saved(id)? {
            Some(s) => self.of_page(caller, id, || Ok(Some(s.text))),
            None => Ok(self.read_fact(caller, id)?.map(|f| f.updated_lsn)),
        }
    }

    /// Facts about a page: those believed, and with `expired_at` or `superseded_by` those that no longer are.
    pub fn read_facts(&self, caller: &Caller, about: u64, max: usize) -> Result<Part<(u64, Fact)>> {
        self.looking(caller, |look| {
            let mut out = Part::default();
            if !look.on(about)? {
                return Ok(out);
            }
            for id in self.reader.facts_of(about)? {
                if let Some(f) = look.fact(id)?.filter(|f| f.about == about)
                    && !out.add((id, f), max)
                {
                    break;
                }
            }
            Ok(out)
        })
    }
    /// Facts written on a page or about it that another one replaced, the newest first, each with the one that stands in its place by now. None that
    /// the caller may not read, and none whose replacement it may not read: to it, that one was only ended.
    pub fn read_replaced(&self, caller: &Caller, page: u64, max: usize) -> Result<Part<Replaced>> {
        self.looking(caller, |look| {
            let mut out = Part::default();
            if !look.on(page)? {
                return Ok(out);
            }
            for id in self.reader.facts_of(page)?.into_iter().rev() {
                let Some(old) = look.fact(id)?.filter(|f| f.superseded_by != 0) else {
                    continue;
                };
                let (mut seen, mut last, mut saved) = (vec![id], old.clone(), String::new());
                while last.superseded_by != 0 && !seen.contains(&last.superseded_by) {
                    let next = last.superseded_by;
                    let Some(f) = look.fact(next)? else { break };
                    seen.push(next);
                    saved = std::mem::replace(&mut last, f).expired_at;
                }
                let since = if last.valid_from.is_empty() {
                    saved
                } else {
                    last.valid_from.clone()
                };
                let now = last;
                if seen.len() > 1
                    && !out.add(
                        Replaced {
                            id,
                            old,
                            now,
                            since,
                        },
                        max,
                    )
                {
                    break;
                }
            }
            Ok(out)
        })
    }
    pub fn read_fact(&self, caller: &Caller, id: u64) -> Result<Option<Fact>> {
        self.looking(caller, |look| look.fact(id))
    }

    /// The first `max` of these facts that he may read and that `is_wanted`, in the order they are given in.
    pub fn read_remembered(
        &self,
        caller: &Caller,
        ids: impl IntoIterator<Item = u64>,
        max: usize,
        is_wanted: impl Fn(&Fact) -> bool,
    ) -> Result<Vec<Remembered>> {
        self.looking(caller, |look| {
            let mut out = Vec::new();
            for id in ids {
                if out.len() == max {
                    break;
                }
                out.extend(look.remembered(id)?.filter(|r| is_wanted(&r.fact)));
            }
            Ok(out)
        })
    }

    /// Links that start at a page or point at it, with the page each starts at. `kinds` is empty for all kinds.
    pub fn read_links(
        &self,
        caller: &Caller,
        page: u64,
        way: Way,
        kinds: &[&str],
        max: usize,
    ) -> Result<Part<(u64, Link)>> {
        self.looking(caller, |look| {
            let mut out = Part::default();
            if !look.on(page)? {
                return Ok(out);
            }
            let ends = match way {
                Way::From => {
                    let all = self.reader.children::<Link>(page)?;
                    all.into_iter().map(|(id, _)| (page, id)).collect()
                }
                Way::To => {
                    let mut all = self.reader.backlinks(page)?;
                    all.extend(look.links_from_elsewhere(page)?);
                    all
                }
            };
            let read = |look: &Look, some: &[(u64, u64)]| -> Result<Vec<(u64, Link)>> {
                let mut all = Vec::new();
                for &(from, id) in some {
                    // Most are of another kind, and one look says so.
                    if !kinds.is_empty() && self.reader.get::<Link>(from, id)?.is_none_or(|l| !kinds.contains(&&*l.kind)) {
                        continue;
                    }
                    all.extend(look.link(from, id)?.filter(|l| way == Way::From || l.to == page).map(|l| (from, l)));
                }
                Ok(all)
            };
            let Look { then, now, access, ref rights, .. } = *look;
            // For another thread.
            let anew = || Look { then, now, access, rights: rights.clone(), known: RefCell::default() };
            // Each lies with the page it starts at, so those of a page that very many link to lie all over the disk.
            for some in ends.chunks(LINKS * 64) {
                let found = if some.len() <= LINKS {
                    vec![read(look, some)?]
                } else {
                    side_by_side(some.len().div_ceil(LINKS), |n| read(&anew(), &some[n * LINKS..some.len().min((n + 1) * LINKS)]))?
                };
                if !found.into_iter().flatten().all(|l| out.add(l, max)) {
                    break;
                }
            }
            Ok(out)
        })
    }
    /// When the relationships of this page to others began and ended, if the caller may read the other page and the one that says so.
    pub fn read_turns(&self, caller: &Caller, page: u64) -> Result<Vec<Turn>> {
        self.looking(caller, |look| {
            let mut out = Vec::new();
            if !look.on(page)? {
                return Ok(out);
            }
            let now = look.now.get::<Page>(page, 0)?.unwrap_or_default();
            if !look.shows(page, &now.kept)? {
                return Ok(out);
            }
            let row = self.reader.get::<Page>(page, 0)?.unwrap_or_default();
            let rows = row.kept["rows"]["link_transitions"].as_array();
            // A line of its links table that is another one by now has its own days.
            let mut links = Vec::new();
            if rows.is_some() && !row.path.is_empty() {
                links = self.reader.children::<Link>(page)?;
            }
            let holds = |t: &Turn| {
                let is_line = !row.path.is_empty() && t.producer == "manual" && t.origin == Some(page);
                let is_it = |l: &Link| !FOUND.contains(&&*l.source) && (l.to, &l.kind, l.origin) == (t.to, &t.link, page) && t.link_source.as_ref().is_none_or(|s| *s == l.source);
                !is_line || links.iter().any(|(_, l)| is_it(l) && (l.stays || is_as_copied(&l.kept)))
            };
            for row in rows.into_iter().flatten().filter_map(|r| r.as_str()) {
                let turn: Turn = serde_json::from_str(row)?;
                if holds(&turn) && look.on(turn.to)? && turn.origin.map_or(Ok(true), |o| look.on(o))? {
                    out.push(turn);
                }
            }
            Ok(out)
        })
    }
    /// The timeline of a page. An entry is left out while the page of its event is deleted.
    pub fn read_entries(&self, caller: &Caller, page: u64) -> Result<Vec<TimelineEntry>> {
        self.on_page(caller, page, |look, e: &TimelineEntry| {
            Ok(!look.is_deleted(e.event_page)?)
        })
    }
    /// The takes on a page that still stand, with who holds each.
    pub fn read_takes(&self, caller: &Caller, page: u64) -> Result<Vec<Take>> {
        self.on_page(caller, page, |_, t: &Take| Ok(t.active))
    }
    fn on_page<R: Kept>(
        &self,
        caller: &Caller,
        page: u64,
        is_shown: impl Fn(&Look, &R) -> Result<bool>,
    ) -> Result<Vec<R>> {
        self.looking(caller, |look| {
            let mut out = Vec::new();
            if look.on(page)? {
                for (id, _) in self.reader.children::<R>(page)? {
                    if let Some(x) = look.both::<R>(page, id)?
                        && is_shown(look, &x)?
                    {
                        out.push(look.give(x)?);
                    }
                }
            }
            Ok(out)
        })
    }
}
