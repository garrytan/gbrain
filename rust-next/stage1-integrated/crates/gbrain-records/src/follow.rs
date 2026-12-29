//! Following Git: one commit changes the rows of the files it changed, all at once, and is noted in the same transaction.
//!
//! GBrain's own saves are here before Git has them. `Page::waits` says so. Their commit then finds the rows as they are to be. A commit from outside
//! replaces them, because Git's version counts.

use crate::change::stay_private;
use crate::facts::{Subject, exactly, fingerprint};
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

/// Whom the rows with some words are about, and which of them are private.
#[derive(Default)]
struct Said(BTreeMap<(String, bool), Vec<Subject>>);
impl Said {
    fn add(&mut self, f: &Fact, about: Subject) {
        let key = (fingerprint(&f.text), f.is_private());
        self.0.entry(key).or_default().push(about);
    }
    fn count(&self, text: &str, about: &Subject, private: bool) -> usize {
        let all = self.0.get(&(fingerprint(text), private));
        all.map_or(0, |all| all.iter().filter(|s| s.is(about)).count())
    }
    fn has_more(&self, than: &Self, text: &str, about: &Subject, private: bool) -> bool {
        self.count(text, about, private) > than.count(text, about, private)
    }
}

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
    /// For a new page, the number it had in another source. 0 if there is none.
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
    /// The rows of a file.
    fn said_by(&self, page: &Page, facts: &[(Fact, Option<String>)]) -> Result<Said> {
        let mut all = Said::default();
        for (f, about) in facts {
            let f = Fact {
                source: page.source.clone(),
                ..f.clone()
            };
            all.add(&f, self.subject_said(&f, about.as_deref())?);
        }
        Ok(all)
    }
    /// The rows that the page's file had until now.
    fn said_on(&self, page: u64) -> Result<Said> {
        let mut all = Said::default();
        for id in self.facts_of(page)? {
            if let Some(f) = self.get::<Fact>(id, 0)?
                && f.page == page
                && f.in_file
            {
                all.add(&f, self.subject_of(&f)?);
            }
        }
        Ok(all)
    }
    /// What is private on this page and isn't said there for everybody as well.
    pub(crate) fn private_on(&self, id: u64) -> Result<BTreeSet<String>> {
        let all = self.facts_of(id)?.into_iter();
        let all = all.filter_map(|f| self.get::<Fact>(f, 0).transpose());
        let all = all.collect::<Result<Vec<_>>>()?.into_iter();
        let (closed, open): (Vec<_>, Vec<_>) =
            (all.filter(|f| f.page == id)).partition(Fact::is_private);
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
        // Saved again after it was deleted, it's a new page.
        if !in_git {
            return Ok(None);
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
                (Some(now), p) => {
                    self.file_is(*p, f, &at_most(now, &cap), &its(now), in_git, lsn)?
                }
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
        let (said, had) = (self.r.said_by(row, &now.facts)?, self.r.said_on(id)?);
        let mut hides = false;
        for fact in self.r.facts_of(id)? {
            if let Some(f) = self.r.get::<Fact>(fact, 0)?
                && f.page == id
                && !f.is_private()
                // One that is private here already is the one that Git means.
                && said.has_more(&had, &f.text, &self.r.subject_of(&f)?, true)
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
    pub(crate) fn still_open(
        &self,
        row: &Page,
        body: &Body,
        is_private: &dyn Fn(&str) -> bool,
    ) -> Shown {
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
        self.facts_in_file(page, &row, &now.facts, at, lsn)
    }
    /// A fact that is there already keeps its number, also if it was saved before the file had it. A file doesn't say when a fact was written, so a new one
    /// is from `at`, when the file was last changed.
    fn facts_in_file(
        &mut self,
        page: u64,
        row: &Page,
        facts: &[(Fact, Option<String>)],
        at: &str,
        lsn: u64,
    ) -> Result<()> {
        let mut had = BTreeMap::new();
        let mut saying = BTreeMap::<_, Vec<_>>::new();
        for id in self.r.facts_of(page)? {
            if let Some(f) = self.r.get::<Fact>(id, 0)?.filter(|f| f.page == page) {
                saying.entry(exactly(&f.text)).or_default().push(id);
                had.insert(id, f);
            }
        }
        let (mut rows, mut replaced, mut hides) = (BTreeMap::new(), Vec::new(), false);
        let mut closed = BTreeSet::new();
        let (said, were) = (self.r.said_by(row, facts)?, self.r.said_on(page)?);
        for (fact, about) in facts {
            let by = fact.superseded_by;
            let print = print_of(fact)?;
            let fact = Fact {
                source: row.source.clone(),
                in_file: true,
                superseded_by: 0,
                created_at: at.into(),
                ..fact.clone()
            };
            let on = Some((&*row.slug, page));
            let subject = self.r.subject_said(&fact, about.as_deref())?;
            // A row that the file has no more was changed by hand. One that it still has isn't this one.
            let [was_open, was_private] =
                [false, true].map(|p| were.has_more(&said, &fact.text, &subject, p));
            let was_row = |f: &Fact| was_private && f.page == page && f.in_file;
            let new = self.as_saved(&fact, on, about.as_deref(), &was_row)?;
            let words = exactly(&new.text);
            if new.is_private() && !fact.is_private() {
                for k in self.r.private_words(&new.source, &subject, &new.text) {
                    self.note_once(&k, lsn.max(1))?;
                }
                self.only_here()?;
                hides = true;
            }
            // A copied row is the one with its number. What isn't in the file stays beside it, or it would go with this one.
            let number = row_num(&fact.kept);
            let mut same = None;
            for id in saying.get(&words).into_iter().flatten() {
                let Some(f) = had.get(id) else { continue };
                let is_copied = is_copied(&f.kept);
                let is_another = match row_num(&f.kept).filter(|_| is_copied) {
                    _ if is_copied && !f.in_file => true,
                    Some(n) => Some(n) != number,
                    None => false,
                };
                let changes = f.is_private() != new.is_private();
                let can = if f.is_private() {
                    was_private
                } else {
                    was_open
                };
                let is_another = is_another || changes && !can;
                if !is_another && self.r.subject_of(f)?.is(&subject) {
                    let order = (changes, !is_copied || !still_says(&f.kept, &print), *id);
                    same = Some(same.map_or(order, |s: (bool, bool, u64)| s.min(order)));
                }
            }
            let same = same.map(|s| s.2);
            let found = same.and_then(|id| Some((id, had.remove(&id)?)));
            // A new private row is no reason to take the words of somebody who says them for everybody out of the older texts.
            let was_closed = match &found {
                Some((_, f)) => f.is_private(),
                None => said.count(&fact.text, &subject, false) > 0,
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
            // The file says of it what it said when it was copied.
            if let Some((id, old)) = &found
                && still_says(&old.kept, &print)
            {
                if new.is_private() && !old.is_private() {
                    let new = Fact {
                        visibility: new.visibility,
                        updated_lsn: lsn,
                        ..old.clone()
                    };
                    self.put(*id, 0, &new)?;
                }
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
