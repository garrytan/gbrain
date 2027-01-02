//! A brain whose pages are files in Git repositories, one for each source.
//!
//! A save is confirmed once it's on disk in the store's log, and everybody reads it from then on. Within seconds it's committed under the name of
//! whoever made it. The store follows what others commit, and is made again from the repositories and the small file beside it if it's gone.
#![forbid(unsafe_code)]

mod folders;
mod moves;
mod work;

pub use moves::Move;
pub use work::Synced;

use gbrain_contract::side_by_side;
use gbrain_git::{Base, Bytes, File, Remote, Repo, Save, Step, Who};
use gbrain_records::access::Access;
use gbrain_records::beside::{self, AllWaiting, Held, Waiting};
use gbrain_records::engine::{self, Check, Engine};
use gbrain_records::files::{OnDisk, Pages};
use gbrain_records::rebuild::Rebuild;
use gbrain_records::rows::{Loose, Page, Saving, Withdrawal};
use gbrain_records::store::{Called, Error, Result};
use gbrain_records::withdrawals::FOLDER;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, RwLock};
use std::thread::JoinHandle;
use std::time::Duration;

/// Where a source's files are.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Place {
    pub source: String,
    /// A checkout, or a folder in one.
    pub root: PathBuf,
    /// The branch saves go to, such as `main`.
    pub branch: String,
    #[serde(default)]
    pub push: Push,
    /// Folders in it whose pages are saved and never go to Git, such as `raw/`, when the brain moved here. They count only while no `gbrain.yml` there says
    /// it, because it's gone or can't be read.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub stay_out: Vec<String>,
    /// Files of pages that stay out of Git which another program wrote into the folder, by their hash. A page that goes to Git takes the place of its own.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub left: BTreeMap<String, String>,
    /// Commits that the program that had this source before knows its remote to have had.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub remote_had: Vec<String>,
}
/// Where a source's commits are sent. That's the user's choice, also if the repository has a remote.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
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
    /// It was in this commit, and somebody took that out of the branch, for example with `git reset`. Git's version counts.
    TakenOut {
        commit: String,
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
            Self::TakenOut { .. } => "taken_out",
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
    /// Saves that wait for a person to commit or finish something, and for what. And private ones whose page Git has with another text.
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

/// The commit, and the numbers of the saves that waited.
type SeenAt = (String, Arc<BTreeSet<u64>>);

pub(crate) struct Source {
    place: Place,
    repo: Repo,
    /// `None` if commits don't go anywhere.
    remote: Mutex<Option<Remote>>,
    now: Mutex<Now>,
    /// One round at a time.
    one: Mutex<()>,
    /// One at a time with the remote.
    away: Mutex<()>,
    /// What `hides` found last, for which commit and saves.
    hides: Mutex<(SeenAt, BTreeMap<String, String>)>,
    /// Its folder is an older copy, and somebody said that it counts from this commit on.
    older: Mutex<Option<String>>,
    /// The commit and the deleted private pages for which it's known that nobody else has a file of their names there.
    deleted: Mutex<(String, Vec<String>)>,
}
#[derive(Default)]
pub(crate) struct News {
    saves: u64,
    closing: bool,
}

pub struct Inner {
    engine: Engine,
    pages: Arc<dyn Pages>,
    sources: RwLock<BTreeMap<String, Arc<Source>>>,
    /// Those whose repository couldn't be opened, and why. Their pages are read as they were last.
    gone: Mutex<BTreeMap<String, (Place, String)>>,
    /// Whoever saves a file holds one of these from reading its newest text until the save is on disk.
    locks: [Mutex<()>; 64],
    keep: Duration,
    news: Mutex<News>,
    wake: Condvar,
}
pub struct Brain {
    inner: Arc<Inner>,
    threads: Mutex<Vec<JoinHandle<()>>>,
    every: Option<Duration>,
    push: Duration,
    step: Step,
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
        for t in self.threads.get_mut().unwrap().drain(..) {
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

impl Source {
    /// A backup, or a copy that was made earlier, lacks what was saved since. That was never taken out by anybody, so it doesn't go from the brain unless
    /// somebody says so. What `git reset` takes out was once here.
    fn knows(&self, commit: &str) -> Result<()> {
        if self.repo.has_had(commit)? {
            return Ok(());
        }
        let older = self.older.lock().unwrap().clone();
        if let (Some(older), Some(head)) = (older, self.repo.head()?)
            && self.repo.is_part_of(&older, &head)
        {
            return Ok(());
        }
        refuse(format!(
            "older_copy: {} doesn't have the commit {commit}, which the brain's pages of {} are from. It looks like an older copy, and what was saved since would go from the brain, so nothing was read from it. Bring the newer commits there, or add the folder again with --older-copy",
            self.place.root.display(),
            self.place.source
        ))
    }
    fn at(p: &Place, step: &Step) -> Result<Self> {
        let repo = Repo::open(&p.root, &p.branch, step.clone())?.with_left(p.left.clone()).with_had(p.remote_had.clone());
        let now = Now {
            pushes: p.push != Push::Never,
            skipped_hooks: repo.skipped_hooks()?,
            ..Now::default()
        };
        let source = Self {
            remote: Mutex::default(),
            place: p.clone(),
            repo,
            now: now.into(),
            one: Mutex::default(),
            away: Mutex::default(),
            hides: Mutex::default(),
            older: Mutex::default(),
            deleted: Mutex::default(),
        };
        source.now.lock().unwrap().push = match source.find_remote() {
            Ok(Some(remote)) => source.repo.was_replaced(&remote).unwrap_or_else(|e| Some(e.to_string())),
            other => other.err(),
        };
        Ok(source)
    }
}
impl Brain {
    /// Opens the brain in `dir`, or makes its store first if there is none: the first time, or because it was deleted.
    pub fn open(dir: &Path, places: &[Place], o: &Options) -> Result<Self> {
        let brain = Self::on(dir, Engine::if_whole(dir, &o.engine)?, places, o)?;
        brain.go();
        Ok(brain)
    }
    /// The same with a store that is open already, or `None` if it has to be made. Nothing looks what others commit until `go`, so whoever still reads the
    /// whole store has the disk for himself.
    pub fn on(
        dir: &Path,
        engine: Option<Engine>,
        places: &[Place],
        o: &Options,
    ) -> Result<Self> {
        let Some(pages) = o.engine.pages.clone() else {
            return refuse(
                "no_pages: a brain that follows Git needs something that reads its files",
            );
        };
        let (mut sources, mut gone, mut first) = (BTreeMap::new(), BTreeMap::new(), None);
        let mut names = BTreeSet::new();
        if let Some(p) = places.iter().find(|p| !names.insert(&p.source)) {
            return refuse(format!("same_source_twice: {}", p.source));
        }
        // Git is asked a few things about each, which takes a while.
        let opened = side_by_side(places.len(), |n| {
            Ok::<_, Error>(Source::at(&places[n], &o.step))
        })?;
        for (p, opened) in places.iter().zip(opened) {
            let name = p.source.clone();
            match opened {
                Ok(source) => drop(sources.insert(name, Arc::new(source))),
                Err(e) => {
                    gone.insert(name, (p.clone(), e.to_string()));
                    first.get_or_insert(e);
                }
            }
        }
        // Without all repositories a store that is made again would lack pages, and nobody would know.
        if engine.is_none()
            && let Some(why) = first
        {
            return Err(why);
        }
        if engine.is_none()
            && let Some(mut r) = Rebuild::begin(dir, &o.engine)?
        {
            for s in sources.values() {
                if let Some(head) = s.repo.head()? {
                    let changed = s.repo.changed(None, &head)?;
                    let mut h = s.head(None, &head, changed.saves);
                    let later = work::came_later(s, &r, &head)?;
                    let times = s.repo.times(None, &head)?;
                    let odd = s.repo.each_file(&head, |some| {
                        let some = work::on_disk(some, &mut h.all, &times);
                        r.put(&s.place.source, some, &h.at, &later)
                    })?;
                    h.odd = odd.into_iter().map(|p| (p, true)).collect();
                    r.follow(&mut h)?;
                    let nobody = r.withdrawn_from_nobody(&s.place.source)?;
                    let names = work::names_since(s, &*pages, &nobody, &head)?;
                    r.were_called(&s.place.source, &names)?;
                }
            }
            r.finish()?;
        }
        let inner = Arc::new(Inner {
            engine: engine.map_or_else(|| Engine::with(dir, &o.engine), Ok)?,
            pages,
            sources: sources.into(),
            gone: gone.into(),
            locks: std::array::from_fn(|_| Mutex::default()),
            keep: o.keep,
            news: Mutex::default(),
            wake: Condvar::new(),
        });
        Ok(Self {
            inner,
            threads: Mutex::default(),
            every: o.every,
            push: o.push,
            step: o.step.clone(),
        })
    }
    /// From now on it looks what others commit, and commits what waits. Once, after `on`.
    pub fn go(&self) {
        for name in self.sources() {
            self.start(&name);
        }
    }
    /// Whether the repository of this source is there. One that was gone is looked for again.
    pub fn is_there(&self, name: &str) -> Result<()> {
        let gone = self.gone.lock().unwrap().get(name).cloned();
        let Some((place, _)) = gone else {
            return self.source(name).map(drop);
        };
        self.add(&place).inspect_err(|e| {
            if let Some(it) = self.gone.lock().unwrap().get_mut(name) {
                it.1 = e.to_string();
            }
        })
    }
    fn start(&self, name: &str) {
        if let Some(every) = self.every {
            let two = work::start(&self.inner, name, every, self.push);
            self.threads.lock().unwrap().extend(two);
        }
    }
    /// Follows another repository from now on, without a new start. Its pages are read by the next round, or by `sync`. A source whose repository was gone
    /// has this one from now on.
    pub fn add(&self, p: &Place) -> Result<()> {
        self.follow(self.ready(p, false)?)
    }
    /// Whether this one can be followed. Nothing has changed yet, so the host can put it in its own list first.
    /// `is_older`: also if it lacks the commit that the brain's pages of this source are from, and then the pages it doesn't have go away.
    pub fn ready(&self, p: &Place, is_older: bool) -> Result<Ready> {
        let new = Source::at(p, &self.step)?;
        self.fits(&self.inner.sources.read().unwrap(), &new)?;
        if is_older {
            *new.older.lock().unwrap() = new.repo.head()?;
        }
        if let Some(at) = self.followed(&p.source)? {
            new.knows(&at)?;
        }
        Ok(Ready(new))
    }
    /// This source's folder is an older copy, and the brain goes on from there: pages that it doesn't have go away.
    pub fn goes_on_from_older(&self, source: &str) -> Result<()> {
        let s = self.source(source)?;
        *s.older.lock().unwrap() = s.repo.head()?;
        Ok(())
    }
    pub fn follow(&self, Ready(new): Ready) -> Result<()> {
        let name = new.place.source.clone();
        let mut all = self.inner.sources.write().unwrap();
        self.fits(&all, &new)?;
        all.insert(name.clone(), Arc::new(new));
        self.gone.lock().unwrap().remove(&name);
        drop(all);
        self.start(&name);
        Ok(())
    }
    /// Its pages would be there twice if a source here has its folder, and what is one person's alone or stays on this machine would go along with a
    /// repository or a branch that isn't.
    fn fits(&self, all: &BTreeMap<String, Arc<Source>>, new: &Source) -> Result<()> {
        let name = &new.place.source;
        if all.contains_key(name) {
            return refuse(format!("same_source_twice: {name}"));
        }
        let gone = self.gone();
        let gone = gone.values().map(|(p, _)| p).filter(|p| p.source != *name);
        let ours = real(&new.place.root);
        for p in all.values().map(|s| &s.place).chain(gone) {
            let there = real(&p.root);
            if there.starts_with(&ours) || ours.starts_with(&there) {
                return refuse(format!(
                    "overlapping_path: {} and the folder of the source {}, {}, are one inside the other, so their pages would be there twice",
                    ours.display(),
                    p.source,
                    there.display()
                ));
            }
        }
        self.apart(all, new, false)?;
        self.pushed_alike(all, new)
    }
}
/// One that can be followed.
pub struct Ready(Source);

/// The folder without links. Of one that isn't there, as much as is there is without them.
fn real(root: &Path) -> PathBuf {
    root.canonicalize().unwrap_or_else(|_| match (root.parent(), root.file_name()) {
        (Some(above), Some(name)) => real(above).join(name),
        _ => root.into(),
    })
}

impl Inner {
    /// The store, for reading. Files are changed only through `save` and `purge`; who is in, through this.
    pub fn engine(&self) -> &Engine {
        &self.engine
    }
    pub fn sources(&self) -> Vec<String> {
        self.sources.read().unwrap().keys().cloned().collect()
    }
    /// Those whose repository couldn't be opened, where it should be, and why.
    pub fn gone(&self) -> BTreeMap<String, (Place, String)> {
        self.gone.lock().unwrap().clone()
    }
    pub fn is_gone(&self, source: &str) -> bool {
        self.gone.lock().unwrap().contains_key(source)
    }
    pub fn place(&self, source: &str) -> Result<Place> {
        Ok(self.source(source)?.place.clone())
    }
    pub fn now(&self, source: &str) -> Result<Now> {
        Ok(self.source(source)?.now.lock().unwrap().clone())
    }
    fn source(&self, name: &str) -> Result<Arc<Source>> {
        let s = self.sources.read().unwrap().get(name).cloned();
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
    /// A source that is for one person alone puts private pages into its repository. So nobody else's source may be in there.
    fn has_its_own(&self, s: &Source) -> Result<()> {
        self.apart(&self.sources.read().unwrap(), s, true)
    }
    /// `only_ours`: it counts only if this one is for one person alone, and not if the other is.
    fn apart(&self, all: &BTreeMap<String, Arc<Source>>, s: &Source, only_ours: bool) -> Result<()> {
        let access = self.engine.store.newest().access.clone();
        let whose = |name: &str| {
            let it = access.sources.iter().find(|a| a.id == name);
            it.map_or("", |a| &a.private_to)
        };
        let name = &*s.place.source;
        let ours = whose(name);
        if only_ours && ours.is_empty() {
            return Ok(());
        }
        let beside = self.beside(all, s);
        let Some(other) = beside.iter().map(|p| &*p.source).find(|o| whose(o) != ours) else { return Ok(()) };
        let (alone, with) = if ours.is_empty() { (other, name) } else { (name, other) };
        refuse(format!("repository_shared: {alone} is for one person alone, and its repository is that of {with} too. Give it one of its own"))
    }
    /// A branch is pushed as a whole. So one source's commits would go along with another's that is pushed.
    fn pushed_alike(&self, all: &BTreeMap<String, Arc<Source>>, s: &Source) -> Result<()> {
        let is_unlike = |p: &&Place| p.branch == s.place.branch && p.push != s.place.push;
        match self.beside(all, s).iter().find(is_unlike) {
            None => Ok(()),
            Some(p) => refuse(format!(
                "push_differs: {} and {} are on the same branch of one repository, so their commits are pushed together or not at all",
                s.place.source, p.source
            )),
        }
    }
    /// The other sources in this one's repository, also those that are gone.
    fn beside(&self, all: &BTreeMap<String, Arc<Source>>, s: &Source) -> Vec<Place> {
        let is_same = |repository: &Path| repository == s.repo.repository();
        let here = all.values().filter(|o| is_same(o.repo.repository())).map(|o| o.place.clone());
        let gone = self.gone().into_values().map(|(p, _)| p);
        let gone = gone.filter(|p| gbrain_git::repository_of(&p.root).is_some_and(|r| is_same(&r)));
        here.chain(gone).filter(|p| p.source != s.place.source).collect()
    }
    /// Before anything else, so that whoever may not save learns nothing from the answer.
    fn ask(&self, check: &dyn Fn(&Access) -> Result<()>) -> Result<()> {
        let access = self.engine.store.newest().access.clone();
        check(&access)
    }
    pub fn followed(&self, source: &str) -> Result<Option<String>> {
        self.engine.store.snapshot()?.unchecked().followed(source)
    }
    /// Whether somebody committed there what wasn't read yet.
    pub fn is_behind(&self, source: &str) -> Result<bool> {
        Ok(self.followed(source)? != self.source(source)?.repo.head()?)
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
        self.newest(&*self.source(source)?, path)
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
        } else if beside::kept_out(all, &w.saving.source, go).contains(&n) {
            State::Private
        } else {
            let s = self.source(&w.saving.source).ok();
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
        let s = &*self.source(source)?;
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
        Ok((!self.was_purged(source, path, &last)?).then_some(last))
    }
    fn was_purged(&self, source: &str, path: &str, bytes: &[u8]) -> Result<bool> {
        let page = self.pages.slug(path);
        let page = page.and_then(|_| self.pages.read(source, path, bytes).ok()?);
        let v = self.engine.store.snapshot()?;
        page.map_or(Ok(false), |t| v.unchecked().was_purged(&t.content))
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
            Some(commit) => match self.source(&source) {
                Err(_) => State::InGit {
                    commit,
                    pushed: false,
                },
                Ok(s) => {
                    let at = self.followed(&source)?;
                    if at.is_none_or(|at| s.repo.is_part_of(&commit, &at)) {
                        State::InGit {
                            pushed: s.has_pushed(&commit)?,
                            commit,
                        }
                    } else {
                        State::TakenOut { commit }
                    }
                }
            },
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
        save: Save,
        answer: Value,
        check: &dyn Fn(&Access) -> Result<()>,
    ) -> Result<Known> {
        self.save_and_end(source, save, None, answer, check)
    }
    /// The same, with what it does to facts that no file has.
    pub fn save_and_end(
        &self,
        source: &str,
        save: Save,
        loose: Option<Loose>,
        answer: Value,
        check: &dyn Fn(&Access) -> Result<()>,
    ) -> Result<Known> {
        let it = Saving { answer, loose, ..Saving::new(source, save) };
        self.save_or_restore(it, check)
    }
    /// The same, for files that are deleted now: what they last said may be in Git's history alone, and may be there again.
    pub fn restore(
        &self,
        source: &str,
        save: Save,
        answer: Value,
        check: &dyn Fn(&Access) -> Result<()>,
    ) -> Result<Known> {
        let it = Saving { answer, restores: true, ..Saving::new(source, save) };
        self.save_or_restore(it, check)
    }
    fn save_or_restore(
        &self,
        mut it: Saving,
        check: &dyn Fn(&Access) -> Result<()>,
    ) -> Result<Known> {
        let (source, restores) = (&*it.source.clone(), it.restores);
        let save = &mut it.save;
        save.check().or_else(refuse)?;
        self.ask(check)?;
        let s = &*self.source(source)?;
        self.has_its_own(s)?;
        let mut round = None;
        let _locks = loop {
            let locks = self.lock(files_of(source, save));
            if round.is_some() || !self.may_open(source, save) {
                break locks;
            }
            // An older save of the file can be on its way to Git, and this one is made on what Git has.
            drop(locks);
            round = Some(s.one.lock().unwrap());
            self.catch_up(s)?;
        };
        if let Some(known) = self.asked_before(source, save)? {
            return Ok(known);
        }
        self.free(s)?;
        // The files' bases are written in another form below.
        save.asked = save.asked();
        let (mut moved, mut old) = (Vec::new(), BTreeMap::new());
        for f in &mut save.files {
            let was = f.from.as_ref().unwrap_or(&f.path);
            if let (Some(from), Some(to)) = (self.pages.slug(was), self.pages.slug(&f.path))
                && from != to
            {
                moved.push((from, to));
            }
            let now = self.newest(s, was)?;
            if now.base != f.base && now.bytes != self.read(s, &f.base, was)? {
                return refuse(format!("changed_meanwhile: {was}"));
            }
            f.base = now.base;
            // For every file, also one without a private fact: the time it takes would tell.
            let last = if restores && now.bytes.is_none() {
                self.last(source, was)?
            } else {
                now.bytes
            };
            old.extend(last.map(|b| (was.clone(), b)));
            if f.from.is_some() && self.newest(s, &f.path)?.bytes.is_some() {
                return refuse(format!("name_taken: there is a file {}", f.path));
            }
        }
        let is_held = |id: &String| self.held(source).iter().any(|k| k.id == *id);
        if let Some(id) = save.settles.iter().find(|id| !is_held(id)) {
            return refuse(format!("not_held: {id}"));
        }
        for (from, to) in moved {
            let v = self.engine.store.snapshot()?;
            let all = v.unchecked().withdrawals_about(source, &from)?;
            self.go_along(all, &from, (source, &to), &mut save.files)?;
        }
        let apart = self.mark(s, &mut it, &old)?;
        self.write(&it, apart.as_slice(), check)
    }
    /// Whether it takes away a page that stays out of Git, or gives it a text that doesn't say that it's private.
    fn may_open(&self, source: &str, save: &Save) -> bool {
        let says = |b: &Bytes| matches!(self.pages.says_private(&b.0), Ok(Some(true)));
        let mut files = save.files.iter().filter(|f| !f.bytes.as_ref().is_some_and(says)).peekable();
        files.peek().is_some()
            && self.engine.look(|all| {
                let private = beside::private(all, source);
                let ours = all.iter().filter(|(n, _)| private.contains(n));
                let paths: BTreeSet<&String> = ours.flat_map(|(_, w)| beside::paths(&w.saving)).collect();
                files.any(|f| paths.contains(&f.path) || f.from.as_ref().is_some_and(|p| paths.contains(p)))
            })
    }
    /// Whether Git gets nothing of this file with the next save, also if it isn't there yet.
    pub fn stays_here(&self, source: &str, path: &str) -> Result<bool> {
        let (s, go) = (self.source(source)?, self.for_private());
        let waits = self.engine.look(|all| newest_save(all, source, path).is_some_and(|n| beside::kept_out(all, source, &go).contains(&n.0)));
        Ok(waits || s.kept_out().has(path))
    }
    /// What Git has of this file, whatever the brain says by now.
    pub fn text_in_git(&self, source: &str, path: &str) -> Result<Option<Vec<u8>>> {
        let s = self.source(source)?;
        let at = self.followed(source)?;
        Ok(at.map(|at| s.repo.read_all(&at, &[path.into()])).transpose()?.and_then(|mut all| all.remove(0)))
    }
    /// Says for each file whether it's private with this save, or open from now on. Gives withdrawals that have to stay out of Git although the rest goes
    /// there, as a save of their own, with a forget's pages in a folder that is
    /// kept out. `old` has the newest texts of the files, and of a deleted one that comes back what it last said.
    fn mark(
        &self,
        s: &Source,
        it: &mut Saving,
        old: &BTreeMap<String, Vec<u8>>,
    ) -> Result<Option<Saving>> {
        let v = self.engine.store.snapshot()?;
        let at = self.followed(&it.source)?;
        let go = self.for_private();
        let all_go = go.contains(&it.source);
        let folders = s.kept_out();
        let access = self.engine.store.newest().access.clone();
        let mut withdrawn = Vec::new();
        for f in &mut it.save.files {
            let was = f.from.as_ref().unwrap_or(&f.path);
            // Whether it's in a save that waits and never goes to Git, and is there.
            let (waits, was_open) = self.engine.look(|all| {
                let out = beside::kept_out(all, &it.source, &go);
                let newest = newest_save(all, &it.source, was).filter(|n| out.contains(&n.0));
                let deleted_open = newest.filter(|(_, w, now)| now.is_none() && w.saving.beside.contains(was) && !w.saving.private.contains(was));
                (newest.map(|n| n.2.is_some()), deleted_open.is_some())
            });
            let hidden = waits.is_some();
            if f.path.starts_with(FOLDER) {
                let w = f.bytes.as_ref();
                let w = w.and_then(|b| self.pages.withdrawal(&it.source, &f.path, &b.0)?.ok());
                withdrawn.push((f.path.clone(), w, hidden));
                continue;
            }
            let slug = self.pages.slug(&f.path);
            let mut was_private = false;
            let (says, mut claims) = match (&f.bytes, &slug) {
                (None, _) => (None, Vec::new()),
                // The store refuses what can't be read.
                (Some(b), Some(slug)) => match self.pages.read(&it.source, &f.path, &b.0) {
                    Ok(Some(t)) => {
                        let (page, body) = (&t.content.page, &t.content.body);
                        was_private =
                            (v.unchecked()).was_private_text(&it.source, slug, page, body)?;
                        let says = t.content.page.frontmatter["visibility"].as_str();
                        (says.map(|v| v == "private"), t.private)
                    }
                    // With the mark, it would be a page.
                    Ok(None) => {
                        let marked = self.pages.marked_private(&b.0).ok();
                        let marked =
                            marked.and_then(|b| self.pages.read(&it.source, &f.path, &b).ok()?);
                        let v = v.unchecked();
                        was_private = match marked {
                            Some(t) => {
                                let (page, body) = (&t.content.page, &t.content.body);
                                v.was_private_text(&it.source, slug, page, body)?
                            }
                            // It can't be compared.
                            None => v.has_private_texts(&it.source, slug)?,
                        };
                        (None, Vec::new())
                    }
                    _ => (None, Vec::new()),
                },
                (Some(b), None) => match self.pages.says_private(&b.0) {
                    Ok(says) => (says, Vec::new()),
                    Err(why) => return refuse(format!("unreadable: {}: {why}", f.path)),
                },
            };
            let was_slug = self.pages.slug(was).or(slug);
            let page =
                (was_slug.as_ref()).map(|slug| v.unchecked().page_from(&it.source, slug, was));
            let page = page.transpose()?.flatten();
            let slug = self.pages.slug(&f.path).filter(|_| f.bytes.is_some());
            let is_closed = slug.is_some_and(|slug| access.is_closed(&it.source, &slug));
            // The store knows nothing of a file that is no page.
            let other = was_slug.is_none() && waits == Some(true);
            let is_there = page.is_some() || other;
            let mut is_private =
                page.as_ref().is_some_and(|p| p.1.is_private()) || other || was_private;
            if page.is_none() && says.is_none() && f.bytes.is_some() {
                // A file that is no page here can say it all the same, for example one that can't be read.
                let old = self.read(s, &f.base, was)?;
                let old = old.map(|b| self.pages.read(&it.source, was, &b));
                is_private |= match old {
                    Some(Ok(t)) => t.is_some_and(|t| t.content.page.is_private()),
                    Some(Err(_)) => was_slug.is_some(),
                    None => false,
                };
            }
            if says == Some(true) || is_private && says.is_none() || is_closed {
                // A store that is made again knows it only from the file.
                if says != Some(true) && f.bytes.is_some() {
                    return refuse(format!(
                        "mark_missing: {} is private, and its text has to say so",
                        f.path
                    ));
                }
                it.private.push(f.path.clone());
                it.beside.extend(folders.keeps(f).then(|| f.path.clone()));
                continue;
            }
            let is_taken = f.from.is_some()
                && self.engine.look(|all| {
                    let out = beside::kept_out(all, &it.source, &go);
                    newest_save(all, &it.source, &f.path).is_some_and(|n| out.contains(&n.0))
                });
            let is_open = page.as_ref().is_some_and(|p| !p.1.is_private());
            // Its page is or was open and Git doesn't get it, or has another text of it on purpose. A change of it doesn't publish that.
            let stays_out = !is_private && (waits == Some(true) && is_open || was_open && page.is_none());
            let is_kept = folders.keeps(f) && !is_taken && (page.is_some() || !hidden);
            if is_kept && !is_private || stays_out && f.bytes.is_some() && f.from.is_none() {
                it.beside.push(f.path.clone());
                continue;
            }
            if waits == Some(false) && is_open {
                return refuse(format!("changed_meanwhile: {was}"));
            }
            if f.bytes.is_some() && (hidden && !is_there || is_taken) {
                // It's still there for whoever owned it, and Git doesn't have it.
                return refuse(format!(
                    "name_taken: a private page was {}, and it's deleted",
                    f.path
                ));
            }
            let mut names = self.engine.look(|all| names(all, &it.source, &f.path));
            // An open page's private ones were looked at when they came. Asking Git takes so long that whoever saves the page would notice that it has some.
            if let Some(b) =
                (old.get(was)).filter(|_| (is_open || page.is_none()) && !is_private && !hidden)
                && let Ok(Some(t)) = self.pages.read(&it.source, was, b)
            {
                claims.retain(|c| !t.private.contains(c));
            }
            if !claims.is_empty() && !all_go && !is_kept {
                names.extend(f.from.clone());
                let there = self.claims_in_git(s, &it.source, at.as_deref(), &names)?;
                if claims.iter().any(|c| !there.contains(c)) {
                    return refuse(format!(
                        "private_fact: everybody who has the repository could read a private fact in {}. Write it on a page with `visibility: private`",
                        f.path
                    ));
                }
            }
            if is_private || hidden {
                if f.from.is_some() {
                    return refuse("open_or_move: save the page as open first, and then move it");
                }
                // The private saves never go to Git, so this one is made on what Git has.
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
                if stays_out && name.is_none() {
                    // It's deleted, and Git never had it.
                    it.beside.push(f.path.clone());
                    continue;
                }
                it.beside.extend(is_kept.then(|| f.path.clone()));
                // Git may have an edit since that the page doesn't have.
                let from = self.engine.look(|all| made_from(all, &it.source, &names));
                let from = from.or(at.clone().map(Base::Commit));
                f.base = name.and(from).unwrap_or(Base::Nothing);
                f.from = name.filter(|n| **n != f.path).cloned();
                it.opens.extend(names);
            }
        }
        // To delete a page that Git never had, nothing goes there.
        it.save.files.retain(|f| {
            f.bytes.is_some() || f.base != Base::Nothing || !it.opens.contains(&f.path)
        });
        // A forget, or a fact that takes another one's place, can change open pages in Git and some in a folder that is kept out of it. Those stay here,
        // and Git hears of the rest. That can be a withdrawal alone, if Git has the words from before the folder was kept out.
        let can_split = it.private.is_empty() && it.opens.is_empty() && !all_go;
        let mut kept = if can_split { std::mem::take(&mut it.beside) } else { Vec::new() };
        let mut on_private = !it.private.is_empty() || !it.beside.is_empty();
        let mut secret = Vec::new();
        let out = self.engine.look(|all| beside::kept_out(all, &it.source, &go));
        for (path, w, hidden) in withdrawn {
            let w = w.map(|w| self.is_secret(s, it, at.as_deref(), &w, &kept, &out));
            if on_private || hidden || w.transpose()?.unwrap_or(false) {
                secret.push(path);
            }
        }
        if !kept.is_empty() && it.save.files.iter().all(|f| secret.contains(&f.path) || kept.contains(&f.path)) {
            it.beside = std::mem::take(&mut kept);
            on_private = true;
        }
        if on_private || all_go || secret.len() == it.save.files.len() {
            it.private.extend(secret);
        } else if !secret.is_empty() || !kept.is_empty() {
            let files = (it.save.files)
                .extract_if(.., |f| secret.contains(&f.path) || kept.contains(&f.path))
                .collect();
            let save = Save {
                id: format!("{}:private", it.save.id),
                files,
                settles: Vec::new(),
                ..it.save.clone()
            };
            return Ok(Some(Saving {
                private: secret,
                beside: kept,
                ..Saving::new(&it.source, save)
            }));
        }
        Ok(None)
    }
    /// Whether a withdrawal says something that Git doesn't: it names a page, and a guess of the words can be tested on it. For a page that is in the same
    /// save, that one says it, unless it's one of `kept`: Git doesn't get those, so another one has to. `out`: the saves that stay out of Git.
    fn is_secret(&self, s: &Source, it: &Saving, at: Option<&str>, w: &Withdrawal, kept: &[String], out: &BTreeSet<u64>) -> Result<bool> {
        let v = self.engine.store.snapshot()?;
        let r = v.unchecked();
        let folders = s.kept_out();
        // Git doesn't have the page, or another text of it: its folder is kept out, or was when the page came.
        let is_out = |p: &Page| -> Result<bool> {
            let waits = self.engine.look(|all| newest_save(all, &it.source, &p.path).is_some_and(|n| out.contains(&n.0)));
            let there = || at.map(|at| s.repo.read_all(at, std::slice::from_ref(&p.path))).transpose();
            Ok(waits || kept.contains(&p.path) || folders.has(&p.path) && there()?.is_none_or(|all| all[0].is_none()))
        };
        let in_git = |path: &String| -> Result<bool> {
            let there = self.claims_in_git(s, &it.source, at, std::slice::from_ref(path))?;
            Ok(there.iter().any(|c| w.is_of(c)))
        };
        let is_here = |p: &Page| it.save.files.iter().any(|f| f.path == p.path) && !kept.contains(&p.path);
        let about = r
            .page_meant(&it.source, &w.subject, true)?
            .map_or(Ok(None), |p| r.get::<Page>(p, 0))?;
        let mut secret = r.was_private(&it.source, &w.subject)?;
        if let Some(p) = about {
            secret |= if p.is_private() { !is_here(&p) } else { is_out(&p)? && !in_git(&p.path)? };
        }
        let is_open = w.visibility != "private";
        let (mut is_known, mut is_only_here) = (false, false);
        for (_, f) in r.facts_withdrawn_by(w)? {
            let Some(page) = r.get::<Page>(f.page, 0)? else {
                continue;
            };
            is_only_here |= is_out(&page)?;
            secret |= page.is_private() && !is_here(&page);
            // Somebody can say the same in the file for everybody.
            is_known = is_known
                || is_open && f.in_file && is_here(&page)
                || f.in_file
                    && self
                        .claims_in_git(s, &it.source, at, &[page.path])?
                        .contains(&f.text);
        }
        // The store doesn't know a fact any more that was forgotten before this. With a page that stays here, Git has to have the words, or get them with
        // this save. It doesn't if a page gets another name there.
        let mut is_told = kept.is_empty();
        for f in it.save.files.iter().filter(|f| !f.path.starts_with(FOLDER)) {
            let says = || (f.bytes.as_ref()).is_some_and(|b| self.claims(&it.source, &f.path, &b.0).iter().any(|c| w.is_of(c)));
            is_told = is_told || !kept.contains(&f.path) && says() || in_git(&f.path)?;
        }
        Ok(secret || !(is_known || is_open && !is_only_here && is_told))
    }
    /// Everything that Git's versions of these files claim.
    fn claims_in_git(
        &self,
        s: &Source,
        source: &str,
        at: Option<&str>,
        paths: &[String],
    ) -> Result<BTreeSet<String>> {
        let there = at.map(|at| s.repo.read_all(at, paths)).transpose()?;
        let texts = paths.iter().zip(there.unwrap_or_default());
        let texts = texts.filter_map(|(path, bytes)| Some((path, bytes?)));
        Ok(texts
            .flat_map(|(path, b)| self.claims(source, path, &b))
            .collect())
    }
    /// Everything that this text of a file claims.
    fn claims(&self, source: &str, path: &str, bytes: &[u8]) -> BTreeSet<String> {
        let mut all = BTreeSet::new();
        if let Ok(Some(t)) = self.pages.read(source, path, bytes) {
            all.extend(t.content.facts.into_iter().map(|f| f.0.text));
            // A row that can't be read is there as it is.
            let cells = t.private.iter().flat_map(|l| l.split('|'));
            all.extend(cells.map(|c| c.trim().to_owned()));
            all.extend(t.private);
        }
        all
    }
    /// A withdrawal names its page. Under the page's new name, every copy of the notes needs one that says that.
    fn go_along(
        &self,
        all: Vec<Withdrawal>,
        slug: &str,
        (source, new_slug): (&str, &str),
        files: &mut Vec<File>,
    ) -> Result<()> {
        let v = self.engine.store.snapshot()?;
        for mut w in all {
            w.source = source.into();
            if w.subject == slug {
                w.subject = new_slug.into();
            }
            let path = w.path();
            if !v.unchecked().is_withdrawn_in_file(&w)? && files.iter().all(|f| f.path != path) {
                files.push(File {
                    path,
                    bytes: Some(Bytes(w.text().into())),
                    base: Base::Nothing,
                    from: None,
                });
            }
        }
        Ok(())
    }
    /// `with`: saves that belong to it.
    fn write(
        &self,
        it: &Saving,
        with: &[Saving],
        check: &dyn Fn(&Access) -> Result<()>,
    ) -> Result<Known> {
        let id = it.save.id.clone();
        for s in with {
            if self.known(&s.save.id)?.is_some() {
                return refuse("idempotency_conflict");
            }
        }
        let all: Vec<&Saving> = std::iter::once(it).chain(with).collect();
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
            match self.engine.commit_together(&all, Some(same)) {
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
        self.ask(check)?;
        let s = &*self.source(source)?;
        // Every older text of it too, so that none of them comes back. That takes a while in a long history.
        let before = self.followed(source)?;
        let mut purged = self.prints_of(s, &save)?;
        // Otherwise a save of this file could be on its way to Git, or be there and not in the store.
        let _one = s.one.lock().unwrap();
        let at = self.catch_up(s)?;
        if at != before {
            purged.extend(self.prints_of(s, &save)?);
        }
        let _locks = self.lock(files_of(source, &save));
        if let Some(known) = self.asked_before(source, &save)? {
            return Ok(known);
        }
        save.asked = save.asked();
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
        // Somebody else's stays where it is, and is a page from now on.
        let mut stays = Vec::new();
        for f in &save.files {
            stays.extend(self.of_others(s, at.as_deref(), &f.path)?);
        }
        save.files.clear();
        if let Some(at) = &at {
            for (path, bytes) in purges.iter().zip(s.repo.read_all(at, &purges)?) {
                if bytes.is_some() && !stays.iter().any(|f| f.0 == *path) {
                    let base = Base::Commit(at.clone());
                    save.files.push(File {
                        path: path.clone(),
                        bytes: None,
                        base,
                        from: None,
                    });
                }
            }
        }
        let done = self.write(
            &Saving {
                purges,
                purged: purged.into_iter().collect(),
                answer,
                ..Saving::new(source, save)
            },
            &[],
            check,
        )?;
        let stays: Vec<_> = stays.into_iter().map(|f| f.0).collect();
        self.read_now(s, at.as_deref(), &stays)?;
        Ok(done)
    }

    /// Files that somebody made in Git under a name of this private page, which had none there: each with what the page was made from. He couldn't know of
    /// it, so they are his, and go on when the page is gone.
    pub fn others_files(&self, source: &str, path: &str) -> Result<Vec<String>> {
        let at = self.followed(source)?;
        let all = self.of_others(&*self.source(source)?, at.as_deref(), path)?;
        Ok(all.into_iter().map(|f| f.0).collect())
    }
    fn of_others(&self, s: &Source, at: Option<&str>, path: &str) -> Result<Vec<(String, Base)>> {
        let source = &s.place.source;
        let Some(at) = at.filter(|_| !self.for_private().contains(source)) else {
            return Ok(Vec::new());
        };
        let (names, base) = self.engine.look(|all| {
            let newest = newest_save(all, source, path);
            if newest.is_none_or(|w| !beside::private(all, source).contains(&w.0)) {
                return (Vec::new(), None);
            }
            let names = names(all, source, path);
            let base = made_from(all, source, &names);
            (names, base)
        });
        // What comes from a text that the page had before it was private is the page's still. A commit that is gone can't tell.
        let Some(base) = base.filter(|b| !matches!(b, Base::Commit(c) if !s.repo.is_part_of(c, at))) else {
            return Ok(Vec::new());
        };
        let mut out = Vec::new();
        for (name, there) in names.iter().zip(s.repo.read_all(at, &names)?) {
            if let Some(there) = there
                && self.read(s, &base, name)?.is_none()
                && !self.says_the_same(source, path, name, &there)?
            {
                out.push((name.clone(), base.clone()));
            }
        }
        Ok(out)
    }
    /// Whether this file has the text of the private page `path`, or a part of it, or is private itself. Then somebody has put the page there by hand, and
    /// it's no page of others. The same if that can't be told.
    fn says_the_same(&self, source: &str, path: &str, name: &str, bytes: &[u8]) -> Result<bool> {
        let Ok(Some(t)) = self.pages.read(source, name, bytes) else {
            return Ok(true);
        };
        let (page, body) = (&t.content.page, &t.content.body);
        let v = self.engine.store.snapshot()?;
        let r = v.unchecked();
        let mut known = false;
        for slug in [path, name].into_iter().filter_map(|n| self.pages.slug(n)) {
            if r.is_private_text(source, &slug, page, body)? {
                return Ok(true);
            }
            known |= r.has_private_texts(source, &slug)?;
        }
        Ok(!known || page.is_private())
    }

    /// What a purge notes of all that Git ever had of these files, by every name that they had.
    fn prints_of(&self, s: &Source, save: &Save) -> Result<BTreeSet<Vec<u8>>> {
        let source = &s.place.source;
        let mut out = BTreeSet::new();
        let Some(at) = self.followed(source)? else {
            return Ok(out);
        };
        let v = self.engine.store.snapshot()?;
        let r = v.unchecked();
        for f in &save.files {
            let Some(slug) = self.pages.slug(&f.path) else {
                continue;
            };
            let of_others = self.of_others(s, Some(&at), &f.path)?;
            let id = r.page_meant(source, &slug, true)?.unwrap_or(0);
            let page = r.get::<Page>(id, 0)?;
            let earlier: BTreeSet<String> = page
                .into_iter()
                .flat_map(|p| p.other_names)
                .map(|n| n.slug)
                .collect();
            let was = |p: &str| self.pages.slug(p).is_some_and(|s| earlier.contains(&s));
            let names = self.engine.look(|all| names(all, source, &f.path));
            for now in names.iter().filter(|n| self.pages.slug(n).is_some()) {
                let mut all = s.repo.versions(&at, now, was)?;
                // What somebody else wrote under this name isn't the page's, but its text can have been there too.
                if let Some((_, base)) = of_others.iter().find(|o| o.0 == *now) {
                    let before = match base {
                        Base::Commit(c) => s.repo.versions(c, now, was)?,
                        _ => Vec::new(),
                    };
                    let mut its = Vec::new();
                    for v in all {
                        if before.contains(&v) || self.says_the_same(source, &f.path, &v.0, &v.1)? {
                            its.push(v);
                        }
                    }
                    all = its;
                }
                let mut called: BTreeSet<String> = all.iter().map(|v| v.0.clone()).collect();
                called.extend(names.iter().cloned());
                called.extend(earlier.iter().map(|s| format!("{s}.md")));
                for (_, bytes) in &all {
                    for name in &called {
                        if let Ok(Some(t)) = self.pages.read(source, name, bytes) {
                            out.extend(r.prints(&t.content));
                        }
                    }
                }
                for slug in called.iter().filter_map(|n| self.pages.slug(n)) {
                    // Git can take another page for this one under a new name. If that was deleted, it can still be restored.
                    let is_its_own = names.iter().any(|n| self.pages.slug(n).as_ref() == Some(&slug));
                    for k in r.said_by_others(source, &slug, id, !is_its_own)? {
                        out.remove(&k);
                    }
                }
            }
        }
        Ok(out)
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
