//! Following Git: one commit changes the rows of the files it changed, all at once, and is noted in the same transaction.
//!
//! GBrain's own saves are here before Git has them. `Page::waits` says so. Their commit then finds the rows as they are to be. A commit from outside
//! replaces them, because Git's version counts.

use crate::change::stay_private;
use crate::facts::exactly;
use crate::files::Shown;
use crate::load::{is_copied, keep_copied, print_of, row_num, still_says};
use crate::rows::{
    Body, Chunk, Fact, FollowedTo, Link, OtherName, Page, Source, Take, TimelineEntry, Version,
};
use crate::store::{Called, Error, Reader, Result, STORE, Tables, Writer, refuse};
use crate::trust::lower;
use serde_json::Value;
use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};

/// What a commit did to one source.
#[derive(Clone, Debug)]
pub struct Commit {
    pub source: String,
    pub id: String,
    pub since: Since,
    pub at: String,
    pub files: Vec<File>,
    /// Requests whose saves are in it. They aren't done again, also in a store that never saw them.
    pub answers: Vec<Answered>,
}
#[derive(Clone, Debug)]
pub enum Since {
    /// The files are what changed since this commit, which the store has to be at. There can be others between the two.
    Commit(String),
    /// For the first commit, or if the one that the store is at is gone. These are the names of all files there are, and `files` are those that
    /// `put_files` hasn't brought in. Other pages go, but for those that Git doesn't have yet.
    Nothing(BTreeSet<String>),
}
#[derive(Clone, Debug, Default)]
pub struct Answered {
    pub request: String,
    /// What was asked, in the form that the next request with this id is compared in.
    pub payload: String,
    pub answer: Value,
}
/// A page's file as it is after the commit.
#[derive(Clone, Debug, Default)]
pub struct File {
    pub slug: String,
    /// The name it had before, if the commit moved it.
    pub from: Option<String>,
    /// The number of the save it is from, or the newest of them. 0 if somebody else changed it.
    pub save: u64,
    /// `None` if it's gone.
    pub now: Option<Content>,
    /// For a new page, the number it had in another source, and for a restored one its own. 0 if there is none.
    pub number: u64,
}
/// What its text says, as the host has read it.
#[derive(Clone, Debug, Default)]
pub struct Content {
    pub page: Page,
    pub body: Body,
    pub chunks: Vec<Chunk>,
    pub links: Vec<(String, Link)>,
    pub entries: Vec<TimelineEntry>,
    /// `None` leaves those that are there.
    pub takes: Option<Vec<Take>>,
    /// Those that the file has, with the name of whom each is about. Others on the page stay. A `superseded_by` is the `row_num` in `kept` of
    /// the one in the file that replaced it.
    pub facts: Vec<(Fact, Option<String>)>,
    /// Rows that aren't among those because an earlier one says the same for everybody, with the `row_num` of that.
    pub merged: Vec<(Fact, Option<String>, u64)>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    /// The page is as the file says.
    AsInGit,
    /// It has a newer save, which Git doesn't have yet. The page stays as it is.
    HasNewerSave,
    /// The page is private and the file isn't marked so. The page has the file's text now and stays private.
    StaysPrivate,
    /// The text was purged here, so the page isn't made. The file is still in Git.
    WasPurged,
    /// The file is gone and there is no page that would have to go: it's gone already, or it's private and was never in Git.
    Nothing,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Followed {
    /// 0 if there is none.
    pub page: u64,
    pub outcome: Outcome,
}

impl<T: Tables> Reader<T> {
    /// For each row of the page's file the fact that it is. The number of a row says which one, as in the other database. A row that was given another number is
    /// one with the same words about the same subject that no other row is, and rather one for the same readers.
    fn rows_are(
        &self,
        source: &str,
        rows: &[(Fact, Option<String>)],
        had: &BTreeMap<u64, Fact>,
    ) -> Result<Vec<Option<u64>>> {
        let mut saying = BTreeMap::<_, Vec<_>>::new();
        for (id, f) in had {
            // What isn't in the file stays beside it, or it would go with this one.
            if f.in_file || !is_copied(&f.kept) {
                let all = saying.entry(exactly(&f.text)).or_default();
                all.push((*id, f, self.subject_of(f)?));
            }
        }
        let mut can = Vec::new();
        for (row, about) in rows {
            let of = Fact {
                source: source.into(),
                ..row.clone()
            };
            let subject = self.subject_said(&of, about.as_deref())?;
            let all = saying.get(&exactly(&row.text)).into_iter().flatten();
            can.push(all.filter(|f| f.2.is(&subject)).collect::<Vec<_>>());
        }
        let (mut are, mut taken) = (vec![None; rows.len()], BTreeSet::new());
        for by in ["number", "readers", "words"] {
            for (n, (row, _)) in rows.iter().enumerate().filter(|r| !can[r.0].is_empty()) {
                let (number, print) = (row_num(&row.kept), print_of(row)?);
                let is = |f: &Fact| match row_num(&f.kept) {
                    Some(has) if by == "number" || is_copied(&f.kept) => Some(has) == number,
                    _ if by == "readers" => f.is_private() == row.is_private(),
                    _ => by == "words" && f.in_file,
                };
                let free = can[n].iter().filter(|f| !taken.contains(&f.0) && is(f.1));
                let first = free.min_by_key(|f| (!still_says(&f.1.kept, &print), f.0));
                if let (None, Some(f)) = (are[n], first) {
                    are[n] = Some(f.0);
                    taken.insert(f.0);
                }
            }
        }
        Ok(are)
    }
    /// What is private on this page and isn't said there for everybody as well.
    pub(crate) fn private_on(&self, id: u64) -> Result<BTreeSet<String>> {
        let all = self.facts_of(id)?.into_iter();
        let all = all.filter_map(|f| self.get::<Fact>(f, 0).transpose());
        let all = all.collect::<Result<Vec<_>>>()?.into_iter();
        let all = all.filter(|f| f.page == id && (f.in_file || f.is_private()));
        let (closed, open): (Vec<_>, Vec<_>) = all.partition(Fact::is_private);
        let mut private = BTreeSet::new();
        for f in closed {
            let (words, subject) = (exactly(&f.text), self.subject_of(&f)?);
            let mut is_open = false;
            for o in open.iter().filter(|o| exactly(&o.text) == words) {
                is_open |= self.subject_of(o)?.is(&subject);
            }
            if !is_open {
                private.insert(words);
            }
        }
        Ok(private)
    }
    /// Whether the page has a private fact here that this text of it calls open.
    pub fn keeps_private(&self, id: u64, text: &Content) -> Result<bool> {
        let private = self.private_on(id)?;
        let mut open = text.facts.iter().filter(|(f, _)| !f.is_private());
        Ok(open.any(|(f, _)| private.contains(&exactly(&f.text))))
    }
    /// The newest commit of this source that is in the store.
    pub fn followed(&self, source: &str) -> Result<Option<String>> {
        let at = self.get::<FollowedTo>(STORE, self.id_of(&["followed", source]))?;
        Ok(at.map(|a| a.commit))
    }
    /// The page that a file is about, as it was before the commit. `moved` are those the commit gives another name.
    fn page_of(
        &self,
        source: &str,
        f: &File,
        moved: &BTreeSet<u64>,
        in_git: bool,
    ) -> Result<Option<u64>> {
        // The save that moved it is here already, and another page may have the older name by now.
        if f.save != 0
            && let Some(p) = self.page_at(source, &f.slug)?
            && self.waits(p)? >= f.save
        {
            return Ok(Some(p));
        }
        if let Some(from) = &f.from
            && let Some(p) = self.page_at(source, from)?
        {
            let row = self.get::<Page>(p, 0)?.unwrap_or_default();
            // What was saved about it stays where it is. The file is another page then.
            if !in_git || !self.stays_out(&row)? {
                return Ok(Some(p));
            }
        }
        let mut all = self.called(source, &f.slug)?;
        all.retain(|(p, _)| !moved.contains(p));
        if let Some(p) = all.iter().find(|c| c.1 == Called::Now) {
            return Ok(Some(p.0));
        }
        // Saved again after it was deleted, it's a new page, unless it's the restored one.
        if !in_git {
            return Ok((self.get::<Page>(f.number, 0)?).map(|_| f.number));
        }
        // Deleted, and the file is back or was never gone: it's the same page. The one that was there last.
        let mut last = None;
        for (p, how) in all {
            let Some(row) = self.get::<Page>(p, 0)? else {
                continue;
            };
            // Another text is another page: that one was private, and this one is open. What a save of ours said is no other one.
            if f.save <= 1
                && row.is_private()
                && let Some(now) = &f.now
                && !now.page.is_private()
                && !self.was_private_text(source, &f.slug, &now.page, &now.body)?
            {
                continue;
            }
            if how == Called::Deleted && !row.words_purged {
                last = last.max(Some((row.updated_lsn, p)));
            } else if f.save != 0 && row.waits > f.save {
                // A newer save gave it another name.
                return Ok(Some(p));
            }
        }
        Ok(last.map(|l| l.1))
    }
    fn waits(&self, page: u64) -> Result<u64> {
        Ok(self.get::<Page>(page, 0)?.map_or(0, |p| p.waits))
    }
    /// The live page that a moved file is put over. A commit can also give that one's file a new name.
    fn put_over(
        &self,
        source: &str,
        f: &File,
        page: u64,
        found: &[Option<u64>],
    ) -> Result<Option<u64>> {
        if f.from.is_none() || f.now.is_none() || f.save != 0 && self.waits(page)? > f.save {
            return Ok(None);
        }
        let there = self.page_at(source, &f.slug)?;
        Ok(there.filter(|p| *p != page && !found.contains(&Some(*p))))
    }
}

fn at_most<'a>(now: &'a Content, cap: &str) -> Cow<'a, Content> {
    let mut now = Cow::Borrowed(now);
    if !cap.is_empty() {
        let c = now.to_mut();
        c.page.trust = lower(&c.page.trust, cap).into();
        for (f, _) in &mut c.facts {
            f.trust = lower(&f.trust, cap).into();
        }
    }
    now
}

impl Writer<'_> {
    /// `None` if the store is at this commit already.
    pub(crate) fn follow(&mut self, c: &Commit, lsn: u64) -> Result<Option<Vec<Followed>>> {
        let at = self.r.followed(&c.source)?;
        if at.as_ref() == Some(&c.id) {
            return Ok(None);
        }
        if let Since::Commit(after) = &c.since
            && at.as_ref() != Some(after)
        {
            let at = at.as_deref().unwrap_or("none");
            return refuse(format!("another_commit: the store is at {at}"));
        }
        let done = self.put_files(&c.source, &c.files, &c.at, true, lsn)?;
        if let Since::Nothing(names) = &c.since {
            let mut gone = Vec::new();
            self.r.scan((0, 0), None, |id, _, p: Page| {
                let is_left = p.source == c.source && p.deleted_at.is_none() && p.waits == 0;
                if is_left && !names.contains(&p.slug) {
                    gone.push(id);
                }
                Ok(true)
            })?;
            for id in gone {
                self.file_gone(id, 0, &c.at, true, lsn)?;
            }
        }
        for a in &c.answers {
            if !self.r.was_answered(&a.request)? {
                self.answer(&a.request, &a.payload, lsn, &a.answer)?;
            }
        }
        let row = FollowedTo {
            source: c.source.clone(),
            commit: c.id.clone(),
        };
        self.put(STORE, self.r.id_of(&["followed", &c.source]), &row)?;
        Ok(Some(done))
    }

    /// The pages of these files become what the files say. `in_git`: that's how they are there. Otherwise it's what save `lsn` is about to put there.
    pub fn put_files(
        &mut self,
        source: &str,
        files: &[File],
        at: &str,
        in_git: bool,
        lsn: u64,
    ) -> Result<Vec<Followed>> {
        let (mut moved, mut names) = (BTreeSet::new(), BTreeSet::new());
        for f in files {
            let is_other = |p: &Page| p.source != source || p.slug != f.slug;
            if !names.insert(&f.slug) || f.now.as_ref().is_some_and(|n| is_other(&n.page)) {
                return refuse(format!("not_one_page_for_each_file: {}", f.slug));
            }
            if let Some(from) = &f.from
                && let Some(p) = self.r.page_at(source, from)?
                && !(in_git && self.r.stays_out(&self.loaded(p)?)?)
            {
                moved.insert(p);
            }
        }
        // Every page is found by the names there were before. The names can be swapped.
        let mut found = Vec::new();
        for f in files {
            found.push(self.r.page_of(source, f, &moved, in_git)?);
        }
        if in_git && files.iter().any(|f| f.from.is_some()) {
            self.only_here()?;
        }
        for (i, f) in files.iter().enumerate() {
            if let Some(page) = found[i]
                && let Some(over) = self.r.put_over(source, f, page, &found)?
            {
                // A private page keeps its name, and what comes there is as private.
                let stays = in_git && self.loaded(over)?.is_private();
                self.file_gone(if stays { page } else { over }, 0, at, in_git, lsn)?;
                if stays {
                    found[i] = Some(over);
                }
            }
        }
        // A source from elsewhere is trusted less than its files say.
        let cap = self
            .r
            .get::<Source>(STORE, self.r.id_of(&["source", source]))?
            .map(|s| s.trust)
            .unwrap_or_default();
        // What a file says is as old as the change that wrote it, not as this store.
        let its = |now: &Content| -> String {
            let last = &now.page.updated_at;
            if last.is_empty() { at } else { last }.to_string()
        };
        let mut done = Vec::new();
        for (f, page) in files.iter().zip(&found) {
            let nothing = Followed {
                page: 0,
                outcome: Outcome::Nothing,
            };
            done.push(match (&f.now, page) {
                (None, Some(p)) => self.file_gone(*p, f.save, at, in_git, lsn)?,
                (None, None) => nothing,
                (Some(now), p) => self.file_is(*p, f, &at_most(now, &cap), &its(now), in_git, lsn)?,
            });
        }
        // Once all pages are there, so that it doesn't matter which comes first.
        for (f, d) in files.iter().zip(&done) {
            if let Some(now) = &f.now
                && matches!(d.outcome, Outcome::AsInGit | Outcome::StaysPrivate)
            {
                self.what_is_on_it(d.page, &at_most(now, &cap), &its(now), lsn)?;
            }
        }
        Ok(done)
    }

    fn file_gone(
        &mut self,
        id: u64,
        save: u64,
        at: &str,
        in_git: bool,
        lsn: u64,
    ) -> Result<Followed> {
        let old = self.loaded(id)?;
        let is = |outcome| Ok(Followed { page: id, outcome });
        if in_git && save != 0 && old.waits > save {
            return is(Outcome::HasNewerSave);
        }
        // It's private, and that's why Git has no file of it.
        if in_git && old.deleted_at.is_none() && self.r.stays_out(&old)? {
            return is(Outcome::Nothing);
        }
        let mut new = Page {
            waits: if in_git { 0 } else { lsn },
            ..old.clone()
        };
        if old.deleted_at.is_some() {
            if in_git {
                self.save_page(id, Some(&old), &new)?;
            }
            return is(Outcome::Nothing);
        }
        if in_git && old.is_private() {
            // Its name still says so when the store is made again.
            self.only_here()?;
        }
        new.deleted_at = Some(at.into());
        new.updated_lsn = lsn;
        self.save_page(id, Some(&old), &new)?;
        is(Outcome::AsInGit)
    }

    /// The page and its text, without what is on it.
    fn file_is(
        &mut self,
        found: Option<u64>,
        f: &File,
        now: &Content,
        at: &str,
        in_git: bool,
        lsn: u64,
    ) -> Result<Followed> {
        let old = found.map_or(Ok(None), |id| self.r.get::<Page>(id, 0))?;
        let there = old.as_ref().filter(|o| o.deleted_at.is_none());
        if let (Some(page), Some(o)) = (found, &old)
            && in_git
            && f.save != 0
            && o.waits > f.save
        {
            self.marked_in_git(page, o, now, f.save, lsn)?;
            return Ok(Followed {
                page,
                outcome: Outcome::HasNewerSave,
            });
        }
        if in_git && !self.r.purged_as(&now.page, &now.body)?.is_empty() {
            // What the page says already was saved again on purpose.
            let body = found.map_or(Ok(None), |id| self.r.get::<Body>(id, 0))?;
            let same = there.is_some_and(|o| (&o.title, &o.slug) == (&now.page.title, &f.slug))
                && body.is_some_and(|b| b.says(&now.body));
            if !same {
                // What it said until now, no file says any more.
                if let Some(id) = found.filter(|_| there.is_some()) {
                    self.file_gone(id, f.save, at, in_git, lsn)?;
                }
                if now.page.is_private() {
                    // The mark counts for whatever the file says next.
                    self.stays_private(&now.page.source, &f.slug)?;
                    self.only_here()?;
                }
                return Ok(Followed {
                    page: 0,
                    outcome: Outcome::WasPurged,
                });
            }
        }
        let mut other_names = old.as_ref().map_or(Vec::new(), |o| o.other_names.clone());
        if let Some(o) = old.as_ref().filter(|o| o.slug != f.slug) {
            other_names.retain(|n| n.slug != o.slug && n.slug != f.slug);
            other_names.push(OtherName {
                slug: o.slug.clone(),
                moved: true,
            });
        }
        let page = Page {
            other_names,
            waits: if in_git { 0 } else { lsn },
            ..now.page.clone()
        };
        let there = match found {
            Some(id) => (id, old),
            None => (self.number_for(f.number)?, None),
        };
        let (page, new) = self.put_text(there, &page, &now.body, &now.chunks, at, lsn)?;
        let outcome = if new.is_private() && !now.page.is_private() {
            self.only_here()?;
            Outcome::StaysPrivate
        } else {
            Outcome::AsInGit
        };
        Ok(Followed { page, outcome })
    }

    /// A newer save waits, so the page stays as that has it. What Git's file says is private is so from now on, unless the save is what opened it.
    fn marked_in_git(
        &mut self,
        id: u64,
        row: &Page,
        now: &Content,
        save: u64,
        lsn: u64,
    ) -> Result<()> {
        if now.page.is_private() && !row.is_private() && row.opened <= save {
            let mut new = Page {
                updated_lsn: lsn,
                ..row.clone()
            };
            stay_private(&mut new);
            self.save_page(id, Some(row), &new)?;
        }
        let mut had = BTreeMap::new();
        for fact in self.r.facts_of(id)? {
            if let Some(f) = self.r.get::<Fact>(fact, 0)?.filter(|f| f.page == id) {
                had.insert(fact, f);
            }
        }
        let mut hides = false;
        let are = self.r.rows_are(&row.source, &now.facts, &had)?;
        for ((said, _), fact) in now.facts.iter().zip(are) {
            // One with another number can be from the save that waits.
            let is = |f: &Fact| row_num(&f.kept).is_none_or(|n| Some(n) == row_num(&said.kept));
            if let Some(fact) = fact.filter(|_| said.is_private())
                && let Some(f) = had.remove(&fact).filter(|f| !f.is_private() && is(f))
            {
                let new = Fact {
                    visibility: "private".into(),
                    updated_lsn: lsn,
                    ..f
                };
                self.put(fact, 0, &new)?;
                hides = true;
            }
        }
        if hides {
            self.hide_kept(id, lsn)?;
        }
        Ok(())
    }
    /// A fact that is private here can be open in the page's file. Then its line is in nothing that others get of the page.
    pub(crate) fn hide_kept(&mut self, id: u64, lsn: u64) -> Result<()> {
        let row = self.loaded(id)?;
        let private = self.r.private_on(id)?;
        // Its owner finds all of it.
        if row.is_private() || private.is_empty() {
            return Ok(());
        }
        self.hide_in_versions(id, &row, &private)?;
        let body = self.r.get::<Body>(id, 0)?.unwrap_or_default();
        let is_private = |claim: &str| private.contains(&exactly(claim));
        let shown = self.still_open(&row, &body, &is_private);
        if self.pages.is_some() {
            self.put_entries(id, &row, &shown.entries)?;
        }
        let body = Body {
            open: Some(shown.open),
            ..body
        };
        self.put(id, 0, &body)?;
        self.put_chunks(id, &shown.chunks)?;
        let new = Page {
            updated_lsn: lsn,
            text_lsn: lsn,
            ..row.clone()
        };
        self.save_page(id, Some(&row), &new)?;
        self.put_links(id, &new, &shown.links)
    }
    /// What others get of a text without these claims. What they didn't get of it before, such as somebody's own takes in a copied page, they don't get now.
    pub(crate) fn still_open(&self, row: &Page, body: &Body, is_private: &dyn Fn(&str) -> bool) -> Shown {
        let (truth, timeline) = body.open.clone().unwrap_or_else(|| {
            let Body {
                truth, timeline, ..
            } = body.clone();
            (truth, timeline)
        });
        let body = Body {
            truth,
            timeline,
            open: None,
        };
        let shown = self.pages.as_ref();
        let shown = shown.map(|p| p.without(row, &body, is_private));
        shown.unwrap_or_default()
    }
    /// What the page said before can have the claim as an open one.
    fn hide_in_versions(&mut self, id: u64, row: &Page, private: &BTreeSet<String>) -> Result<()> {
        let is_private = |claim: &str| private.contains(&exactly(claim));
        for (n, v) in self.r.children::<Version>(id)? {
            let body = Body {
                truth: v.truth.clone(),
                timeline: v.timeline.clone(),
                open: v.open.clone(),
            };
            let open = Some(self.still_open(row, &body, &is_private).open);
            if open != v.open {
                self.put(id, n, &Version { open, ..v })?;
            }
        }
        Ok(())
    }

    fn what_is_on_it(&mut self, page: u64, now: &Content, at: &str, lsn: u64) -> Result<()> {
        let row = self.loaded(page)?;
        self.put_links(page, &row, &now.links)?;
        self.put_entries(page, &row, &now.entries)?;
        if let Some(takes) = &now.takes {
            self.put_takes(page, &row, takes, lsn)?;
        }
        self.facts_in_file(page, &row, now, at, lsn)
    }
    /// A fact that is there already keeps its number, also if it was saved before the file had it. A file doesn't say when a fact was written, so a new one
    /// is from `at`, when the file was last changed.
    fn facts_in_file(
        &mut self,
        page: u64,
        row: &Page,
        now: &Content,
        at: &str,
        lsn: u64,
    ) -> Result<()> {
        let mut had = BTreeMap::new();
        for id in self.r.facts_of(page)? {
            if let Some(f) = self.r.get::<Fact>(id, 0)?.filter(|f| f.page == page) {
                had.insert(id, f);
            }
        }
        let (mut rows, mut replaced, mut hides) = (BTreeMap::new(), Vec::new(), false);
        let mut closed = BTreeSet::new();
        let facts = &now.facts;
        let are = self.r.rows_are(&row.source, facts, &had)?;
        let are = are.into_iter().map(|id| Some((id?, had.remove(&id?)?)));
        let are: Vec<_> = are.collect();
        // Rows that were private and that somebody opened by hand. Nothing tells their words from the same ones in another row, so those are closed too.
        let opened = facts.iter().zip(&are).filter(|(row, _)| !row.0.is_private());
        let opened = opened.filter_map(|(_, f)| f.as_ref().filter(|f| f.1.is_private()));
        let opened: BTreeSet<_> = opened.map(|f| f.0).collect();
        // One that another row says too can be opened as well, since that isn't among these.
        let twice: BTreeSet<_> = now.merged.iter().map(|m| Some(m.2)).collect();
        let mut news = Vec::new();
        for ((fact, about), found) in facts.iter().zip(&are) {
            let fact = Fact {
                source: row.source.clone(),
                in_file: true,
                superseded_by: 0,
                created_at: at.into(),
                ..fact.clone()
            };
            let on = Some((&*row.slug, page));
            // A private row can have been opened by hand and given another number.
            let was = |id: u64, f: &Fact| {
                let any = found.is_none() || twice.contains(&row_num(&fact.kept));
                opened.contains(&id) || any && f.in_file && had.contains_key(&id)
            };
            let new = self.as_saved(&fact, on, about.as_deref(), &was)?;
            if new.is_private() && !fact.is_private() {
                let subject = self.r.subject_said(&fact, about.as_deref())?;
                for k in self.r.private_words(&new.source, &subject, &new.text) {
                    self.note_once(&k, lsn.max(1))?;
                }
                self.only_here()?;
                hides = true;
            }
            news.push(new);
        }
        let open = facts.iter().filter(|f| !f.0.is_private());
        let open: BTreeSet<_> = open.map(|f| exactly(&f.0.text)).collect();
        for (((fact, about), found), mut new) in facts.iter().zip(are).zip(news) {
            let by = fact.superseded_by;
            let print = print_of(fact)?;
            let on = Some((&*row.slug, page));
            // Also what comes before the row that was opened.
            if hides && !new.is_private() {
                new = self.as_saved(&new, on, about.as_deref(), &|_, _| false)?;
            }
            let words = exactly(&new.text);
            // A new private row is no reason to take the words of somebody who says them for everybody out of the older texts.
            let was_closed = match &found {
                Some((_, f)) => f.is_private(),
                None => open.contains(&words),
            };
            if new.is_private() && !was_closed {
                closed.insert(words.clone());
            }
            let id = match &found {
                Some((id, _)) => *id,
                None => match self.save_fact(&new, on, about.as_deref(), &[], lsn) {
                    // The file still has it.
                    Err(Error::Refused(why)) if why == "fact_withdrawn" => continue,
                    done => done?,
                },
            };
            if let Some(n) = new.kept["row_num"].as_u64() {
                rows.insert(n, id);
            }
            // The file says of it what it said when it was copied, but for a reason to forget it. That isn't in the print.
            if let Some((id, old)) = &found
                && still_says(&old.kept, &print)
            {
                let mut now = old.clone();
                if new.is_private() && !old.is_private() {
                    now.visibility = new.visibility;
                }
                if fact.says_forgotten() && !old.says_forgotten() {
                    now.kept["context"] = fact.kept["context"].clone();
                }
                if now != *old {
                    now.updated_lsn = lsn;
                    self.put(*id, 0, &now)?;
                }
                continue;
            }
            // Somebody saved an older text, from before it was forgotten.
            if let Some((_, old)) = &found
                && !old.expired_at.is_empty()
                && new.expired_at.is_empty()
                && self.r.is_withdrawn(&Fact { visibility: fact.visibility.clone(), ..old.clone() })?
            {
                continue;
            }
            if by != 0 {
                replaced.push((id, by));
            }
            let Some((id, old)) = found else { continue };
            let mut new = Fact {
                page: old.page,
                about: old.about,
                about_name: old.about_name.clone(),
                on: old.on.clone(),
                subject: old.subject.clone(),
                superseded_by: if by == 0 && new.expired_at.is_empty() {
                    0
                } else {
                    old.superseded_by
                },
                taken_from: old.taken_from.clone(),
                created_at: old.created_at.clone(),
                updated_lsn: old.updated_lsn,
                ..new
            };
            if new.kept.is_null() {
                new.kept.clone_from(&old.kept);
            } else if is_copied(&old.kept) {
                keep_copied(&mut new.kept, &old.kept);
                new.created_at.clone_from(&old.created_at);
            }
            if new != old {
                new.updated_lsn = lsn;
                self.put(id, 0, &new)?;
            }
        }
        for (id, _) in had.iter().filter(|(_, f)| f.in_file) {
            self.drop_fact(*id)?;
        }
        for (id, by) in replaced {
            if let (Some(by), Some(f)) = (rows.get(&by), self.r.get::<Fact>(id, 0)?)
                && *by != f.superseded_by
            {
                let new = Fact {
                    superseded_by: *by,
                    updated_lsn: lsn,
                    ..f
                };
                self.put(id, 0, &new)?;
            }
        }
        if hides {
            self.hide_kept(page, lsn)?;
        }
        if !closed.is_empty() {
            self.hide_in_versions(page, row, &closed)?;
        }
        Ok(())
    }
}
