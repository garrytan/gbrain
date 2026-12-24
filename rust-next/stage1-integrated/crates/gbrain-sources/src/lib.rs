//! A brain whose pages are files in Git repositories, one for each source.
//!
//! A save is confirmed once it's on disk in the store's log, and everybody reads it from then on. Within seconds it's committed under the name of
//! whoever made it. The store follows what others commit, and is made again from the repositories and the small file beside it if it's gone.
#![forbid(unsafe_code)]

mod moves;
mod work;

pub use moves::Move;

use gbrain_git::{Base, Bytes, Remote, Repo, Save, Step, Who};
use gbrain_records::access::Access;
use gbrain_records::beside::{self, AllWaiting, Held, Waiting};
use gbrain_records::engine::{self, Check, Engine};
use gbrain_records::files::{OnDisk, Pages};
use gbrain_records::rebuild::Rebuild;
use gbrain_records::rows::{Change, Page, Saving};
use gbrain_records::store::{Called, Error, Result};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread::JoinHandle;
use std::time::Duration;

/// Where a source's files are.
#[derive(Clone, Debug)]
pub struct Place {
    pub source: String,
    /// A checkout, or a folder in one.
    pub root: PathBuf,
    /// The branch saves go to, such as `main`.
    pub branch: String,
    pub push: Push,
}
/// Where a source's commits are sent. That's the user's choice, also if the repository has a remote.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum Push {
    /// They stay on this machine.
    #[default]
    Never,
    /// Where `git push` would send them.
    Usual,
    /// To this one.
    To(String),
}

#[derive(Clone)]
pub struct Options {
    /// `pages` has to be there.
    pub engine: engine::Options,
    /// How often each source looks what others have committed. A save wakes it at once. `None` for never by itself, as tests need it.
    pub every: Option<Duration>,
    pub push: Duration,
    /// How long a file that was replaced is kept, for an editor that still has it open.
    pub keep: Duration,
    pub step: Step,
}
impl Default for Options {
    fn default() -> Self {
        Self {
            engine: engine::Options::default(),
            every: Some(Duration::from_secs(2)),
            push: Duration::from_secs(60),
            keep: Duration::from_secs(600),
            step: Arc::new(|_| ()),
        }
    }
}

/// How far a confirmed save is.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum State {
    /// The reason, if it waits for a person to commit or finish something.
    Waiting(Option<String>),
    /// It's about a private page. It's read and searched, and stays out of Git, unless its source has `private_to`.
    Private,
    /// Git's version counts. Somebody has to merge the two, and say with `settles` that it's done.
    Held(Held),
    InGit {
        commit: String,
        pushed: bool,
    },
    /// A later save took its place before it went to Git, or it had nothing for Git.
    Over,
}
impl State {
    /// As callers get it.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Waiting(_) => "waiting",
            Self::Private => "private",
            Self::Held(Held::Conflict) => "conflict",
            Self::Held(Held::Undone) => "undone",
            Self::InGit { .. } => "in_git",
            Self::Over => "over",
        }
    }
}

/// The newest text of a file, saves that wait included.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Newest {
    /// `None`: there is no such file.
    pub bytes: Option<Vec<u8>>,
    /// What a change of it is made from.
    pub base: Base,
    pub state: State,
}

/// A save that was confirmed.
#[derive(Clone, Debug)]
pub struct Known {
    pub id: String,
    pub source: String,
    /// `Save::asked`. `None` if it's too long ago to say.
    pub asked: Option<String>,
    pub state: State,
    /// What the caller gave with it. Null once the store was made again after the save was in Git.
    pub answer: Value,
    /// What it says, while it waits.
    pub save: Option<Save>,
}

/// How a source is doing.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Now {
    /// Saves that wait for a person to commit or finish something, and for what.
    pub waits: BTreeMap<String, String>,
    /// What went wrong the last time, with Git or the store.
    pub trouble: Option<String>,
    /// `false`: its commits are only on this machine, because nobody has turned pushing on.
    pub pushes: bool,
    /// Why commits don't reach the remote although they should.
    pub push: Option<String>,
    /// Hooks the repository has for commits. Those that saves are in don't run them.
    pub skipped_hooks: Vec<String>,
}

pub(crate) struct Source {
    place: Place,
    repo: Repo,
    /// `None` if commits don't go anywhere.
    remote: Mutex<Option<Remote>>,
    now: Mutex<Now>,
    /// One round at a time.
    one: Mutex<()>,
}
#[derive(Default)]
pub(crate) struct News {
    saves: u64,
    closing: bool,
}

pub struct Inner {
    engine: Engine,
    pages: Arc<dyn Pages>,
    sources: BTreeMap<String, Source>,
    /// Whoever saves a file holds one of these from reading its newest text until the save is on disk.
    locks: [Mutex<()>; 64],
    keep: Duration,
    news: Mutex<News>,
    wake: Condvar,
}
pub struct Brain {
    inner: Arc<Inner>,
    threads: Vec<JoinHandle<()>>,
}
impl std::ops::Deref for Brain {
    type Target = Inner;
    fn deref(&self) -> &Inner {
        &self.inner
    }
}
impl Drop for Brain {
    fn drop(&mut self) {
        self.news.lock().unwrap().closing = true;
        self.wake.notify_all();
        for t in self.threads.drain(..) {
            let _ = t.join();
        }
    }
}

fn refuse<T>(why: impl Into<String>) -> Result<T> {
    Err(Error::Refused(why.into()))
}

/// The newest save of this file that isn't held, and what it makes of it.
fn newest_save<'a>(
    all: &'a AllWaiting,
    source: &str,
    path: &str,
) -> Option<(u64, &'a Waiting, Option<&'a Bytes>)> {
    let ours = all
        .iter()
        .rev()
        .filter(|(_, w)| w.held.is_none() && w.saving.source == source);
    for (n, w) in ours {
        for f in &w.saving.save.files {
            if f.path == path {
                return Some((*n, w, f.bytes.as_ref()));
            }
            if f.from.as_deref() == Some(path) {
                return Some((*n, w, None));
            }
        }
    }
    None
}
/// What the first save of this file that waits was made from.
fn made_from(all: &AllWaiting, source: &str, names: &[String]) -> Option<Base> {
    let ours = all
        .values()
        .filter(|w| w.held.is_none() && w.saving.source == source);
    let mut files = ours.flat_map(|w| &w.saving.save.files);
    let is = |n: &String| names.contains(n);
    let first = files.find(|f| is(&f.path) || f.from.as_ref().is_some_and(is));
    first.map(|f| f.base.clone())
}
/// This file's name and those it had before, if saves that wait have moved it. The newest first.
fn names(all: &AllWaiting, source: &str, path: &str) -> Vec<String> {
    let mut names = vec![path.to_string()];
    for w in all
        .values()
        .rev()
        .filter(|w| w.held.is_none() && w.saving.source == source)
    {
        for f in &w.saving.save.files {
            if let Some(from) = f.from.as_ref().filter(|_| names.contains(&f.path)) {
                names.push(from.clone());
            }
        }
    }
    names
}

impl Brain {
    /// Opens the brain in `dir`, or makes its store first if there is none: the first time, or because it was deleted.
    pub fn open(dir: &Path, places: &[Place], o: &Options) -> Result<Self> {
        let Some(pages) = o.engine.pages.clone() else {
            return refuse(
                "no_pages: a brain that follows Git needs something that reads its files",
            );
        };
        let mut sources = BTreeMap::new();
        for p in places {
            let repo = Repo::open(&p.root, &p.branch, o.step.clone())?;
            let now = Now {
                pushes: p.push != Push::Never,
                skipped_hooks: repo.skipped_hooks()?,
                ..Now::default()
            };
            let source = Source {
                remote: Mutex::default(),
                place: p.clone(),
                repo,
                now: now.into(),
                one: Mutex::default(),
            };
            source.now.lock().unwrap().push = source.find_remote().err();
            if sources.insert(p.source.clone(), source).is_some() {
                return refuse(format!("same_source_twice: {}", p.source));
            }
        }
        if let Some(r) = Rebuild::begin(dir, &o.engine)? {
            for s in sources.values() {
                if let Some(head) = s.repo.head()? {
                    let changed = s.repo.changed(None, &head)?;
                    let mut h = s.head(None, &head, changed.saves);
                    s.repo.each_file(&head, |some| {
                        let some = work::on_disk(some, &mut h.all);
                        r.put(&s.place.source, &some, &h.at)
                    })?;
                    r.follow(&mut h)?;
                }
            }
            r.finish()?;
        }
        let inner = Arc::new(Inner {
            engine: Engine::with(dir, &o.engine)?,
            pages,
            sources,
            locks: std::array::from_fn(|_| Mutex::default()),
            keep: o.keep,
            news: Mutex::default(),
            wake: Condvar::new(),
        });
        let threads = o
            .every
            .map_or_else(Vec::new, |every| work::start(&inner, every, o.push));
        Ok(Self { inner, threads })
    }
}

impl Inner {
    /// The store, for reading. Files are changed only through `save` and `purge`; who is in, through this.
    pub fn engine(&self) -> &Engine {
        &self.engine
    }
    pub fn sources(&self) -> Vec<String> {
        self.sources.keys().cloned().collect()
    }
    pub fn now(&self, source: &str) -> Result<Now> {
        Ok(self.source(source)?.now.lock().unwrap().clone())
    }
    fn source(&self, name: &str) -> Result<&Source> {
        let s = self.sources.get(name);
        s.ok_or_else(|| {
            Error::Refused(format!(
                "source_not_found: this brain has no checkout of {name}"
            ))
        })
    }
    /// The sources that are private as a whole, so their repository is too. Everywhere else private pages stay out of Git.
    fn for_private(&self) -> BTreeSet<String> {
        let access = self.engine.store.newest().access.clone();
        let all = access.sources.iter().filter(|s| !s.private_to.is_empty());
        all.map(|s| s.id.clone()).collect()
    }
    fn followed(&self, source: &str) -> Result<Option<String>> {
        self.engine.store.snapshot()?.unchecked().followed(source)
    }

    /// The file of the page with this name, or of the last one that was deleted, or where a new one goes. A store that was made again knows the deleted ones
    /// no more.
    pub fn path(&self, source: &str, slug: &str) -> Result<String> {
        let v = self.engine.store.snapshot()?;
        let r = v.unchecked();
        let mut last = None;
        for (id, how) in r.called(source, slug)? {
            let row = (how != Called::Also).then(|| r.get::<Page>(id, 0));
            if let Some(p) = row.transpose()?.flatten().filter(|p| !p.path.is_empty()) {
                last = last.max(Some((how == Called::Now, p.updated_lsn, p.path)));
            }
        }
        Ok(last.map_or_else(|| format!("{slug}.md"), |l| l.2))
    }
    pub fn file(&self, source: &str, path: &str) -> Result<Newest> {
        self.newest(self.source(source)?, path)
    }
    fn newest(&self, s: &Source, path: &str) -> Result<Newest> {
        let go = self.for_private();
        let (at, waiting) = loop {
            let at = self.followed(&s.place.source)?;
            let waiting = self.engine.look(|all| {
                let (n, w, bytes) = newest_save(all, &s.place.source, path)?;
                Some((bytes.cloned(), self.state(all, n, w, &go)))
            });
            // A save can have gone to Git in between, and would be in neither.
            if waiting.is_some() || self.followed(&s.place.source)? == at {
                break (at, waiting);
            }
        };
        if let Some((bytes, state)) = waiting {
            let base = bytes.clone().map_or(Base::Nothing, Base::Bytes);
            return Ok(Newest {
                bytes: bytes.map(|b| b.0),
                base,
                state,
            });
        }
        let Some(at) = at else {
            return Ok(Newest {
                bytes: None,
                base: Base::Nothing,
                state: State::Over,
            });
        };
        let bytes = s.repo.read_all(&at, &[path.into()])?.remove(0);
        let base = bytes
            .as_ref()
            .map_or(Base::Nothing, |_| Base::Commit(at.clone()));
        let pushed = s.has_pushed(&at)?;
        Ok(Newest {
            bytes,
            base,
            state: State::InGit { commit: at, pushed },
        })
    }
    fn state(&self, all: &AllWaiting, n: u64, w: &Waiting, go: &BTreeSet<String>) -> State {
        if let Some(why) = w.held {
            State::Held(why)
        } else if !go.contains(&w.saving.source)
            && beside::private(all, &w.saving.source).contains(&n)
        {
            State::Private
        } else {
            let s = self.sources.get(&w.saving.source);
            State::Waiting(
                s.and_then(|s| s.now.lock().unwrap().waits.get(&w.saving.save.id).cloned()),
            )
        }
    }
    fn read(&self, s: &Source, base: &Base, path: &str) -> Result<Option<Vec<u8>>> {
        Ok(match base {
            Base::Nothing => None,
            Base::Bytes(b) => Some(b.0.clone()),
            Base::Commit(c) => s.repo.read_all(c, &[path.into()])?.remove(0),
        })
    }

    /// What a deleted file last said. Nothing if that was purged.
    pub fn last(&self, source: &str, path: &str) -> Result<Option<Vec<u8>>> {
        let s = self.source(source)?;
        let at = self.followed(source)?;
        let waiting = self.engine.look(|all| {
            let (_, w, bytes) = newest_save(all, source, path)?;
            let f = w
                .saving
                .save
                .files
                .iter()
                .find(|f| f.path == path || f.from.as_deref() == Some(path))?;
            Some(bytes.is_none().then(|| f.base.clone()))
        });
        let last = match (waiting, at) {
            // It's there.
            (Some(None), _) => None,
            (Some(Some(base)), _) => self.read(s, &base, path)?,
            (None, Some(at)) if s.repo.read_all(&at, &[path.into()])?[0].is_some() => None,
            (None, Some(at)) => s.repo.last(&at, path)?,
            (None, None) => None,
        };
        let Some(last) = last else { return Ok(None) };
        let purged = match self
            .pages
            .slug(path)
            .map(|_| self.pages.read(source, path, &last))
        {
            Some(Ok(Some(t))) => self
                .engine
                .store
                .snapshot()?
                .unchecked()
                .was_purged(&t.content)?,
            _ => false,
        };
        Ok((!purged).then_some(last))
    }

    pub fn known(&self, id: &str) -> Result<Option<Known>> {
        let go = self.for_private();
        let waiting = self.engine.look(|all| {
            let (n, w) = all.iter().find(|(_, w)| w.saving.save.id == id)?;
            Some(self.known_of(all, *n, w, &go))
        });
        if waiting.is_some() {
            return Ok(waiting);
        }
        let Some(mut done) = self.engine.store.snapshot()?.unchecked().answer_to(id)? else {
            return Ok(None);
        };
        let text = |name: &str| done[name].as_str().map(String::from);
        let source = text("source").unwrap_or_default();
        let state = match text("commit") {
            None => State::Over,
            Some(commit) => {
                let pushed = self.sources.get(&source).map(|s| s.has_pushed(&commit));
                State::InGit {
                    pushed: pushed.transpose()?.unwrap_or(false),
                    commit,
                }
            }
        };
        Ok(Some(Known {
            id: id.into(),
            asked: text("asked"),
            source,
            state,
            answer: done["answer"].take(),
            save: None,
        }))
    }
    fn known_of(&self, all: &AllWaiting, n: u64, w: &Waiting, go: &BTreeSet<String>) -> Known {
        Known {
            id: w.saving.save.id.clone(),
            source: w.saving.source.clone(),
            asked: Some(w.saving.save.asked()),
            state: self.state(all, n, w, go),
            answer: w.saving.answer.clone(),
            save: Some(w.saving.save.clone()),
        }
    }
    /// Saves that somebody has to settle.
    pub fn held(&self, source: &str) -> Vec<Known> {
        let go = self.for_private();
        self.engine.look(|all| {
            let held = all
                .iter()
                .filter(|(_, w)| w.held.is_some() && w.saving.source == source);
            held.map(|(n, w)| self.known_of(all, *n, w, &go)).collect()
        })
    }

    /// Once this returns, it's on disk and everybody reads it. The same save again changes nothing. `check` says whether the caller may, with the
    /// members, sources and settings that are there when it's written. Refuses with `changed_meanwhile` if a file isn't as the save was made from any
    /// more, with `idempotency_conflict` if its number was used for something else, and with `mark_missing` if the page is private and the new text says
    /// neither that nor `visibility: world`.
    pub fn save(
        &self,
        source: &str,
        mut save: Save,
        answer: Value,
        check: &dyn Fn(&Access) -> Result<()>,
    ) -> Result<Known> {
        save.check().or_else(refuse)?;
        let s = self.source(source)?;
        let _locks = self.lock(files_of(source, &save));
        if let Some(known) = self.asked_before(source, &save)? {
            return Ok(known);
        }
        // The files' bases are written in another form below.
        save.asked = save.asked();
        for f in &mut save.files {
            let was = f.from.as_ref().unwrap_or(&f.path);
            let now = self.newest(s, was)?;
            if now.base != f.base && now.bytes != self.read(s, &f.base, was)? {
                return refuse(format!("changed_meanwhile: {was}"));
            }
            f.base = now.base;
            if f.from.is_some() && self.newest(s, &f.path)?.bytes.is_some() {
                return refuse(format!("name_taken: there is a file {}", f.path));
            }
        }
        let is_held = |id: &String| self.held(source).iter().any(|k| k.id == *id);
        if let Some(id) = save.settles.iter().find(|id| !is_held(id)) {
            return refuse(format!("not_held: {id}"));
        }
        let mut it = Saving {
            source: source.into(),
            save,
            opens: Vec::new(),
            private: Vec::new(),
            purges: Vec::new(),
            purged: Vec::new(),
            undone: false,
            moved_from: None,
            after: String::new(),
            answer,
        };
        self.mark(s, &mut it)?;
        self.write(&it, None, check)
    }
    /// Says for each file whether its page is private with this save, or is open from now on.
    fn mark(&self, s: &Source, it: &mut Saving) -> Result<()> {
        let v = self.engine.store.snapshot()?;
        let at = self.followed(&it.source)?;
        let mut withdrawn = Vec::new();
        for f in &mut it.save.files {
            let Some(slug) = self.pages.slug(&f.path) else {
                let w = (f.bytes.as_ref())
                    .and_then(|b| self.pages.withdrawal(&it.source, &f.path, &b.0)?.ok());
                withdrawn.extend(w.map(|w| (f.path.clone(), w)));
                continue;
            };
            // The store refuses what can't be read.
            let now = f
                .bytes
                .as_ref()
                .and_then(|b| self.pages.read(&it.source, &f.path, &b.0).ok()?);
            let says = now
                .as_ref()
                .and_then(|t| t.content.page.frontmatter["visibility"].as_str())
                .unwrap_or_default();
            let was = f.from.as_ref().unwrap_or(&f.path);
            let was_slug = self.pages.slug(was).unwrap_or(slug);
            let page = v.unchecked().page_from(&it.source, &was_slug, was)?;
            let is_there = page.is_some();
            let is_private = page.is_some_and(|p| p.1.is_private());
            let was_private = v.unchecked().was_private(&it.source, &was_slug)?;
            let hidden = self.engine.look(|all| {
                let private = beside::private(all, &it.source);
                newest_save(all, &it.source, was).is_some_and(|(n, ..)| private.contains(&n))
            });
            if says == "private" || is_private && says != "world" {
                // A store that is made again knows it only from the file.
                if says != "private" && f.bytes.is_some() {
                    return refuse(format!(
                        "mark_missing: {} is private, and its text has to say so",
                        f.path
                    ));
                }
                it.private.push(f.path.clone());
            } else if !is_there && f.bytes.is_some() && (hidden || was_private) {
                // It's still there for whoever owned it, and Git doesn't have it.
                return refuse(format!(
                    "name_taken: a private page was {}, and it's deleted",
                    f.path
                ));
            } else if is_private || hidden {
                if f.from.is_some() {
                    return refuse("open_or_move: save the page as open first, and then move it");
                }
                // The private saves never go to Git, so this one is made on what Git has.
                let names = self.engine.look(|all| names(all, &it.source, &f.path));
                let there = at
                    .as_ref()
                    .map(|at| s.repo.read_all(at, &names))
                    .transpose()?
                    .unwrap_or_default();
                let name = names
                    .iter()
                    .zip(&there)
                    .find(|(_, b)| b.is_some())
                    .map(|(n, _)| n);
                // Git may have an edit since that the page doesn't have.
                let from = self.engine.look(|all| made_from(all, &it.source, &names));
                let from = from.or(at.clone().map(Base::Commit));
                f.base = name.and(from).unwrap_or(Base::Nothing);
                f.from = name.filter(|n| **n != f.path).cloned();
                it.opens.extend(names);
            }
        }
        // It names a page, and a guess of the words can be tested on it. If the page it was on is in the save, that one says whether it's private.
        let on_private = !it.private.is_empty();
        let has_page = (it.save.files.iter()).any(|f| self.pages.slug(&f.path).is_some());
        for (path, w) in withdrawn {
            let page = v.unchecked().page_at(&it.source, &w.subject)?;
            let page = page.map(|p| v.unchecked().get::<Page>(p, 0)).transpose()?;
            let about_private = page.flatten().is_some_and(|p| p.is_private());
            if on_private || !has_page && about_private {
                it.private.push(path);
            }
        }
        // To delete a page that Git never had, nothing goes there.
        it.save.files.retain(|f| {
            f.bytes.is_some() || f.base != Base::Nothing || !it.opens.contains(&f.path)
        });
        Ok(())
    }
    /// `left`: with `it`, a page leaves another source.
    fn write(
        &self,
        it: &Saving,
        left: Option<&Saving>,
        check: &dyn Fn(&Access) -> Result<()>,
    ) -> Result<Known> {
        let id = it.save.id.clone();
        let change = Change::Save(it.clone());
        loop {
            let access = self.engine.store.newest().access.clone();
            check(&access)?;
            let same: Check = Box::new(move |r| {
                if r.read_access()? == *access {
                    Ok(())
                } else {
                    refuse(ACCESS)
                }
            });
            let done = match left {
                Some(left) => self.engine.commit_move(it, left, Some(same)),
                None => self.engine.commit_if(&change, Some(&id), Some(same)),
            };
            match done {
                Err(Error::Refused(why)) if why == ACCESS => {}
                Err(e) => return Err(e),
                Ok(_) => break,
            }
        }
        self.news.lock().unwrap().saves += 1;
        self.wake.notify_all();
        self.known(&id)?.map_or_else(
            || Err(Error::Storage(format!("{id} was saved and isn't there"))),
            Ok,
        )
    }
    fn asked_before(&self, source: &str, save: &Save) -> Result<Option<Known>> {
        let known = self.known(&save.id)?;
        match &known {
            Some(Known {
                asked: Some(asked),
                source: there,
                ..
            }) if *asked != save.asked() || there != source => refuse("idempotency_conflict"),
            _ => Ok(known),
        }
    }

    /// Takes these files' texts from the store and out of every save that waits, for good, and the files out of Git's newest commit. Git's history
    /// and backups keep them. A copy that somebody commits again doesn't come back.
    pub fn purge(
        &self,
        source: &str,
        mut save: Save,
        answer: Value,
        check: &dyn Fn(&Access) -> Result<()>,
    ) -> Result<Known> {
        save.check().or_else(refuse)?;
        let s = self.source(source)?;
        // Otherwise a save of this file could be on its way to Git, or be there and not in the store.
        let _one = s.one.lock().unwrap();
        let at = self.catch_up(s)?;
        let _locks = self.lock(files_of(source, &save));
        if let Some(known) = self.asked_before(source, &save)? {
            return Ok(known);
        }
        save.asked = save.asked();
        let mut purged = Vec::new();
        for f in &save.files {
            let now = self.newest(s, &f.path)?;
            if now.base != f.base && now.bytes != self.read(s, &f.base, &f.path)? {
                return refuse(format!("changed_meanwhile: {}", f.path));
            }
            // Of a file that is there, the store has the text.
            if let Some(last) = self.last(source, &f.path)?
                && let Ok(Some(t)) = self.pages.read(source, &f.path, &last)
            {
                let v = self.engine.store.snapshot()?;
                purged.extend(v.unchecked().prints(&t.content));
            }
        }
        let paths = save.files.iter().map(|f| &f.path);
        let purges: Vec<String> = self
            .engine
            .look(|all| paths.flat_map(|p| names(all, source, p)).collect());
        save.files.clear();
        if let Some(at) = at {
            for (path, bytes) in purges.iter().zip(s.repo.read_all(&at, &purges)?) {
                if bytes.is_some() {
                    let base = Base::Commit(at.clone());
                    save.files.push(gbrain_git::File {
                        path: path.clone(),
                        bytes: None,
                        base,
                        from: None,
                    });
                }
            }
        }
        self.write(
            &Saving {
                source: source.into(),
                save,
                opens: Vec::new(),
                private: Vec::new(),
                purges,
                purged,
                undone: false,
                moved_from: None,
                after: String::new(),
                answer,
            },
            None,
            check,
        )
    }

    /// In one order for everybody, so nobody waits for each other.
    fn lock<'a>(&self, all: impl Iterator<Item = (&'a str, &'a str)>) -> Vec<MutexGuard<'_, ()>> {
        let mut all: Vec<usize> = all
            .map(|file| {
                let mut h = DefaultHasher::new();
                file.hash(&mut h);
                usize::try_from(h.finish() % 64).unwrap_or(0)
            })
            .collect();
        all.sort_unstable();
        all.dedup();
        all.into_iter()
            .map(|n| self.locks[n].lock().unwrap())
            .collect()
    }
}
const ACCESS: &str = "access_changed";

fn files_of<'a>(source: &'a str, save: &'a Save) -> impl Iterator<Item = (&'a str, &'a str)> {
    let files = save.files.iter();
    files.flat_map(move |f| {
        std::iter::once(&f.path)
            .chain(&f.from)
            .map(move |p| (source, &**p))
    })
}
/// Who a save is by when GBrain itself makes it.
pub fn itself() -> Who {
    Who {
        name: "gbrain".into(),
        email: "gbrain@localhost".into(),
    }
}
pub(crate) fn gone(path: &str) -> OnDisk {
    OnDisk {
        path: path.into(),
        ..OnDisk::default()
    }
}
