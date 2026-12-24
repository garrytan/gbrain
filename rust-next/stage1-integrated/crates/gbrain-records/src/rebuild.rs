//! Makes the store of a brain that follows Git: a new one, one whose store is gone, or one from a copy of `beside`.
//!
//! Its repositories give the pages, `beside` and the log all the rest. Until all of it is there, the store opens in no other way. Cut short, it starts
//! again from nothing, because `beside` and the log stay as they were until the end.

use crate::beside::{AllWaiting, Beside, NAME, can_land, took};
use crate::engine::{Logged, Options, apply_again};
use crate::files::{self, Head, OnDisk, Pages};
use crate::log::{self, Log};
use crate::rows::{Change, Saving};
use crate::store::{New, Result, Store, Writer, random, refuse, rows_in};
use redb::Durability;
use std::collections::BTreeSet;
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
    /// The sources that are for one person alone.
    private: BTreeSet<String>,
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
                    "log_missing: {} has a brain without its log, and the last saves may be only there. Put saves-a and saves-b back, or go on without them by restoring {NAME} into an empty folder",
                    dir.display()
                ));
            }
            (None, _) => {
                return refuse(format!(
                    "{NAME}_missing: {} has a brain's log without it. Put it back, or restore a copy into an empty folder",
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
        let private = beside.sources.iter().filter(|s| !s.private_to.is_empty());
        let mut private: BTreeSet<String> = private.map(|s| s.id.clone()).collect();
        // What waits is as later saves left it. The rest doesn't depend on that.
        let (mut waiting, mut n) = (beside.waiting.clone(), u64::MAX / 2);
        for (_, at, c) in &later {
            n += 1;
            match c {
                Change::Save(s) => took(&mut waiting, n, *at, s.clone()),
                Change::PutSource(s) if !s.private_to.is_empty() => {
                    private.insert(s.id.clone());
                }
                Change::OpenPrivateSource { source } => {
                    private.remove(source);
                }
                _ => {}
            }
        }
        let mut store = Store::rebuild(dir, o.cache_bytes, o.io.clone(), &new)?;
        store.pages = Some(pages.clone());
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
            // Words that were purged and then saved again on purpose may be in Git by now.
            let mut purged = BTreeSet::new();
            for (_, _, c) in later.iter().rev() {
                let Change::Save(s) = c else { continue };
                for r in files::read(&*pages, &s.source, &files::on_disk(s)) {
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
            private,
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

    /// Some of the files of a source, in the order of their paths, before `follow` with a head that has none of its own.
    pub fn put(&self, source: &str, files: &[OnDisk], at: &str) -> Result<()> {
        let read = files::read(&*self.pages, source, files);
        self.store
            .with_git(|w, lsn| w.read_files(source, read, |_| 0, at, lsn).map(Some))?;
        Ok(())
    }
    pub fn follow(&self, h: &mut Head) -> Result<()> {
        let can = |id: &str| can_land(&self.waiting, &h.source, id, &self.private);
        h.saves.retain(|s| can(&s.id));
        let h = &*h;
        let read = files::read(&*self.pages, &h.source, &h.files);
        self.store
            .with_git(|w, lsn| w.follow_head(h, read, |_| 0, &*self.pages, lsn))?;
        Ok(())
    }

    /// All that Git doesn't have. The brain is whole afterwards.
    pub fn finish(self) -> Result<()> {
        for (_, at, change) in self.later {
            match change {
                Change::Save(s) if s.save.files.is_empty() => {
                    let again = |w: &mut Writer| w.answers_again(&s);
                    self.store.write(Durability::None, again)?;
                }
                Change::Save(_) => {}
                change => apply(&self.store, &(None, at, change))?,
            }
        }
        let mut waiting = AllWaiting::new();
        for w in self.waiting.into_values() {
            let id = w.saving.save.id.clone();
            if self.store.snapshot()?.unchecked().was_answered(&id)? {
                // Git has it.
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
