//! Makes the store of a brain that follows Git: a new one, one whose store is gone, or one from a copy of `beside`.
//!
//! Its repositories give the pages, `beside` and the log all the rest. Until all of it is there, the store opens in no other way. Cut short, it starts
//! again from nothing, because `beside` and the log stay as they were until the end.

use crate::beside::{AllWaiting, Beside, NAME, RESTORED_AS, can_land, opens, took};
use crate::disk::open_private;
use crate::engine::{Logged, Options, apply_again};
use crate::files::{self, Head, OnDisk, Pages};
use crate::log::{self, Log};
use crate::rows::{Change, PrivateTexts, Saving};
use crate::store::{New, Result, Store, Writer, hex, random, refuse, rows_in};
use gbrain_git::InGit;
use redb::Durability;
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub struct Rebuild {
    store: Store,
    pages: Arc<dyn Pages>,
    dir: PathBuf,
    beside: Beside,
    /// What came after that, but for the saves that wait.
    later: Vec<Logged>,
    waiting: AllWaiting,
    /// Files whose names pages have that wait, or had. Git had them later, so they are read last.
    later_files: Vec<(String, Vec<OnDisk>, String)>,
    /// What was private before Git was read under the names that saves have opened: their files are private until it's known that Git has the save.
    opened: Vec<PrivateTexts>,
    /// Whether there was a brain.
    pub was_there: bool,
}

fn put(all: &mut Vec<Logged>, bodies: Vec<log::Logged>) -> Result<()> {
    for (_, body) in bodies {
        all.extend(serde_json::from_slice::<Vec<Logged>>(&body)?);
    }
    Ok(())
}

impl Rebuild {
    /// Whether there is a store, whole or not.
    pub fn has_store(dir: &Path) -> bool {
        rows_in(dir).exists()
    }
    /// `None` if the store is whole.
    pub fn begin(dir: &Path, o: &Options) -> Result<Option<Self>> {
        let Some(pages) = o.pages.clone() else {
            return refuse("no_files_here: this brain doesn't follow Git");
        };
        if rows_in(dir).exists() {
            if !Store::is_begun(dir, o.cache_bytes)? {
                return Ok(None);
            }
            std::fs::remove_file(rows_in(dir))?;
        }
        let there = Beside::read(&dir.join(NAME))?;
        let logs = log::FILES.iter().filter(|f| dir.join(f).exists()).count();
        let was_there = there.as_ref().is_some_and(|b| !b.begun);
        std::fs::create_dir_all(dir)?;
        let beside = match (there, logs) {
            (Some(b), n) if b.begun || n == 2 => b,
            (None, 0) => {
                let mut b = Beside::new(u128::from_be_bytes(random()?), random()?);
                b.begun = true;
                b.write(&dir.join(NAME), &o.io)?;
                b
            }
            (Some(_), _) => {
                return refuse(format!(
                    "log_missing: {} has a brain without its log, and the last saves may be only there. Put saves-a and saves-b back, or go on without them: `gbrain-engine restore` makes the brain in an empty folder from the repositories and this {NAME}, or a newer backup",
                    dir.display()
                ));
            }
            (None, _) => {
                return refuse(format!(
                    "{NAME}_missing: {} has a brain's log without it. Put it back, or make the brain in an empty folder from a backup with `gbrain-engine restore`",
                    dir.display()
                ));
            }
        };
        let (log, bodies) = Log::open(
            dir,
            beside.brain()?,
            beside.applied,
            o.log_bytes,
            o.io.clone(),
        )?;
        drop(log);
        let applied = bodies.last().map_or(beside.applied, |b| b.0);
        let mut later = Vec::new();
        put(&mut later, bodies)?;
        let new = New {
            brain: beside.brain()?,
            salt: beside.salt(),
            applied,
        };
        // How far a source is trusted counts for what is read from it, so that has to be the newest.
        let mut sources = beside.sources.clone();
        for (_, _, c) in &later {
            let Change::PutSource(s) = c else { continue };
            match sources.iter_mut().find(|old| old.id == s.id) {
                Some(old) => old.trust.clone_from(&s.trust),
                None => sources.push(s.clone()),
            }
        }
        // What waits is as later saves left it. The rest doesn't depend on that.
        let (mut waiting, mut n) = (beside.waiting.clone(), u64::MAX / 2);
        for (_, at, c) in &later {
            n += 1;
            if let Change::Save(s) = c {
                took(&mut waiting, n, *at, s.clone());
            }
        }
        let mut store = Store::rebuild(dir, o.cache_bytes, o.io.clone(), &new)?;
        store.pages = Some(pages.clone());
        let mut opened = Vec::new();
        store.write(Durability::Immediate, |w| {
            w.apply(&Change::PutSettings(beside.settings.clone()), applied, 0)?;
            // First, so that nobody is in before it's known whose a source is.
            for s in &sources {
                w.apply(&Change::PutSource(s.clone()), applied, 0)?;
            }
            for m in &beside.members {
                w.apply(&Change::PutMember(m.clone()), applied, 0)?;
            }
            w.refuse_again(&beside.refused)?;
            w.names_again(&beside.names)?;
            w.private_texts_again(&beside.private_texts)?;
            // Git may have a file under the name before or after a save that waits.
            let moves = waiting.values().flat_map(|v| {
                let s = &v.saving;
                let of = |f: &gbrain_git::File| {
                    let from = pages.slug(f.from.as_ref()?)?;
                    Some((s.source.clone(), from, pages.slug(&f.path)?))
                };
                s.save.files.iter().filter_map(of).collect::<Vec<_>>()
            });
            let moves: Vec<_> = moves.collect();
            for (source, from, to) in moves.iter().rev() {
                w.has_names_of(source, from, to)?;
            }
            for (source, from, to) in &moves {
                w.has_names_of(source, to, from)?;
            }
            for (_, _, c) in &later {
                let Change::Save(s) = c else { continue };
                let said = files::read(&*pages, &s.source, &files::on_disk(s));
                let said = said.iter().filter_map(|r| match &r.now {
                    Some(Ok(t)) => Some((&r.path, &t.content)),
                    _ => None,
                });
                for (path, now) in said.clone().filter(|_| !s.undone) {
                    if let Some(slug) = pages.slug(path).filter(|_| s.private.contains(path)) {
                        w.said_in_private(&s.source, &slug, &now.page, &now.body)?;
                        let from = s.moved_from.as_ref();
                        if let Some((source, was)) =
                            from.and_then(|(s, p)| Some((s, pages.slug(p)?)))
                        {
                            w.private_texts_go((source, &was), (&s.source, &slug))?;
                        }
                    }
                }
                // What was opened or purged since isn't kept private any more. A page that went to another source leaves its name as it was.
                let opens = s.opens.iter().filter(|_| s.after.is_empty());
                for slug in opens.chain(&s.purges).filter_map(|p| pages.slug(p)) {
                    w.may_open(&s.source, &slug)?;
                }
                for (path, now) in said.filter(|(p, _)| s.after.is_empty() && s.opens.contains(p)) {
                    if let Some(slug) = pages.slug(path) {
                        w.opened_text(&s.source, &slug, &now.page, &now.body)?;
                    }
                }
            }
            for source in waiting.values().map(|w| &w.saving.source) {
                for slug in opens(&waiting, source).iter().filter_map(|p| pages.slug(p)) {
                    opened.push(w.private_texts_now(source, &slug)?);
                }
            }
            // Git's text is private until it has the save that opens it.
            for source in waiting.values().map(|w| &w.saving.source) {
                for slug in opens(&waiting, source).iter().filter_map(|p| pages.slug(p)) {
                    w.stays_private(source, &slug)?;
                }
            }
            // Words that were purged and then saved again on purpose may be in Git by now.
            let mut purged = BTreeSet::new();
            for (_, _, c) in later.iter().rev() {
                let Change::Save(s) = c else { continue };
                // Nobody said those again.
                let said = if s.undone {
                    Vec::new()
                } else {
                    files::on_disk(s)
                };
                for r in files::read(&*pages, &s.source, &said) {
                    if let Some(Ok(t)) = r.now
                        && !purged.contains(&(s.source.clone(), r.path))
                    {
                        w.said_again(&t.content)?;
                    }
                }
                purged.extend(s.purges.iter().map(|p| (s.source.clone(), p.clone())));
            }
            Ok(())
        })?;
        Ok(Some(Self {
            store,
            pages,
            dir: dir.into(),
            beside,
            later,
            waiting,
            later_files: Vec::new(),
            opened,
            was_there,
        }))
    }

    /// A copy that `Engine::copy_beside` made, put into an empty folder. `begin` does the rest.
    pub fn from_copy(copy: &Path, dir: &Path, o: &Options) -> Result<()> {
        if rows_in(dir).exists() || dir.join(NAME).exists() {
            return refuse("a_brain_is_there: restore into an empty folder");
        }
        let Some(b) = Beside::read(copy)? else {
            return refuse(format!("no_copy: {} isn't there", copy.display()));
        };
        std::fs::create_dir_all(dir)?;
        let io = o.io.clone();
        // Its log first, empty. A folder with a log and without the rest is no brain yet.
        drop(Log::open(dir, b.brain()?, b.applied, o.log_bytes, io)?);
        let line = open_private(&dir.join(RESTORED_AS))?;
        o.io.write(&line, 0, hex(&random::<16>()?).as_bytes())?;
        o.io.sync_all(&line)?;
        b.write(&dir.join(NAME), &o.io)
    }

    /// The sources that saves were made in, for a host that has lost its own list.
    pub fn sources(&self) -> Vec<String> {
        let waiting = self.waiting.values().map(|w| &w.saving.source);
        let later = self.later.iter().filter_map(|l| match &l.2 {
            Change::Save(s) => Some(&s.source),
            _ => None,
        });
        let known = self.beside.sources.iter().map(|s| &s.id);
        let all: BTreeSet<_> = known.chain(waiting).chain(later).collect();
        all.into_iter().cloned().collect()
    }

    /// The saves that wait.
    pub fn waiting(&self) -> &AllWaiting {
        &self.waiting
    }
    /// Whether this file is private, or says what a private page of its name has said.
    pub fn is_private(&self, source: &str, path: &str, text: &[u8]) -> Result<bool> {
        let (slug, read) = (self.pages.slug(path), self.pages.read(source, path, text));
        let (Some(slug), Ok(Some(t))) = (slug, read) else {
            return Ok(false);
        };
        let (page, body) = (&t.content.page, &t.content.body);
        let v = self.store.snapshot()?;
        let was = v.unchecked().was_private_text(source, &slug, page, body)?;
        Ok(was || page.is_private())
    }
    /// Some of the files of a source, in the order of their paths, before `follow` with a head that has none of its own. `later`: those that are read once
    /// the saves that wait are there.
    pub fn put(
        &mut self,
        source: &str,
        mut files: Vec<OnDisk>,
        at: &str,
        later: &BTreeSet<String>,
    ) -> Result<()> {
        let ours =
            (self.waiting.values()).filter(|w| w.held.is_none() && w.saving.source == source);
        let ours = ours.flat_map(|w| &w.saving.save.files);
        let names: BTreeMap<String, &String> = ours
            .filter(|f| f.bytes.is_some())
            .filter_map(|f| Some((self.pages.slug(&f.path)?, &f.path)))
            .collect();
        let has_other = |f: &mut OnDisk| {
            let slug = self.pages.slug(&f.path);
            later.contains(&f.path)
                || slug.is_some_and(|s| names.get(&s).is_some_and(|p| **p != f.path))
        };
        let last: Vec<OnDisk> = files.extract_if(.., has_other).collect();
        if !last.is_empty() {
            self.later_files.push((source.into(), last, at.into()));
        }
        self.read(source, &files, at)
    }
    fn read(&self, source: &str, files: &[OnDisk], at: &str) -> Result<()> {
        let read = files::read(&*self.pages, source, files);
        self.store
            .with_git(|w, lsn| w.read_files(source, read, |_| 0, at, lsn).map(Some))?;
        Ok(())
    }
    pub fn follow(&self, h: &mut Head) -> Result<()> {
        let can = |i: &InGit| can_land(&self.waiting, &h.source, i);
        h.saves.retain(can);
        let h = &*h;
        let read = files::read(&*self.pages, &h.source, &h.files);
        self.store
            .with_git(|w, lsn| w.follow_head(h, read, |_| 0, &*self.pages, lsn))?;
        Ok(())
    }

    /// See `Reader::withdrawn_from_nobody`.
    pub fn withdrawn_from_nobody(&self, source: &str) -> Result<BTreeSet<String>> {
        let v = self.store.snapshot()?;
        v.unchecked().withdrawn_from_nobody(source)
    }
    /// Pages that had other names before: what they are called, and what they were.
    pub fn were_called(&self, source: &str, all: &[(String, String)]) -> Result<()> {
        self.store.write(Durability::None, |w| {
            let mut all = all.iter();
            all.try_for_each(|(now, was)| w.has_names_of(source, now, was))
        })
    }
    /// All that Git doesn't have. The brain is whole afterwards.
    pub fn finish(mut self) -> Result<()> {
        for (request, at, change) in std::mem::take(&mut self.later) {
            match change {
                Change::Save(s) if s.save.files.is_empty() => {
                    let again = |w: &mut Writer| w.answers_again(&s);
                    self.store.write(Durability::None, again)?;
                }
                Change::Save(_) => {}
                change => apply(&self.store, &(request, at, change))?,
            }
        }
        // The old file of a page that went to another source is gone from Git, unless the save that takes it away waits. One that is there is another page.
        let mut takes = BTreeSet::new();
        for w in self.waiting.values().filter(|w| w.held.is_none()) {
            let v = self.store.snapshot()?;
            if !v.unchecked().was_answered(&w.saving.save.id)? {
                takes.insert(w.saving.after.clone());
            }
        }
        for w in self.waiting.values_mut() {
            if w.saving.moved_from.is_some() && !takes.contains(&w.saving.save.id) {
                Arc::make_mut(&mut w.saving).moved_from = None;
            }
        }
        let mut waiting = AllWaiting::new();
        for w in std::mem::take(&mut self.waiting).into_values() {
            let id = w.saving.save.id.clone();
            if self.store.snapshot()?.unchecked().was_answered(&id)? {
                // Git has it.
                let again = |x: &mut Writer| x.opens_again(&w.saving, &*self.pages, &self.opened);
                self.store.write(Durability::None, again)?;
                continue;
            }
            if let Some(why) = w.held {
                let again = |x: &mut Writer| x.holds_again(&w.saving, why);
                self.store.write(Durability::None, again)?;
            } else {
                let change = Change::Save(Saving::clone(&w.saving));
                apply(&self.store, &(Some(id), w.at, change))?;
            }
            waiting.insert(self.store.snapshot()?.applied, w);
        }
        for (source, files, at) in std::mem::take(&mut self.later_files) {
            self.read(&source, &files, &at)?;
        }
        // First in the store's file, then beside it, and only then it's whole.
        self.store.write(Durability::Immediate, |_| Ok(()))?;
        Beside::of(&self.store, || waiting)?.write(&self.dir.join(NAME), &self.store.io)?;
        self.store.write(Durability::Immediate, |w| w.whole())?;
        Ok(())
    }
}
fn apply(store: &Store, one: &Logged) -> Result<()> {
    store.write(Durability::None, |w| apply_again(w, one))
}
